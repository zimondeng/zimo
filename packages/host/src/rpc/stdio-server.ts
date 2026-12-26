import {
  CLI_ONLY_RPC_METHODS,
  JSONRPC_VERSION,
  JsonRpcRequestSchema,
  RpcMethodNameSchema,
  ZimoRpcError,
  createRpcErrorObject,
  serializeNdjson,
  splitNdjsonBuffer,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcSuccessResponse,
  type RpcMethodName,
  type TraceEvent,
} from "@zimo/protocol";
import { ZodError } from "zod";
import type { HostService } from "../control/host-service.js";

export interface StdioRpcServerOptions {
  hostService: HostService;
  privilegedCli?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export class StdioRpcServer {
  private readonly hostService: HostService;
  private readonly privilegedCli: boolean;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;

  private buffer = "";
  private running = false;
  private unsubscribeEvents: (() => void) | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private closedResolve: (() => void) | null = null;
  private readonly closedPromise: Promise<void>;

  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly onEndBound: () => void;
  private readonly onErrorBound: (err: Error) => void;

  constructor(options: StdioRpcServerOptions) {
    this.hostService = options.hostService;
    this.privilegedCli = options.privilegedCli === true;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;

    this.closedPromise = new Promise<void>((resolve) => {
      this.closedResolve = resolve;
    });

    this.onDataBound = (chunk) => {
      this.handleChunk(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    this.onEndBound = () => {
      void this.handleInputEnd();
    };
    this.onErrorBound = (err) => {
      this.logError(`stdin error: ${err.message}`);
      void this.handleInputEnd();
    };
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    this.unsubscribeEvents = this.hostService.onEvent((event: TraceEvent) => {
      this.writeFrame({
        jsonrpc: JSONRPC_VERSION,
        method: "event",
        params: event,
      });
    });

    this.input.on("data", this.onDataBound);
    this.input.on("end", this.onEndBound);
    this.input.on("error", this.onErrorBound);
    if ("resume" in this.input && typeof this.input.resume === "function") {
      this.input.resume();
    }
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.input.off("data", this.onDataBound);
    this.input.off("end", this.onEndBound);
    this.input.off("error", this.onErrorBound);

    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }

    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }

    this.closedResolve?.();
  }

  waitUntilClosed(): Promise<void> {
    return this.closedPromise;
  }

  private handleChunk(chunk: string): void {
    this.buffer += chunk;
    const { lines, remainder } = splitNdjsonBuffer(this.buffer);
    this.buffer = remainder;
    for (const line of lines) {
      this.dispatchLine(line);
    }
  }

  private async handleInputEnd(): Promise<void> {
    const trailing = this.buffer.trim();
    this.buffer = "";
    if (trailing.length > 0) {
      this.dispatchLine(trailing);
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
    await this.stop();
  }

  private dispatchLine(line: string): void {
    const task = this.processLine(line).finally(() => {
      this.inFlight.delete(task);
    });
    this.inFlight.add(task);
  }

  private async processLine(line: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.writeError(null, "INVALID_PARAMS", `Malformed JSON frame: ${msg}`);
      return;
    }

    const rawId =
      raw !== null &&
      typeof raw === "object" &&
      "id" in raw &&
      (typeof (raw as { id?: unknown }).id === "string" ||
        typeof (raw as { id?: unknown }).id === "number")
        ? ((raw as { id: JsonRpcId }).id ?? null)
        : null;

    const reqParsed = JsonRpcRequestSchema.safeParse(raw);
    if (!reqParsed.success) {
      this.writeError(
        rawId,
        "INVALID_PARAMS",
        `Invalid JSON-RPC request envelope: ${reqParsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        reqParsed.error.issues,
      );
      return;
    }

    const req = reqParsed.data;
    const methodParsed = RpcMethodNameSchema.safeParse(req.method);
    if (!methodParsed.success) {
      this.writeError(
        req.id,
        "INVALID_PARAMS",
        `Unknown RPC method: ${req.method}`,
      );
      return;
    }

    const method: RpcMethodName = methodParsed.data;

    if (
      (CLI_ONLY_RPC_METHODS as readonly string[]).includes(method) &&
      !this.privilegedCli
    ) {
      this.writeError(
        req.id,
        "APPROVAL_MISMATCH",
        `${method} is restricted to privileged CLI sessions`,
      );
      return;
    }

    try {
      const result = await this.hostService.invoke(method, req.params);
      const response: JsonRpcSuccessResponse = {
        jsonrpc: JSONRPC_VERSION,
        id: req.id,
        result,
      };
      this.writeFrame(response);
    } catch (err) {
      if (err instanceof ZimoRpcError) {
        const response: JsonRpcErrorResponse = {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          error: err.toRpcErrorObject(),
        };
        this.writeFrame(response);
        return;
      }

      if (err instanceof ZodError) {
        this.writeError(
          req.id,
          "INVALID_PARAMS",
          `Parameter validation failed: ${err.message}`,
          err.issues,
        );
        return;
      }

      const msg = err instanceof Error ? err.message : String(err);
      this.logError(
        `Unhandled error in ${method}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
      this.writeError(req.id, "INTERNAL_ERROR", msg);
    }
  }

  private writeError(
    id: JsonRpcId | null,
    errorCode: Parameters<typeof createRpcErrorObject>[0],
    message: string,
    details?: unknown,
  ): void {
    const response: JsonRpcErrorResponse = {
      jsonrpc: JSONRPC_VERSION,
      id,
      error: createRpcErrorObject(errorCode, message, details),
    };
    this.writeFrame(response);
  }

  private writeFrame(frame: unknown): void {
    try {
      const serialized = serializeNdjson(frame);
      this.output.write(serialized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logError(`Failed to write NDJSON frame: ${msg}`);
    }
  }

  private logError(message: string): void {
    try {
      this.stderr.write(`[zimo-host] ${message}\n`);
    } catch {
      // Ignore stderr write errors during shutdown.
    }
  }
}

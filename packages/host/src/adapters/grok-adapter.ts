import { BuiltinAcpAdapter } from "./worker-transport.js";
import fs from "node:fs";
import path from "node:path";
import type {
  WorkerAdapter,
  WorkerDispatchRequest,
  WorkerHooks,
  WorkerRole,
  WorkerRunHandle,
} from "@zimo/protocol";
import {
  extractUsageFromObject,
} from "./process-utils.js";

export interface GrokAdapterOptions {
  preferAcp?: boolean;
  binaryPath?: string;
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildGrokAcpArgs(defaultModel?: string): string[] {
  const args: string[] = ["agent", "--no-leader"];
  if (defaultModel) {
    args.push("--model", defaultModel);
  }
  args.push("stdio");
  return args;
}

export function buildGrokNativeArgs(
  req: WorkerDispatchRequest,
  defaultModel?: string,
): string[] {
  const model = req.target?.model ?? defaultModel;
  const effort = req.target?.effort;
  const args: string[] = [
    "-p",
    req.prompt,
    "--output-format",
    "stream-json",
    "--cwd",
    req.workspace,
    "--permission-mode",
    req.mode === "workspace-write" ? "acceptEdits" : "plan",
    "--no-memory",
  ];
  if (model) {
    args.push("-m", model);
  }
  if (effort) args.push("--reasoning-effort", effort);
  if (req.nativeSessionId) {
    args.push("-r", req.nativeSessionId);
  }
  return args;
}

export function parseGrokStreamEvent(
  obj: Record<string, unknown>,
): {
  sessionId?: string;
  chunkText?: string;
  finalOutput?: string;
  usage?: ReturnType<typeof extractUsageFromObject>;
  model?: string;
  errorMessage?: string;
} {
  const type = typeof obj["type"] === "string" ? obj["type"] : "";
  const sessionId =
    typeof obj["session_id"] === "string" ? obj["session_id"] : undefined;

  if (type === "system") {
    return {
      sessionId,
      model: typeof obj["model"] === "string" ? obj["model"] : undefined,
    };
  }

  // Explicitly skip thinking/reasoning deltas from assistant outputText
  if (type === "thinking") {
    return { sessionId };
  }

  if (type === "assistant") {
    const message = obj["message"];
    let chunkText: string | undefined;
    if (message && typeof message === "object") {
      const content = (message as Record<string, unknown>)["content"];
      if (typeof content === "string") {
        chunkText = content;
      } else if (Array.isArray(content)) {
        const texts = content
          .filter(
            (b): b is { type?: string; text?: string } =>
              Boolean(b && typeof b === "object"),
          )
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text ?? "");
        if (texts.length > 0) chunkText = texts.join("");
      }
    } else if (typeof obj["text"] === "string") {
      chunkText = obj["text"];
    }
    return {
      sessionId,
      chunkText,
      usage: extractUsageFromObject(obj, "worker_cli"),
    };
  }

  if (type === "text" && typeof obj["text"] === "string") {
    return { sessionId, chunkText: obj["text"] };
  }

  if (type === "result") {
    const isError = obj["is_error"] === true;
    const resultStr =
      typeof obj["result"] === "string" ? obj["result"] : undefined;
    return {
      sessionId,
      finalOutput: !isError ? resultStr : undefined,
      usage: extractUsageFromObject(obj, "worker_cli"),
      errorMessage: isError ? (resultStr ?? "Grok execution failed") : undefined,
    };
  }

  return {
    sessionId,
    usage: extractUsageFromObject(obj, "worker_cli"),
  };
}

export class GrokWorkerAdapter extends BuiltinAcpAdapter implements WorkerAdapter {
  readonly name = "grok" as const;
  readonly defaultRoles: WorkerRole[] = ["researcher", "reviewer"];

  constructor(options: GrokAdapterOptions = {}) {
    super(options);
  }

  probe() {
    return this.probeModels(buildGrokAcpArgs(this.defaultModel), /login|unauth|api key|not authenticated/i);
  }

  async dispatch(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      throw new Error("grok binary not found on PATH");
    }

    const realWorkspace = fs.realpathSync(path.resolve(req.workspace));

    if (!req.target && this.preferAcp && this.cachedAcpVerified !== false) {
      this.activeTransport = "acp";
      const handle = await this.acpRunner.dispatch(
        {
          worker: this.name,
          command: binaryPath,
          args: buildGrokAcpArgs(this.defaultModel),
          env: this.env,
        },
        { ...req, workspace: realWorkspace },
        hooks,
      );
      return this.track({
        ...handle,
        done: handle.done.then(res => ({
          ...res,
          agentVersion: res.agentVersion ?? this.cachedVersion,
        })),
      }, this.acpRunner);
    }

    this.activeTransport = "native-cli";
    const nativeArgs = buildGrokNativeArgs(
      { ...req, workspace: realWorkspace },
      this.defaultModel,
    );

    const handle = await this.nativeRunner.dispatch(
      {
        dispatchId: req.dispatchId,
        worker: this.name,
        command: binaryPath,
        args: nativeArgs,
        cwd: realWorkspace,
        env: this.env,
        timeoutMs: req.timeoutMs,
        agentVersion: this.cachedVersion,
        unavailableUsageReason: "grok_cli_usage_not_exposed",
        onJsonEvent: (obj, _raw, ctx) => {
          const parsed = parseGrokStreamEvent(obj);
          if (parsed.sessionId) ctx.setSessionId(parsed.sessionId);
          if (parsed.chunkText) ctx.appendOutput(parsed.chunkText);
          if (parsed.finalOutput) ctx.setFinalOutput(parsed.finalOutput);
          if (parsed.usage) ctx.recordUsage(parsed.usage);
          if (parsed.model) ctx.setModel(parsed.model);
          if (parsed.errorMessage) ctx.setErrorMessage(parsed.errorMessage);
        },
      },
      hooks,
    );

    return this.track(handle, this.nativeRunner);
  }
}

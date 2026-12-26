import fs from "node:fs";
import path from "node:path";
import type {
  AcpCapabilities,
  AuthStatus,
  WorkerAdapter,
  WorkerDispatchRequest,
  WorkerHooks,
  WorkerProbeResult,
  WorkerRole,
  WorkerRunHandle,
  WorkerTransport,
} from "@zimo/protocol";
import { AcpRunner, probeAcpAgent } from "./acp-client.js";
import {
  extractUsageFromObject,
  NativeCliRunner,
  resolveExecutable,
  runCommandCapture,
} from "./process-utils.js";

export interface GrokAdapterOptions {
  preferAcp?: boolean;
  binaryPath?: string;
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildGrokAcpArgs(defaultModel?: string, effort?: string): string[] {
  const args: string[] = ["agent", "--no-leader"];
  if (defaultModel) {
    args.push("--model", defaultModel);
  }
  if (effort) args.push("--reasoning-effort", effort);
  args.push("stdio");
  return args;
}

export function buildGrokNativeArgs(
  req: WorkerDispatchRequest,
  defaultModel?: string,
): string[] {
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
  if (defaultModel) {
    args.push("-m", defaultModel);
  }
  if (req.settings?.effort) args.push("--reasoning-effort", req.settings.effort);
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

export class GrokWorkerAdapter implements WorkerAdapter {
  readonly name = "grok" as const;
  readonly defaultRoles: WorkerRole[] = ["researcher", "reviewer"];

  private readonly preferAcp: boolean;
  private readonly binaryOverride?: string;
  readonly defaultModel?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly acpRunner = new AcpRunner();
  private readonly nativeRunner = new NativeCliRunner();
  private readonly handleTransport = new Map<string, WorkerTransport>();

  private activeTransport: WorkerTransport;
  private cachedAcpVerified: boolean | null = null;
  private cachedVersion: string | null = null;

  constructor(options: GrokAdapterOptions = {}) {
    this.preferAcp = options.preferAcp ?? true;
    this.binaryOverride = options.binaryPath;
    this.defaultModel = options.defaultModel;
    this.env = options.env;
    this.activeTransport = this.preferAcp ? "acp" : "native-cli";
  }

  get transport(): WorkerTransport {
    return this.activeTransport;
  }

  private resolveBinary(): string | null {
    const candidates = this.binaryOverride
      ? [this.binaryOverride]
      : process.platform === "win32"
        ? ["grok.exe", "grok"]
        : ["grok"];
    return resolveExecutable(candidates);
  }

  async probe(): Promise<WorkerProbeResult> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      this.activeTransport = "native-cli";
      return {
        name: this.name,
        available: false,
        version: null,
        authStatus: "unknown",
        roles: [...this.defaultRoles],
        supportsResume: false,
        binaryPath: null,
        transport: "native-cli",
        reason: "grok binary not found on PATH",
      };
    }

    const versionRes = await runCommandCapture(binaryPath, ["--version"], {
      env: this.env,
      timeoutMs: 8_000,
    });
    const vText = (versionRes.stdout || versionRes.stderr).trim();
    const version =
      versionRes.exitCode === 0 && vText.length > 0
        ? vText.split(/\r?\n/)[0]?.trim() ?? null
        : null;
    this.cachedVersion = version;

    const modelsRes = await runCommandCapture(binaryPath, ["models"], {
      env: this.env,
      timeoutMs: 12_000,
    });
    const modelsOut = `${modelsRes.stdout}\n${modelsRes.stderr}`.trim();
    let authStatus: AuthStatus = "unknown";
    if (modelsRes.exitCode === 0 && modelsOut.length > 0) {
      authStatus = "authenticated";
    } else if (/login|unauth|api key|not authenticated/i.test(modelsOut)) {
      authStatus = "unauthenticated";
    }

    let transport: WorkerTransport = "native-cli";
    let acpCapabilities: AcpCapabilities | undefined;
    let supportsResume = true;
    let reason: string | undefined;

    if (this.preferAcp) {
      const acpProbe = await probeAcpAgent({
        command: binaryPath,
        args: buildGrokAcpArgs(this.defaultModel),
        env: this.env,
        timeoutMs: 12_000,
      });
      if (acpProbe.ok) {
        this.cachedAcpVerified = true;
        transport = "acp";
        acpCapabilities = acpProbe.capabilities;
        supportsResume = Boolean(
          acpProbe.capabilities?.resumeSession ||
            acpProbe.capabilities?.loadSession,
        );
      } else {
        this.cachedAcpVerified = false;
        transport = "native-cli";
        reason = `acp_unavailable_fallback_native_cli: ${acpProbe.error ?? "handshake failed"}`;
      }
    } else {
      this.cachedAcpVerified = false;
      transport = "native-cli";
    }

    this.activeTransport = transport;

    return {
      name: this.name,
      available: version !== null && authStatus !== "unauthenticated",
      version,
      authStatus,
      roles: [...this.defaultRoles],
      supportsResume,
      binaryPath,
      transport,
      acpCapabilities,
      reason:
        authStatus === "unauthenticated"
          ? "grok is not authenticated"
          : reason,
    };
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

    if (this.preferAcp && this.cachedAcpVerified !== false) {
      this.activeTransport = "acp";
      this.handleTransport.set(req.dispatchId, "acp");
      const handle = await this.acpRunner.dispatch(
        {
          worker: this.name,
          command: binaryPath,
          args: buildGrokAcpArgs((req.settings ?? this).defaultModel, req.settings?.effort),
          env: this.env,
        },
        { ...req, workspace: realWorkspace },
        hooks,
      );
      return {
        dispatchId: handle.dispatchId,
        pid: handle.pid,
        done: handle.done
          .then((res) => ({
            ...res,
            agentVersion: res.agentVersion ?? this.cachedVersion,
          }))
          .finally(() => {
            this.handleTransport.delete(req.dispatchId);
          }),
      };
    }

    this.activeTransport = "native-cli";
    this.handleTransport.set(req.dispatchId, "native-cli");
    const nativeArgs = buildGrokNativeArgs(
      { ...req, workspace: realWorkspace },
      (req.settings ?? this).defaultModel,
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

    return {
      dispatchId: handle.dispatchId,
      pid: handle.pid,
      done: handle.done.finally(() => {
        this.handleTransport.delete(req.dispatchId);
      }),
    };
  }

  async resume(
    req: WorkerDispatchRequest & { nativeSessionId: string },
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    return this.dispatch(req, hooks);
  }

  async cancel(handle: WorkerRunHandle, gracePeriodMs?: number): Promise<void> {
    const transport =
      this.handleTransport.get(handle.dispatchId) ?? this.activeTransport;
    if (transport === "acp") {
      await this.acpRunner.cancel(handle, gracePeriodMs);
    } else {
      await this.nativeRunner.cancel(handle, gracePeriodMs);
    }
  }
}

import fs from "node:fs";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type {
  AcpCapabilities,
  AuthStatus,
  ExecutionMode,
  WorkerAdapter,
  WorkerDispatchRequest,
  WorkerHooks,
  WorkerProbeResult,
  WorkerRole,
  WorkerRunHandle,
  WorkerTransport,
} from "@zimo/protocol";
import {
  AcpRunner,
  probeAcpAgent,
  selectDefaultAcpMode,
} from "./acp-client.js";
import {
  extractUsageFromObject,
  NativeCliRunner,
  resolveClaudeCodeAcpBinary,
  resolveExecutable,
  runCommandCapture,
  type ResolvedBinaryCommand,
} from "./process-utils.js";

export interface ClaudeAdapterOptions {
  preferAcp?: boolean;
  binaryPath?: string;
  acpBinaryPath?: string;
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildClaudeNativeArgs(
  req: WorkerDispatchRequest,
  defaultModel?: string,
): string[] {
  const args: string[] = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    req.mode === "workspace-write" ? "acceptEdits" : "plan",
    "--permission-prompts",
    "none",
    "--add-dir",
    req.workspace,
  ];
  if (defaultModel) {
    args.push("--model", defaultModel);
  }
  if (req.settings?.effort) args.push("--effort", req.settings.effort);
  if (req.nativeSessionId) {
    args.push("--resume", req.nativeSessionId);
  }
  return args;
}

export function parseClaudeStreamEvent(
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

  if (type === "assistant") {
    const message = obj["message"];
    let chunkText: string | undefined;
    let model: string | undefined;
    let usage: ReturnType<typeof extractUsageFromObject> = null;

    if (message && typeof message === "object") {
      const msgRec = message as Record<string, unknown>;
      if (typeof msgRec["model"] === "string") model = msgRec["model"];
      usage = extractUsageFromObject(msgRec, "worker_cli");
      const content = msgRec["content"];
      if (Array.isArray(content)) {
        const texts = content
          .filter(
            (b): b is { type?: string; text?: string } =>
              Boolean(b && typeof b === "object"),
          )
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text ?? "");
        if (texts.length > 0) chunkText = texts.join("");
      }
    }
    return { sessionId, chunkText, usage, model };
  }

  if (type === "result") {
    const isError = obj["is_error"] === true;
    const resultStr =
      typeof obj["result"] === "string" ? obj["result"] : undefined;
    return {
      sessionId,
      finalOutput: !isError ? resultStr : undefined,
      usage: extractUsageFromObject(obj, "worker_cli"),
      errorMessage: isError ? (resultStr ?? "Claude execution failed") : undefined,
    };
  }

  return { sessionId };
}

/**
 * Selects a safe ACP session mode for `@agentclientprotocol/claude-agent-acp`.
 * In `read-only` mode, Claude's `"plan"` mode triggers an interactive `ExitPlanMode`
 * (`kind: "switch_mode"`, "Approve Plan") permission loop that aborts with `cancelled`
 * when non-interactive clients reject mode switching. Using `"default"` keeps Claude
 * answering directly while `evaluateAcpPermission` strictly blocks every mutating tool.
 */
export function selectClaudeAcpMode(
  modes: acp.SessionModeState,
  executionMode: ExecutionMode,
): string | null {
  const candidates = modes.availableModes ?? [];
  if (executionMode === "read-only") {
    const defaultMode = candidates.find((m) => m.id === "default");
    if (defaultMode) {
      return defaultMode.id;
    }
  }
  return selectDefaultAcpMode(modes, executionMode);
}

export class ClaudeWorkerAdapter implements WorkerAdapter {
  readonly name = "claude" as const;
  readonly defaultRoles: WorkerRole[] = ["reviewer", "developer", "planner"];

  private readonly preferAcp: boolean;
  private readonly binaryOverride?: string;
  private readonly acpBinaryOverride?: string;
  readonly defaultModel?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly acpRunner = new AcpRunner();
  private readonly nativeRunner = new NativeCliRunner();
  private readonly handleTransport = new Map<string, WorkerTransport>();

  private activeTransport: WorkerTransport;
  private cachedAcpVerified: boolean | null = null;
  private cachedVersion: string | null = null;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.preferAcp = options.preferAcp ?? true;
    this.binaryOverride = options.binaryPath;
    this.acpBinaryOverride = options.acpBinaryPath;
    this.defaultModel = options.defaultModel;
    this.env = options.env;
    this.activeTransport = this.preferAcp ? "acp" : "native-cli";
  }

  get transport(): WorkerTransport {
    return this.activeTransport;
  }

  private resolveNativeBinary(): string | null {
    const candidates = this.binaryOverride
      ? [this.binaryOverride]
      : process.platform === "win32"
        ? ["claude.exe", "claude"]
        : ["claude"];
    return resolveExecutable(candidates);
  }

  private resolveAcpBinary(): ResolvedBinaryCommand | null {
    if (this.acpBinaryOverride && fs.existsSync(this.acpBinaryOverride)) {
      return {
        command: this.acpBinaryOverride,
        argsPrefix: [],
        resolvedPath: path.resolve(this.acpBinaryOverride),
      };
    }
    return resolveClaudeCodeAcpBinary();
  }

  async probe(): Promise<WorkerProbeResult> {
    const nativeBinary = this.resolveNativeBinary();
    const acpBin = this.resolveAcpBinary();

    if (!nativeBinary && !acpBin) {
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
        reason: "claude binary and claude-code-acp not found",
      };
    }

    let version: string | null = null;
    let authStatus: AuthStatus = "unknown";

    if (nativeBinary) {
      const versionRes = await runCommandCapture(nativeBinary, ["--version"], {
        env: this.env,
        timeoutMs: 8_000,
      });
      const vText = (versionRes.stdout || versionRes.stderr).trim();
      if (versionRes.exitCode === 0 && vText.length > 0) {
        version = vText.split(/\r?\n/)[0]?.trim() ?? null;
      }
      this.cachedVersion = version;

      const authRes = await runCommandCapture(
        nativeBinary,
        ["auth", "status"],
        { env: this.env, timeoutMs: 10_000 },
      );
      const authOut = `${authRes.stdout}\n${authRes.stderr}`.trim();
      try {
        const parsed = JSON.parse(authRes.stdout) as Record<string, unknown>;
        if (parsed["loggedIn"] === true) {
          authStatus = "authenticated";
        } else if (parsed["loggedIn"] === false) {
          authStatus = "unauthenticated";
        }
      } catch {
        if (authRes.exitCode === 0 && /logged\s*in.*true|authenticated/i.test(authOut)) {
          authStatus = "authenticated";
        } else if (/logged\s*in.*false|not logged in|unauth/i.test(authOut)) {
          authStatus = "unauthenticated";
        }
      }
    }

    let transport: WorkerTransport = "native-cli";
    let acpCapabilities: AcpCapabilities | undefined;
    let supportsResume = nativeBinary !== null;
    let reason: string | undefined;

    if (this.preferAcp && acpBin) {
      const acpProbe = await probeAcpAgent({
        command: acpBin.command,
        args: [...acpBin.argsPrefix],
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
      available:
        (transport === "acp" || nativeBinary !== null) &&
        authStatus !== "unauthenticated",
      version,
      authStatus,
      roles: [...this.defaultRoles],
      supportsResume,
      binaryPath:
        transport === "acp"
          ? (acpBin?.resolvedPath ?? nativeBinary)
          : nativeBinary,
      transport,
      acpCapabilities,
      reason:
        authStatus === "unauthenticated"
          ? "claude is not authenticated"
          : reason,
    };
  }

  async dispatch(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    const realWorkspace = fs.realpathSync(path.resolve(req.workspace));
    const acpBin = this.resolveAcpBinary();

    if (this.preferAcp && this.cachedAcpVerified !== false && acpBin) {
      this.activeTransport = "acp";
      this.handleTransport.set(req.dispatchId, "acp");
      const handle = await this.acpRunner.dispatch(
        {
          worker: this.name,
          command: acpBin.command,
          args: [...acpBin.argsPrefix],
          env: this.env,
          selectSessionMode: selectClaudeAcpMode,
        },
        { ...req, workspace: realWorkspace },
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

    const nativeBinary = this.resolveNativeBinary();
    if (!nativeBinary) {
      throw new Error("claude CLI binary not found on PATH");
    }

    this.activeTransport = "native-cli";
    this.handleTransport.set(req.dispatchId, "native-cli");
    const args = buildClaudeNativeArgs(
      { ...req, workspace: realWorkspace },
      (req.settings ?? this).defaultModel,
    );

    const handle = await this.nativeRunner.dispatch(
      {
        dispatchId: req.dispatchId,
        worker: this.name,
        command: nativeBinary,
        args,
        cwd: realWorkspace,
        env: this.env,
        stdinInput: req.prompt,
        timeoutMs: req.timeoutMs,
        agentVersion: this.cachedVersion,
        unavailableUsageReason: "claude_cli_usage_not_exposed",
        onJsonEvent: (obj, _raw, ctx) => {
          const parsed = parseClaudeStreamEvent(obj);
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

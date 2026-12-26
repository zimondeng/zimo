import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { AcpRunner, probeAcpAgent } from "./acp-client.js";
import {
  extractUsageFromObject,
  NativeCliRunner,
  resolveCodexAcpBinary,
  resolveCodexNativeCommand,
  runCommandCapture,
  type ResolvedBinaryCommand,
} from "./process-utils.js";

export interface CodexAdapterOptions {
  preferAcp?: boolean;
  binaryPath?: string;
  acpBinaryPath?: string;
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildCodexAcpEnv(
  reqMode: ExecutionMode,
  baseEnv?: NodeJS.ProcessEnv,
  defaultModel?: string,
  effort?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  env["INITIAL_AGENT_MODE"] =
    reqMode === "workspace-write" ? "workspace-write" : "read-only";

  if (defaultModel || effort) {
    let configObj: Record<string, unknown> = {};
    const existingRaw = env["CODEX_CONFIG"];
    if (existingRaw) {
      try {
        const parsed = JSON.parse(existingRaw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          configObj = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed inherited CODEX_CONFIG and replace with a clean object
      }
    }
    if (defaultModel) configObj["model"] = defaultModel;
    if (effort) configObj["model_reasoning_effort"] = effort;
    env["CODEX_CONFIG"] = JSON.stringify(configObj);
  }

  return env;
}

export function buildCodexAcpArgs(
  acpBin: ResolvedBinaryCommand,
  reqMode: ExecutionMode,
  defaultModel?: string,
  effort?: string,
): string[] {
  const args = [...acpBin.argsPrefix];
  // Node-based @agentclientprotocol/codex-acp@2.x reads INITIAL_AGENT_MODE and CODEX_CONFIG from env
  // and ignores legacy `-c sandbox_mode=...` CLI arguments.
  if (acpBin.command !== process.execPath) {
    args.push(
      "-c",
      reqMode === "read-only"
        ? 'sandbox_mode="read-only"'
        : 'sandbox_mode="workspace-write"',
    );
    if (defaultModel) {
      args.push("-c", `model=${JSON.stringify(defaultModel)}`);
    }
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  return args;
}

export function buildCodexNativeExecArgs(
  req: WorkerDispatchRequest,
  lastMessagePath: string,
  defaultModel?: string,
): string[] {
  const effort = req.settings?.effort;
  const config = effort ? ["-c", `model_reasoning_effort="${effort}"`] : [];
  if (req.nativeSessionId) {
    const args: string[] = [
      "exec",
      "resume",
      ...config,
      "--json",
      "-o",
      lastMessagePath,
      "--skip-git-repo-check",
    ];
    if (defaultModel) {
      args.push("-m", defaultModel);
    }
    args.push(req.nativeSessionId, "-");
    return args;
  }

  const sandboxMode =
    req.mode === "workspace-write" ? "workspace-write" : "read-only";
  const args: string[] = [
    "exec",
    ...config,
    "--json",
    "-C",
    req.workspace,
    "-s",
    sandboxMode,
    "-o",
    lastMessagePath,
    "--skip-git-repo-check",
  ];
  if (defaultModel) {
    args.push("-m", defaultModel);
  }
  args.push("-");
  return args;
}

export function parseCodexJsonEvent(
  obj: Record<string, unknown>,
): {
  sessionId?: string;
  outputText?: string;
  isFinal?: boolean;
  usage?: ReturnType<typeof extractUsageFromObject>;
  model?: string;
  errorMessage?: string;
} {
  const type = typeof obj["type"] === "string" ? obj["type"] : "";

  if (type === "thread.started" && typeof obj["thread_id"] === "string") {
    return { sessionId: obj["thread_id"] };
  }

  if (type === "item.completed") {
    const item = obj["item"];
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (rec["type"] === "agent_message" && typeof rec["text"] === "string") {
        return {
          outputText: rec["text"],
          isFinal: rec["phase"] === "final_answer",
        };
      }
    }
  }

  if (type === "turn.completed") {
    return {
      usage: extractUsageFromObject(obj, "worker_cli"),
      model: typeof obj["model"] === "string" ? obj["model"] : undefined,
    };
  }

  if (type === "error" || type === "turn.failed") {
    const msg =
      typeof obj["message"] === "string"
        ? obj["message"]
        : obj["error"] &&
            typeof obj["error"] === "object" &&
            typeof (obj["error"] as Record<string, unknown>)["message"] ===
              "string"
          ? String((obj["error"] as Record<string, unknown>)["message"])
          : "Codex execution error";
    return { errorMessage: msg };
  }

  return {};
}

export class CodexWorkerAdapter implements WorkerAdapter {
  readonly name = "codex" as const;
  readonly defaultRoles: WorkerRole[] = ["developer", "reviewer"];

  private readonly preferAcp: boolean;
  private readonly binaryOverride?: string;
  private readonly acpBinaryOverride?: string;
  readonly defaultModel?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly acpRunner = new AcpRunner();
  private readonly nativeRunner = new NativeCliRunner();
  private readonly handleTransport = new Map<string, WorkerTransport>();

  private activeTransport: WorkerTransport = "native-cli";
  private cachedAcpVerified: boolean | null = null;
  private cachedAcpReason: string | undefined;
  private cachedVersion: string | null = null;

  constructor(options: CodexAdapterOptions = {}) {
    this.preferAcp = options.preferAcp ?? true;
    this.binaryOverride = options.binaryPath;
    this.acpBinaryOverride = options.acpBinaryPath;
    this.defaultModel = options.defaultModel;
    this.env = options.env;
  }

  get transport(): WorkerTransport {
    return this.activeTransport;
  }

  private resolveAcpBinary(): ResolvedBinaryCommand | null {
    if (this.acpBinaryOverride && fs.existsSync(this.acpBinaryOverride)) {
      return {
        command: this.acpBinaryOverride,
        argsPrefix: [],
        resolvedPath: path.resolve(this.acpBinaryOverride),
      };
    }
    return resolveCodexAcpBinary();
  }

  private async ensureAcpChecked(cwd?: string): Promise<{
    available: boolean;
    capabilities?: AcpCapabilities;
    reason?: string;
  }> {
    if (!this.preferAcp) {
      this.cachedAcpVerified = false;
      this.activeTransport = "native-cli";
      return { available: false };
    }

    const acpBin = this.resolveAcpBinary();
    if (!acpBin) {
      this.cachedAcpVerified = false;
      this.cachedAcpReason = "codex-acp binary not installed";
      this.activeTransport = "native-cli";
      return { available: false, reason: this.cachedAcpReason };
    }

    const probe = await probeAcpAgent({
      command: acpBin.command,
      args: [...acpBin.argsPrefix],
      cwd,
      env: this.env,
      timeoutMs: 10_000,
    });

    if (probe.ok) {
      this.cachedAcpVerified = true;
      this.cachedAcpReason = undefined;
      this.activeTransport = "acp";
      return { available: true, capabilities: probe.capabilities };
    }

    const detail =
      probe.stderr.trim().split(/\r?\n/)[0] || probe.error || "handshake failed";
    this.cachedAcpVerified = false;
    this.cachedAcpReason = `acp_unavailable_fallback_native_cli: ${detail}`;
    this.activeTransport = "native-cli";
    return { available: false, reason: this.cachedAcpReason };
  }

  async probe(): Promise<WorkerProbeResult> {
    const nativeCmd = resolveCodexNativeCommand(this.binaryOverride);
    const acpBin = this.resolveAcpBinary();

    if (!nativeCmd && !acpBin) {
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
        reason: "codex CLI and codex-acp not found",
      };
    }

    let version: string | null = null;
    let authStatus: AuthStatus = "unknown";

    if (nativeCmd) {
      const versionRes = await runCommandCapture(
        nativeCmd.command,
        [...nativeCmd.argsPrefix, "--version"],
        { env: this.env, timeoutMs: 8_000 },
      );
      const vText = (versionRes.stdout || versionRes.stderr).trim();
      if (versionRes.exitCode === 0 && vText.length > 0) {
        version = vText.split(/\r?\n/)[0]?.trim() ?? null;
      }
      this.cachedVersion = version;

      const loginRes = await runCommandCapture(
        nativeCmd.command,
        [...nativeCmd.argsPrefix, "login", "status"],
        { env: this.env, timeoutMs: 10_000 },
      );
      const loginOut = `${loginRes.stdout}\n${loginRes.stderr}`.trim();
      if (loginRes.exitCode === 0 && /logged in/i.test(loginOut)) {
        authStatus = "authenticated";
      } else if (/not logged in|unauth|login required/i.test(loginOut)) {
        authStatus = "unauthenticated";
      }
    }

    const acpCheck = await this.ensureAcpChecked();
    const transport: WorkerTransport = acpCheck.available ? "acp" : "native-cli";
    this.activeTransport = transport;

    const available =
      (acpCheck.available || nativeCmd !== null) &&
      authStatus !== "unauthenticated";

    return {
      name: this.name,
      available,
      version,
      authStatus,
      roles: [...this.defaultRoles],
      supportsResume: acpCheck.available
        ? Boolean(
            acpCheck.capabilities?.resumeSession ||
              acpCheck.capabilities?.loadSession,
          )
        : nativeCmd !== null,
      binaryPath: acpCheck.available
        ? (acpBin?.resolvedPath ?? nativeCmd?.resolvedPath ?? null)
        : (nativeCmd?.resolvedPath ?? null),
      transport,
      acpCapabilities: acpCheck.capabilities,
      reason:
        authStatus === "unauthenticated"
          ? "codex is not authenticated"
          : acpCheck.reason,
    };
  }

  async dispatch(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    const realWorkspace = fs.realpathSync(path.resolve(req.workspace));

    if (this.preferAcp && this.cachedAcpVerified === null) {
      await this.ensureAcpChecked(realWorkspace);
    }

    const acpBin = this.resolveAcpBinary();
    if (this.preferAcp && this.cachedAcpVerified === true && acpBin) {
      this.activeTransport = "acp";
      this.handleTransport.set(req.dispatchId, "acp");
      const model = (req.settings ?? this).defaultModel;
      const acpArgs = buildCodexAcpArgs(acpBin, req.mode, model, req.settings?.effort);
      const acpEnv = buildCodexAcpEnv(req.mode, this.env, model, req.settings?.effort);

      const handle = await this.acpRunner.dispatch(
        {
          worker: this.name,
          command: acpBin.command,
          args: acpArgs,
          env: acpEnv,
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

    const nativeCmd = resolveCodexNativeCommand(this.binaryOverride);
    if (!nativeCmd) {
      throw new Error("codex CLI binary not found on PATH");
    }

    this.activeTransport = "native-cli";
    this.handleTransport.set(req.dispatchId, "native-cli");

    const lastMsgDir = fs.existsSync(req.artifactDir)
      ? req.artifactDir
      : os.tmpdir();
    const lastMessageFile = path.join(
      lastMsgDir,
      `codex-last-${req.dispatchId.replace(/[^a-zA-Z0-9_-]/g, "_")}.txt`,
    );

    const execArgs = buildCodexNativeExecArgs(
      { ...req, workspace: realWorkspace },
      lastMessageFile,
      (req.settings ?? this).defaultModel,
    );

    const handle = await this.nativeRunner.dispatch(
      {
        dispatchId: req.dispatchId,
        worker: this.name,
        command: nativeCmd.command,
        args: [...nativeCmd.argsPrefix, ...execArgs],
        cwd: realWorkspace,
        env: this.env,
        stdinInput: req.prompt,
        timeoutMs: req.timeoutMs,
        agentVersion: this.cachedVersion,
        unavailableUsageReason: "codex_cli_usage_not_exposed",
        onJsonEvent: (obj, _raw, ctx) => {
          const parsed = parseCodexJsonEvent(obj);
          if (parsed.sessionId) ctx.setSessionId(parsed.sessionId);
          if (parsed.outputText) {
            if (parsed.isFinal) {
              ctx.setFinalOutput(parsed.outputText);
              hooks.onProgress(parsed.outputText);
            } else {
              ctx.appendOutput(parsed.outputText);
            }
          }
          if (parsed.usage) ctx.recordUsage(parsed.usage);
          if (parsed.model) ctx.setModel(parsed.model);
          if (parsed.errorMessage) ctx.setErrorMessage(parsed.errorMessage);
        },
        readFallbackOutput: () =>
          fs.existsSync(lastMessageFile)
            ? fs.readFileSync(lastMessageFile, "utf8")
            : null,
        cleanup: () => {
          try {
            if (fs.existsSync(lastMessageFile)) {
              fs.unlinkSync(lastMessageFile);
            }
          } catch {
            // Best-effort temp cleanup
          }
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

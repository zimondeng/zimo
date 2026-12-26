import type { AuthStatus, WorkerProbeResult, WorkerRole, WorkerDispatchRequest, WorkerHooks, WorkerRunHandle, WorkerTransport } from "@zimo/protocol";
import { AcpRunner, probeAcpAgent } from "./acp-client.js";
import { NativeCliRunner, resolveExecutable, runCommandCapture } from "./process-utils.js";

export abstract class WorkerTransportAdapter {
  protected readonly acpRunner = new AcpRunner();
  protected readonly nativeRunner = new NativeCliRunner();
  protected readonly preferAcp: boolean;
  protected readonly binaryOverride?: string;
  protected readonly env?: NodeJS.ProcessEnv;
  readonly defaultModel?: string;
  protected activeTransport: WorkerTransport;
  protected cachedAcpVerified: boolean | null = null;
  protected cachedVersion: string | null = null;
  private readonly running = new Map<string, AcpRunner | NativeCliRunner>();

  constructor(options: {
    preferAcp?: boolean;
    binaryPath?: string;
    defaultModel?: string;
    env?: NodeJS.ProcessEnv;
  }) {
    this.preferAcp = options.preferAcp ?? true;
    this.binaryOverride = options.binaryPath;
    this.defaultModel = options.defaultModel;
    this.env = options.env;
    this.activeTransport = this.preferAcp ? "acp" : "native-cli";
  }

  get transport(): WorkerTransport {
    return this.activeTransport;
  }

  protected async probeTransport(command: string | undefined, args: string[], nativeResume: boolean) {
    const probe = this.preferAcp && command
      ? await probeAcpAgent({ command, args, env: this.env, timeoutMs: 12_000 })
      : undefined;
    this.cachedAcpVerified = probe?.ok ?? false;
    this.activeTransport = probe?.ok ? "acp" : "native-cli";
    const acpCapabilities = probe?.ok ? probe.capabilities : undefined;
    return {
      transport: this.activeTransport,
      acpCapabilities,
      supportsResume: probe?.ok
        ? Boolean(acpCapabilities?.resumeSession || acpCapabilities?.loadSession)
        : nativeResume,
      reason: probe && !probe.ok
        ? `acp_unavailable_fallback_native_cli: ${probe.error ?? "handshake failed"}`
        : undefined,
    };
  }

  abstract dispatch(req: WorkerDispatchRequest, hooks: WorkerHooks): Promise<WorkerRunHandle>;

  resume(req: WorkerDispatchRequest & { nativeSessionId: string }, hooks: WorkerHooks) {
    return this.dispatch(req, hooks);
  }

  protected track(handle: WorkerRunHandle, runner: AcpRunner | NativeCliRunner): WorkerRunHandle {
    this.running.set(handle.dispatchId, runner);
    return {
      ...handle,
      done: handle.done.finally(() => { this.running.delete(handle.dispatchId); }),
    };
  }

  cancel(handle: WorkerRunHandle, gracePeriodMs?: number): Promise<void> {
    const runner = this.running.get(handle.dispatchId) ??
      (this.activeTransport === "acp" ? this.acpRunner : this.nativeRunner);
    return runner.cancel(handle, gracePeriodMs);
  }
}

export abstract class BuiltinAcpAdapter extends WorkerTransportAdapter {
  abstract readonly name: "agy" | "grok";
  abstract readonly defaultRoles: WorkerRole[];

  protected resolveBinary() {
    if (this.binaryOverride) return resolveExecutable([this.binaryOverride]);
    return resolveExecutable(process.platform === "win32" ? [this.name + ".exe", this.name] : [this.name]);
  }

  protected async probeModels(args: string[], loginRequired: RegExp): Promise<WorkerProbeResult> {
    const binaryPath = this.resolveBinary();
    const roles = [...this.defaultRoles];
    if (!binaryPath) {
      this.activeTransport = "native-cli";
      return {
        name: this.name, roles, binaryPath, transport: this.activeTransport,
        available: false, version: null, authStatus: "unknown", supportsResume: false,
        reason: `${this.name} binary not found on PATH`,
      };
    }
    const info = await runCommandCapture(binaryPath, ["--version"], { env: this.env, timeoutMs: 8_000 });
    const text = (info.stdout || info.stderr).trim();
    const version = info.exitCode === 0 && text ? text.split(/\r?\n/)[0]?.trim() ?? null : null;
    this.cachedVersion = version;

    const models = await runCommandCapture(binaryPath, ["models"], { env: this.env, timeoutMs: 12_000 });
    const output = (models.stdout + "\n" + models.stderr).trim();
    let authStatus: AuthStatus = "unknown";
    if (models.exitCode === 0 && output) authStatus = "authenticated";
    else if (loginRequired.test(output)) authStatus = "unauthenticated";

    const probe = await this.probeTransport(binaryPath, args, true);
    return {
      ...probe, name: this.name, roles, binaryPath, version, authStatus,
      available: version !== null && authStatus !== "unauthenticated",
      reason: authStatus === "unauthenticated" ? this.name + " is not authenticated" : probe.reason,
    };
  }
}

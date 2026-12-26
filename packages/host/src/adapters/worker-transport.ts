import type { WorkerDispatchRequest, WorkerHooks, WorkerRunHandle, WorkerTransport } from "@zimo/protocol";
import { AcpRunner } from "./acp-client.js";
import { NativeCliRunner } from "./process-utils.js";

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

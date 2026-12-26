import crypto from "node:crypto";
import {
  createUnavailableUsage,
  type Usage,
  type WorkerAdapter,
  type WorkerDispatchRequest,
  type WorkerExecutionResult,
  type WorkerHooks,
  type WorkerName,
  type WorkerProbeResult,
  type WorkerRole,
  type WorkerRunHandle,
  type WorkerTransport,
} from "@zimo/protocol";

export interface MockWorkerBehavior {
  name: WorkerName;
  defaultRoles?: WorkerRole[];
  transport?: WorkerTransport;
  available?: boolean;
  version?: string | null;
  authStatus?: "authenticated" | "unauthenticated" | "unknown";
  supportsResume?: boolean;
  binaryPath?: string | null;
  reason?: string;
  delayMs?: number;
  progressChunks?: string[];
  outputText?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  outcome?: string | null;
  usage?: Usage;
  nativeSessionId?: string | null;
  agentVersion?: string | null;
  model?: string | null;
  shouldFail?: boolean;
  errorMessage?: string | null;
  shouldTimeout?: boolean;
  cancelDelayMs?: number;
  handler?: (
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
    signal: AbortSignal,
  ) => Promise<Partial<WorkerExecutionResult> | void>;
}

const DEFAULT_ROLES_BY_WORKER: Readonly<Record<WorkerName, WorkerRole[]>> = {
  agy: ["planner", "reviewer"],
  codex: ["developer"],
  claude: ["reviewer", "developer", "planner"],
  grok: ["researcher"],
};

interface PendingMockRun {
  controller: AbortController;
  finishCancelled: () => void;
}

export class MockWorkerAdapter implements WorkerAdapter {
  readonly name: WorkerName;
  readonly defaultRoles: WorkerRole[];
  readonly transport: WorkerTransport;
  readonly resume?: (
    req: WorkerDispatchRequest & { nativeSessionId: string },
    hooks: WorkerHooks,
  ) => Promise<WorkerRunHandle>;

  private readonly config: MockWorkerBehavior;
  private readonly pendingRuns = new Map<string, PendingMockRun>();
  private pidCounter = 90_000;

  constructor(config: MockWorkerBehavior) {
    this.name = config.name;
    this.defaultRoles =
      config.defaultRoles ?? [...DEFAULT_ROLES_BY_WORKER[config.name]];
    this.transport = config.transport ?? "mock";
    this.config = config;

    if (config.supportsResume !== false) {
      this.resume = async (req, hooks) => this.execute(req, hooks);
    }
  }

  async probe(): Promise<WorkerProbeResult> {
    return {
      name: this.name,
      available: this.config.available ?? true,
      version:
        this.config.version !== undefined
          ? this.config.version
          : `mock-${this.name}-1.0.0`,
      authStatus: this.config.authStatus ?? "authenticated",
      roles: [...this.defaultRoles],
      supportsResume: this.config.supportsResume ?? true,
      binaryPath:
        this.config.binaryPath !== undefined
          ? this.config.binaryPath
          : `mock://${this.name}`,
      transport: this.transport,
      ...(this.config.reason !== undefined
        ? { reason: this.config.reason }
        : {}),
    };
  }

  async dispatch(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    return this.execute(req, hooks);
  }

  async cancel(handle: WorkerRunHandle, _gracePeriodMs?: number): Promise<void> {
    const run = this.pendingRuns.get(handle.dispatchId);
    if (!run) {
      return;
    }
    const cancelDelayMs = this.config.cancelDelayMs ?? 0;
    if (cancelDelayMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, cancelDelayMs);
      });
    }
    run.finishCancelled();
  }

  private async execute(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    const startedAtMs = Date.now();
    const pid = ++this.pidCounter;
    const controller = new AbortController();

    hooks.onStarted(pid);

    const done = new Promise<WorkerExecutionResult>((resolve) => {
      let settled = false;
      let workTimer: NodeJS.Timeout | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let emittedOutput = "";

      const emitChunk = (chunk: string): void => {
        emittedOutput += chunk;
        hooks.onProgress(chunk);
      };

      const settle = (result: WorkerExecutionResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (workTimer) {
          clearTimeout(workTimer);
          workTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        this.pendingRuns.delete(req.dispatchId);
        resolve(result);
      };

      const finishCancelled = (): void => {
        if (!controller.signal.aborted) {
          controller.abort();
        }
        settle({
          dispatchId: req.dispatchId,
          worker: this.name,
          transport: this.transport,
          status: "CANCELLED",
          nativeSessionId:
            req.nativeSessionId ??
            (this.config.nativeSessionId !== undefined
              ? this.config.nativeSessionId
              : null),
          stdout: emittedOutput ? `${emittedOutput}\n` : "",
          stderr: "cancelled",
          outputText: emittedOutput,
          outcome: "cancelled",
          usage:
            this.config.usage ??
            createUnavailableUsage("mock_adapter_cancelled"),
          exitCode: null,
          timedOut: false,
          cancelled: true,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          agentVersion: this.config.agentVersion ?? `mock-${this.name}-1.0.0`,
          model: this.config.model ?? null,
          errorMessage: "cancelled",
        });
      };

      this.pendingRuns.set(req.dispatchId, {
        controller,
        finishCancelled,
      });

      if (req.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          if (!controller.signal.aborted) {
            controller.abort();
          }
          settle({
            dispatchId: req.dispatchId,
            worker: this.name,
            transport: this.transport,
            status: "FAILED",
            nativeSessionId: req.nativeSessionId ?? null,
            stdout: emittedOutput ? `${emittedOutput}\n` : "",
            stderr: "execution timed out",
            outputText: emittedOutput,
            outcome: "timeout",
            usage:
              this.config.usage ??
              createUnavailableUsage("mock_adapter_timeout"),
            exitCode: null,
            timedOut: true,
            cancelled: false,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            agentVersion: this.config.agentVersion ?? `mock-${this.name}-1.0.0`,
            model: this.config.model ?? null,
            errorMessage: "EXECUTION_TIMEOUT",
          });
        }, req.timeoutMs);
        timeoutTimer.unref?.();
      }

      if (this.config.shouldTimeout) {
        if (this.config.progressChunks?.length) {
          for (const chunk of this.config.progressChunks) {
            emitChunk(chunk);
          }
        }
        // Intentionally never resolve until timeout or cancel triggers.
        return;
      }

      const runBody = async (): Promise<void> => {
        const chunks = this.config.progressChunks ?? [
          `[${this.name}] executing ${req.role} (${req.mode})`,
        ];
        for (const chunk of chunks) {
          if (settled || controller.signal.aborted) {
            return;
          }
          emitChunk(chunk);
        }

        let custom: Partial<WorkerExecutionResult> | void = undefined;
        if (this.config.handler) {
          custom = await this.config.handler(req, hooks, controller.signal);
          if (settled || controller.signal.aborted) {
            return;
          }
        }

        const nativeSessionId =
          custom?.nativeSessionId !== undefined
            ? custom.nativeSessionId
            : this.config.nativeSessionId !== undefined
              ? this.config.nativeSessionId
              : req.nativeSessionId ??
                `native_${this.name}_${crypto.randomUUID().slice(0, 8)}`;

        const failed = this.config.shouldFail === true;
        const outputText =
          custom?.outputText ??
          this.config.outputText ??
          (failed
            ? ""
            : `[mock:${this.name}] completed ${req.role} task for prompt: ${req.prompt.slice(0, 120)}`);

        const usage =
          custom?.usage ??
          this.config.usage ??
          createUnavailableUsage("mock_adapter_usage_not_configured");

        settle({
          dispatchId: req.dispatchId,
          worker: this.name,
          transport: custom?.transport ?? this.transport,
          status: custom?.status ?? (failed ? "FAILED" : "SUCCEEDED"),
          nativeSessionId,
          stdout: custom?.stdout ?? this.config.stdout ?? `${outputText}\n`,
          stderr:
            custom?.stderr ??
            this.config.stderr ??
            (failed ? (this.config.errorMessage ?? "mock worker failed") : ""),
          outputText,
          outcome:
            custom?.outcome !== undefined
              ? custom.outcome
              : failed
                ? "failed"
                : "completed",
          usage,
          exitCode:
            custom?.exitCode !== undefined
              ? custom.exitCode
              : this.config.exitCode !== undefined
                ? this.config.exitCode
                : failed
                  ? 1
                  : 0,
          timedOut: custom?.timedOut ?? false,
          cancelled: custom?.cancelled ?? false,
          durationMs:
            custom?.durationMs ?? Math.max(0, Date.now() - startedAtMs),
          agentVersion:
            custom?.agentVersion !== undefined
              ? custom.agentVersion
              : (this.config.agentVersion ?? `mock-${this.name}-1.0.0`),
          model:
            custom?.model !== undefined
              ? custom.model
              : (req.target?.model ?? this.config.model ?? null),
          errorMessage:
            custom?.errorMessage !== undefined
              ? custom.errorMessage
              : failed
                ? (this.config.errorMessage ?? "mock worker failed")
                : null,
        });
      };

      const delayMs = this.config.delayMs ?? 10;
      if (delayMs > 0) {
        workTimer = setTimeout(() => {
          void runBody().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            settle({
              dispatchId: req.dispatchId,
              worker: this.name,
              transport: this.transport,
              status: "FAILED",
              nativeSessionId: req.nativeSessionId ?? null,
              stdout: "",
              stderr: msg,
              outputText: "",
              outcome: "error",
              usage: createUnavailableUsage("mock_adapter_error"),
              exitCode: 1,
              timedOut: false,
              cancelled: false,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              agentVersion:
                this.config.agentVersion ?? `mock-${this.name}-1.0.0`,
              model: this.config.model ?? null,
              errorMessage: msg,
            });
          });
        }, delayMs);
        workTimer.unref?.();
      } else {
        void runBody();
      }
    });

    return {
      dispatchId: req.dispatchId,
      pid,
      done,
    };
  }
}

export function createMockWorkerAdapters(
  overrides?: Partial<Record<WorkerName, Partial<MockWorkerBehavior>>>,
): WorkerAdapter[] {
  const names: WorkerName[] = ["agy", "codex", "claude", "grok"];
  return names.map(
    (name) =>
      new MockWorkerAdapter({
        name,
        ...(overrides?.[name] ?? {}),
      }),
  );
}

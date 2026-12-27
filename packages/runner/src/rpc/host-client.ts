import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClaudeCodeAcpBinary, resolveCodexAcpBinary } from "./worker-binaries.js";
import {
  DEFAULT_DISPATCH_TIMEOUT_MS,
  EventNotificationSchema,
  JSONRPC_VERSION,
  JsonRpcErrorResponseSchema,
  JsonRpcSuccessResponseSchema,
  RPC_METHOD_SCHEMAS,
  SCHEMA_VERSION,
  ZimoRpcError,
  serializeNdjson,
  splitNdjsonBuffer,
  type CancelTaskParams,
  type CancelTaskResult,
  type CompleteTaskParams,
  type CompleteTaskResult,
  type CreateTaskParams,
  type CreateTaskResult,
  type DecideApprovalParams,
  type DecideApprovalResult,
  type DispatchTaskParams,
  type DispatchTaskResult,
  type ExecutionStatus,
  type HostInfoResult,
  type ListWorkersParams,
  type ListWorkersResult,
  type MemorySearchParams,
  type MemorySearchResult,
  type MemoryReadParams,
  type MemoryReadResult,
  type MemoryGetBriefParams,
  type MemoryGetBriefResult,
  type MemoryUpsertNoteParams,
  type MemoryUpsertNoteResult,
  type MemoryProfileParams,
  type MemoryProfileResult,
  type MemoryQuerySqlParams,
  type MemoryQuerySqlResult,
  type MemoryBackfillParams,
  type MemoryBackfillResult,
  type MemoryStatsParams,
  type MemoryStatsResult,
  type MergeAuthorizeParams,
  type MergeAuthorizeResult,
  type MergeManageParams,
  type MergeManageResult,
  type MessageWorkerParams,
  type MessageWorkerResult,
  type QueryTaskParams,
  type QueryTaskResult,
  type ReadResultParams,
  type ReadResultResult,
  type RecoveryStatusResult,
  type RequestApprovalParams,
  type RequestApprovalResult,
  type RpcMethodName,
  type RpcParamsByMethod,
  type RpcResultByMethod,
  type TraceEvent,
  type UsageSummaryParams,
  type UsageSummaryResult,
  type WorktreeManageParams,
  type WorktreeManageResult,
} from "@zimo/protocol";

export type HostEventListener = (event: TraceEvent) => void;

export interface HostClientOptions {
  zimoHome?: string;
  allowedWorkspaces?: readonly string[];
  /**
   * Passes `--privileged-cli` to the Host child process.
   * MUST ONLY be true for explicit human CLI approval commands (`zimo approve` / `zimo reject`).
   * MUST NEVER be true for Pi Runner LLM sessions.
   */
  privilegedCli?: boolean;
  /** Passes `--mock-workers` to the Host for deterministic offline runs. */
  mockWorkers?: boolean;
  /** Override executable (defaults to `process.execPath`). Enables clean Rust Host binary swap. */
  hostCommand?: string;
  /** Override exact CLI arguments passed to `hostCommand`. */
  hostArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  requestTimeoutMs?: number;
  onStderr?: (line: string, isHarmlessWarning: boolean) => void;
}

export interface WaitForDispatchOptions {
  taskId?: string;
  timeoutMs?: number;
  pollFallbackIntervalMs?: number;
  signal?: AbortSignal;
}

export interface HostRpcClient {
  readonly privilegedCli: boolean;
  hostInfo(): Promise<HostInfoResult>;
  listWorkers(params?: Omit<ListWorkersParams, "schemaVersion">): Promise<ListWorkersResult>;
  createTask(
    params: Omit<CreateTaskParams, "schemaVersion" | "constraints" | "acceptance"> & {
      constraints?: string[];
      acceptance?: string[];
    },
  ): Promise<CreateTaskResult>;
  requestApproval(
    params: Omit<RequestApprovalParams, "schemaVersion" | "action"> & {
      action?: string;
    },
  ): Promise<RequestApprovalResult>;
  decideApproval(
    params: Omit<DecideApprovalParams, "schemaVersion" | "decidedBy"> & {
      decidedBy?: string;
    },
  ): Promise<DecideApprovalResult>;
  dispatchTask(
    params: Omit<DispatchTaskParams, "schemaVersion" | "timeoutMs"> & {
      timeoutMs?: number;
    },
  ): Promise<DispatchTaskResult>;
  queryTask(
    params?: Omit<QueryTaskParams, "schemaVersion">,
  ): Promise<QueryTaskResult>;
  messageWorker(
    params: Omit<MessageWorkerParams, "schemaVersion" | "timeoutMs"> & {
      timeoutMs?: number;
    },
  ): Promise<MessageWorkerResult>;
  cancelTask(
    params: Omit<CancelTaskParams, "schemaVersion" | "gracePeriodMs"> & {
      gracePeriodMs?: number;
    },
  ): Promise<CancelTaskResult>;
  readResult(
    params: Omit<ReadResultParams, "schemaVersion">,
  ): Promise<ReadResultResult>;
  completeTask(
    params: Omit<CompleteTaskParams, "schemaVersion">,
  ): Promise<CompleteTaskResult>;
  recoveryStatus(): Promise<RecoveryStatusResult>;
  worktreeManage(
    params: Omit<WorktreeManageParams, "schemaVersion">,
  ): Promise<WorktreeManageResult>;
  mergeAuthorize(
    params: Omit<MergeAuthorizeParams, "schemaVersion" | "authorizedBy"> & {
      authorizedBy?: string;
    },
  ): Promise<MergeAuthorizeResult>;
  mergeManage(
    params: Omit<MergeManageParams, "schemaVersion">,
  ): Promise<MergeManageResult>;
  memorySearch(params?: Omit<MemorySearchParams, "schemaVersion">): Promise<MemorySearchResult>;
  memoryRead(params?: Omit<MemoryReadParams, "schemaVersion">): Promise<MemoryReadResult>;
  memoryGetBrief(params?: Omit<MemoryGetBriefParams, "schemaVersion">): Promise<MemoryGetBriefResult>;
  memoryUpsertNote(params: Omit<MemoryUpsertNoteParams, "schemaVersion">): Promise<MemoryUpsertNoteResult>;
  memoryProfile(params: Omit<MemoryProfileParams, "schemaVersion">): Promise<MemoryProfileResult>;
  memoryQuerySql(params: Omit<MemoryQuerySqlParams, "schemaVersion">): Promise<MemoryQuerySqlResult>;
  memoryBackfill(params?: Omit<MemoryBackfillParams, "schemaVersion">): Promise<MemoryBackfillResult>;
  memoryStats(params?: Omit<MemoryStatsParams, "schemaVersion">): Promise<MemoryStatsResult>;
  usageSummary(
    params?: Omit<UsageSummaryParams, "schemaVersion">,
  ): Promise<UsageSummaryResult>;
  waitForDispatch(
    dispatchId: string,
    options?: WaitForDispatchOptions,
  ): Promise<ReadResultResult>;
  onEvent(listener: HostEventListener): () => void;
  close(): Promise<void>;
}

interface PendingRequest {
  method: RpcMethodName;
  resolve: (value: unknown) => void;
  reject: (error: Error, confirmed?: boolean) => void;
  timer: NodeJS.Timeout;
}

const TERMINAL_EXECUTION_STATUSES: ReadonlySet<ExecutionStatus> = new Set([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "UNKNOWN",
]);

const MAX_STDERR_LINES = 200;
export const DEFAULT_WAIT_GRACE_BUFFER_MS = 15_000;

export function dispatchWaitMs(timeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS): number {
  return timeoutMs + DEFAULT_WAIT_GRACE_BUFFER_MS;
}

export function isHarmlessHostStderrLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return true;
  }
  return (
    /ExperimentalWarning:\s*SQLite is an experimental feature/i.test(trimmed) ||
    /^\(node:\d+\)\s+ExperimentalWarning:/i.test(trimmed) ||
    /^\(Use `node --trace-warnings/i.test(trimmed)
  );
}

function rustHostBinaryName(): string {
  return process.platform === "win32" ? "zimo-host.exe" : "zimo-host";
}

function bundledPaths() {
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  return {
    app,
    manifestPath: path.join(app, "../manifest.json"),
    pkgPath: path.join(app, "package.json"),
    binary: path.join(app, "../runtime", rustHostBinaryName()),
  };
}

function hasBundledRustHost(): boolean {
  const { manifestPath, binary } = bundledPaths();
  try {
    fs.lstatSync(binary);
    return true;
  } catch {
    // Fall through to check manifest declaration (catches deleted binaries).
  }
  try {
    return Boolean(JSON.parse(fs.readFileSync(manifestPath, "utf8")).rustHost);
  } catch {
    return false;
  }
}

function bundledHost(): string {
  const target = `${process.platform}-${process.arch}`;
  const { manifestPath, pkgPath, binary } = bundledPaths();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const host = manifest.rustHost;
  if (
    manifest.schemaVersion !== 1 ||
    manifest.target !== target ||
    manifest.version !== pkg.version ||
    !host ||
    typeof host.size !== "number" ||
    typeof host.sha256 !== "string" ||
    !fs.lstatSync(binary).isFile() ||
    fs.statSync(binary).size !== host.size ||
    createHash("sha256").update(fs.readFileSync(binary)).digest("hex") !== host.sha256.toLowerCase()
  ) {
    throw new Error("Bundled Rust Host failed integrity verification");
  }
  return binary;
}

export function resolveDefaultRustHostPath(): string {
  if (hasBundledRustHost()) {
    return bundledPaths().binary;
  }
  const binaryName = rustHostBinaryName();
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../../host-rust/target/release", binaryName),
    path.resolve(currentDir, "../../../host-rust/target/debug", binaryName),
    path.resolve(currentDir, "../../../../packages/host-rust/target/release", binaryName),
    path.resolve(currentDir, "../../../../packages/host-rust/target/debug", binaryName),
    path.resolve(process.cwd(), "packages/host-rust/target/release", binaryName),
    path.resolve(process.cwd(), "packages/host-rust/target/debug", binaryName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function resolveRustHostBinary(env: NodeJS.ProcessEnv): string {
  const requested = env["ZIMO_RUST_HOST"]?.trim();
  if (requested?.toLowerCase() === "ts") {
    throw new Error("TypeScript Host has been removed; Zimo runs exclusively on the Rust Host");
  }
  if (requested === "bundled") {
    return bundledHost();
  }
  if (requested) {
    if (!path.isAbsolute(requested)) {
      throw new Error("ZIMO_RUST_HOST requires an absolute executable path");
    }
    return requested;
  }
  if (hasBundledRustHost()) {
    return bundledHost();
  }
  const resolved = resolveDefaultRustHostPath();
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Rust Host binary not found (${resolved}). Run \`pnpm build:rust\` or install a bundled Zimo release.`,
    );
  }
  return resolved;
}

export class HostClient implements HostRpcClient {
  readonly privilegedCli: boolean;
  private readonly options: HostClientOptions;
  private readonly requestTimeoutMs: number;
  private child: ChildProcess | null = null;
  private closed = false;
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private readonly stderrLines: string[] = [];
  private readonly significantStderrLines: string[] = [];
  private readonly pending = new Map<number | string, PendingRequest>();
  private readonly eventListeners = new Set<HostEventListener>();
  private dispatchUncertain = false;
  private exitError: Error | null = null;

  constructor(options: HostClientOptions = {}) {
    this.options = options;
    this.privilegedCli = options.privilegedCli === true;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  }

  start(): void {
    if (this.exitError) throw this.exitError;
    if (this.child || this.closed) {
      return;
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.options.env,
    };
    if (this.options.zimoHome) {
      env["ZIMO_HOME"] = this.options.zimoHome;
    }
    const hasExplicitHost = this.options.hostCommand !== undefined || this.options.hostArgs !== undefined;
    const native = hasExplicitHost ? undefined : resolveRustHostBinary(env);
    if (native && !this.options.mockWorkers) {
      const codex = resolveCodexAcpBinary()?.resolvedPath;
      const claude = resolveClaudeCodeAcpBinary()?.resolvedPath;
      if (codex) env["ZIMO_ACP_CODEX"] = codex;
      else delete env["ZIMO_ACP_CODEX"];
      if (claude) env["ZIMO_ACP_CLAUDE"] = claude;
      else delete env["ZIMO_ACP_CLAUDE"];
      env["ZIMO_NODE_EXECUTABLE"] = process.execPath;
    }
    const command = this.options.hostCommand ?? native!;
    const args = this.options.hostArgs
      ? [...this.options.hostArgs]
      : this.buildDefaultHostArgs();

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      cwd: this.options.cwd,
      windowsHide: true,
    });

    this.child = child;
    this.exitError = null;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });

    child.stderr?.on("data", (chunk: string) => {
      this.handleStderrChunk(chunk);
    });

    child.on("error", (err: Error) => {
      const wrapped = new Error(`Failed to spawn zimo-host (${command}): ${err.message}`);
      this.exitError = wrapped;
      this.rejectAllPending(wrapped);
    });

    child.on("close", (code, signal) => {
      this.child = null;
      if (this.stderrBuffer.trim().length > 0) {
        this.recordStderrLine(this.stderrBuffer);
        this.stderrBuffer = "";
      }
      if (!this.closed) {
        const stderrTail = this.significantStderrLines.slice(-10).join("\n");
        const detail = stderrTail ? `\nHost stderr:\n${stderrTail}` : "";
        const err = new Error(
          `zimo-host exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail}`,
        );
        this.exitError = err;
        this.rejectAllPending(err);
      } else {
        this.rejectAllPending(new Error("HostClient closed"));
      }
    });
  }

  getStderrLines(): readonly string[] {
    return [...this.stderrLines];
  }

  getSignificantStderrLines(): readonly string[] {
    return [...this.significantStderrLines];
  }

  onEvent(listener: HostEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async call<M extends RpcMethodName>(
    method: M,
    params: Omit<RpcParamsByMethod[M], "schemaVersion"> & {
      schemaVersion?: typeof SCHEMA_VERSION;
    },
    timeoutMs?: number,
  ): Promise<RpcResultByMethod[M]> {
    if (this.closed) {
      throw new Error("HostClient is closed");
    }
    const dispatch = method === "dispatch_task" || method === "message_worker";
    if (dispatch && this.dispatchUncertain) {
      throw new Error("Previous dispatch outcome unknown. Check task state, Worker ownership and idempotency key before restarting.");
    }
    this.start();
    const child = this.child;
    if (!child || !child.stdin) {
      throw this.exitError ?? new Error("zimo-host process is not running");
    }

    const schemaEntry = RPC_METHOD_SCHEMAS[method];
    const fullParams = {
      ...params,
      schemaVersion: SCHEMA_VERSION,
    };
    const validatedParams = schemaEntry.params.parse(fullParams);

    const id = this.nextId++;
    const payload = serializeNdjson({
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      params: validatedParams,
    });

    const effectiveTimeoutMs = timeoutMs ?? this.requestTimeoutMs;

    return await new Promise<RpcResultByMethod[M]>((resolve, reject) => {
      const fail = (error: Error, confirmed = false) => {
        if (dispatch && !confirmed) this.dispatchUncertain = true;
        reject(error);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(
          new ZimoRpcError(
            "EXECUTION_TIMEOUT",
            `Host RPC "${method}" timed out after ${effectiveTimeoutMs}ms`,
          ),
        );
      }, effectiveTimeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as RpcResultByMethod[M]),
        reject: fail,
        timer,
      });

      child.stdin!.write(payload, "utf8", (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            fail(
              new Error(`Failed writing RPC "${method}" to zimo-host stdin: ${err.message}`),
            );
          }
        }
      });
    });
  }

  async hostInfo(): Promise<HostInfoResult> {
    return this.call("host.info", {});
  }

  async listWorkers(
    params: Omit<ListWorkersParams, "schemaVersion"> = {},
  ): Promise<ListWorkersResult> {
    return this.call("list_workers", params);
  }

  async createTask(
    params: Omit<CreateTaskParams, "schemaVersion" | "constraints" | "acceptance"> & {
      constraints?: string[];
      acceptance?: string[];
    },
  ): Promise<CreateTaskResult> {
    return this.call("create_task", {
      ...params,
      constraints: params.constraints ?? [],
      acceptance: params.acceptance ?? [],
    });
  }

  async requestApproval(
    params: Omit<RequestApprovalParams, "schemaVersion" | "action"> & {
      action?: string;
    },
  ): Promise<RequestApprovalResult> {
    return this.call("request_approval", {
      ...params,
      action: params.action ?? "approve_plan",
    });
  }

  async decideApproval(
    params: Omit<DecideApprovalParams, "schemaVersion" | "decidedBy"> & {
      decidedBy?: string;
    },
  ): Promise<DecideApprovalResult> {
    return this.call("decide_approval", {
      ...params,
      decidedBy: params.decidedBy ?? "cli-user",
    });
  }

  async dispatchTask(
    params: Omit<DispatchTaskParams, "schemaVersion" | "timeoutMs"> & {
      timeoutMs?: number;
    },
  ): Promise<DispatchTaskResult> {
    return this.call("dispatch_task", {
      ...params,
      timeoutMs: params.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS,
    });
  }

  async queryTask(
    params: Omit<QueryTaskParams, "schemaVersion"> = {},
  ): Promise<QueryTaskResult> {
    return this.call("query_task", params);
  }

  async messageWorker(
    params: Omit<MessageWorkerParams, "schemaVersion" | "timeoutMs"> & {
      timeoutMs?: number;
    },
  ): Promise<MessageWorkerResult> {
    return this.call("message_worker", {
      ...params,
      timeoutMs: params.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS,
    });
  }

  async cancelTask(
    params: Omit<CancelTaskParams, "schemaVersion" | "gracePeriodMs"> & {
      gracePeriodMs?: number;
    },
  ): Promise<CancelTaskResult> {
    return this.call("cancel_task", params);
  }

  async readResult(
    params: Omit<ReadResultParams, "schemaVersion">,
  ): Promise<ReadResultResult> {
    return this.call("read_result", params);
  }

  memorySearch(params?: Omit<MemorySearchParams, "schemaVersion">): Promise<MemorySearchResult> {
    return this.call("memory_search", params ?? { query: "" });
  }

  memoryRead(params?: Omit<MemoryReadParams, "schemaVersion">): Promise<MemoryReadResult> {
    return this.call("memory_read", params ?? {});
  }

  memoryGetBrief(params?: Omit<MemoryGetBriefParams, "schemaVersion">): Promise<MemoryGetBriefResult> {
    return this.call("memory_get_brief", params ?? {});
  }

  memoryUpsertNote(params: Omit<MemoryUpsertNoteParams, "schemaVersion">): Promise<MemoryUpsertNoteResult> {
    return this.call("memory_upsert_note", params);
  }

  memoryProfile(params: Omit<MemoryProfileParams, "schemaVersion">): Promise<MemoryProfileResult> {
    return this.call("memory_profile", params);
  }

  memoryQuerySql(params: Omit<MemoryQuerySqlParams, "schemaVersion">): Promise<MemoryQuerySqlResult> {
    return this.call("memory_query_sql", params);
  }

  memoryBackfill(params?: Omit<MemoryBackfillParams, "schemaVersion">): Promise<MemoryBackfillResult> {
    return this.call("memory_backfill", params ?? {});
  }

  memoryStats(params?: Omit<MemoryStatsParams, "schemaVersion">): Promise<MemoryStatsResult> {
    return this.call("memory_stats", params ?? {});
  }

  async usageSummary(
    params: Omit<UsageSummaryParams, "schemaVersion"> = {},
  ): Promise<UsageSummaryResult> {
    return this.call("usage_summary", params);
  }

  async completeTask(
    params: Omit<CompleteTaskParams, "schemaVersion">,
  ): Promise<CompleteTaskResult> {
    return this.call("complete_task", params);
  }

  async recoveryStatus(): Promise<RecoveryStatusResult> {
    return this.call("recovery_status", {});
  }

  async worktreeManage(
    params: Omit<WorktreeManageParams, "schemaVersion">,
  ): Promise<WorktreeManageResult> {
    return this.call("worktree_manage", params);
  }

  async mergeAuthorize(
    params: Omit<MergeAuthorizeParams, "schemaVersion" | "authorizedBy"> & {
      authorizedBy?: string;
    },
  ): Promise<MergeAuthorizeResult> {
    return this.call("merge_authorize", {
      ...params,
      authorizedBy: params.authorizedBy ?? "cli-user",
    });
  }

  async mergeManage(
    params: Omit<MergeManageParams, "schemaVersion">,
  ): Promise<MergeManageResult> {
    return this.call("merge_manage", params);
  }

  /**
   * Waits for an asynchronous Worker dispatch to reach a terminal status.
   * Primarily driven by Host `worker.finished` event notifications, with a
   * low-frequency `query_task` / `read_result` fallback so the Runner LLM never polls.
   */
  async waitForDispatch(
    dispatchId: string,
    options: WaitForDispatchOptions = {},
  ): Promise<ReadResultResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
    const pollFallbackIntervalMs = Math.max(
      250,
      options.pollFallbackIntervalMs ?? 2_000,
    );

    const tryReadTerminal = async (): Promise<ReadResultResult | null> => {
      try {
        const res = await this.readResult({
          dispatchId,
          ...(options.taskId ? { taskId: options.taskId } : {}),
        });
        if (TERMINAL_EXECUTION_STATUSES.has(res.status)) {
          return res;
        }
        return null;
      } catch (err) {
        if (options.taskId) {
          const queried = await this.queryTask({ taskId: options.taskId });
          const exec = queried.executions.find((e) => e.dispatchId === dispatchId);
          if (exec && TERMINAL_EXECUTION_STATUSES.has(exec.status)) {
            return await this.readResult({ dispatchId, taskId: options.taskId });
          }
          return null;
        }
        throw err;
      }
    };

    const immediate = await tryReadTerminal();
    if (immediate) {
      return immediate;
    }

    return await new Promise<ReadResultResult>((resolve, reject) => {
      let settled = false;
      let checking = false;

      const finish = (fn: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(fallbackTimer);
        unsubscribe();
        options.signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const checkAndResolve = async (): Promise<void> => {
        if (settled || checking) {
          return;
        }
        checking = true;
        try {
          const result = await tryReadTerminal();
          if (result) {
            finish(() => resolve(result));
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          finish(() => reject(error));
        } finally {
          checking = false;
        }
      };

      const unsubscribe = this.onEvent((event) => {
        if (event.dispatchId !== dispatchId) {
          return;
        }
        if (event.eventType === "error" && event.status === "BLOCKED") {
          const payload =
            event.payload && typeof event.payload === "object"
              ? (event.payload as Record<string, unknown>)
              : {};
          const msg =
            typeof payload["message"] === "string"
              ? payload["message"]
              : typeof payload["reason"] === "string"
                ? payload["reason"]
                : "queued dispatch blocked";
          finish(() =>
            reject(
              new ZimoRpcError(
                "INVALID_STATE_TRANSITION",
                `Dispatch "${dispatchId}" became BLOCKED: ${msg}`,
              ),
            ),
          );
          return;
        }
        if (
          event.eventType === "worker.finished" ||
          (event.eventType === "error" &&
            (event.status === "FAILED" ||
              event.status === "CANCELLED" ||
              event.status === "UNKNOWN"))
        ) {
          void checkAndResolve();
        }
      });

      const onAbort = (): void => {
        finish(() =>
          reject(
            new ZimoRpcError(
              "EXECUTION_TIMEOUT",
              `Waiting for dispatch "${dispatchId}" was aborted`,
            ),
          ),
        );
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timeoutTimer = setTimeout(() => {
        finish(() =>
          reject(
            new ZimoRpcError(
              "EXECUTION_TIMEOUT",
              `Timed out waiting for dispatch "${dispatchId}" after ${timeoutMs}ms`,
            ),
          ),
        );
      }, timeoutMs);
      timeoutTimer.unref?.();

      const fallbackTimer = setInterval(() => {
        void checkAndResolve();
      }, pollFallbackIntervalMs);
      fallbackTimer.unref?.();
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const child = this.child;
    this.rejectAllPending(new Error("HostClient closed"));

    if (!child) {
      return;
    }

    await new Promise<void>((resolve) => {
      let resolved = false;
      const done = (): void => {
        if (!resolved) {
          resolved = true;
          clearTimeout(killTimer);
          resolve();
        }
      };

      child.once("close", done);
      child.once("exit", done);

      try {
        child.stdin?.end();
      } catch {
        // Ignore broken pipe on close.
      }

      const killTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Process already exited.
        }
        done();
      }, 6_000);
      killTimer.unref?.();
    });
    this.child = null;
  }

  private buildDefaultHostArgs(): string[] {
    const args: string[] = [];
    if (this.options.zimoHome) {
      args.push("--zimo-home", this.options.zimoHome);
    }
    for (const workspace of this.options.allowedWorkspaces ?? []) {
      args.push("--allowed-workspace", workspace);
    }
    if (this.privilegedCli) {
      args.push("--privileged-cli");
    }
    if (this.options.mockWorkers) {
      args.push("--mock-workers");
    }
    return args;
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    const { lines, remainder } = splitNdjsonBuffer(this.stdoutBuffer);
    this.stdoutBuffer = remainder;

    for (const line of lines) {
      this.handleStdoutLine(line);
    }
  }

  private handleStdoutLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.recordStderrLine(`[host-client] Malformed JSON on Host stdout: ${detail}`);
      return;
    }

    if (!raw || typeof raw !== "object") {
      return;
    }

    const record = raw as Record<string, unknown>;

    // Notification from Host (no `id`, has `method: "event"`)
    if (!("id" in record) && record["method"] === "event") {
      const parsed = EventNotificationSchema.safeParse(raw);
      if (parsed.success) {
        for (const listener of this.eventListeners) {
          try {
            listener(parsed.data.params);
          } catch {
            // Listener exceptions must not tear down the RPC transport.
          }
        }
      }
      return;
    }

    // JSON-RPC response correlated by `id`
    if ("id" in record) {
      const id = record["id"];
      if (typeof id !== "number" && typeof id !== "string") {
        return;
      }
      const pending = this.pending.get(id);
      if (!pending) {
        return;
      }
      this.pending.delete(id);
      clearTimeout(pending.timer);

      if ("error" in record) {
        const parsedErr = JsonRpcErrorResponseSchema.safeParse(raw);
        if (parsedErr.success) {
          const errObj = parsedErr.data.error;
          pending.reject(
            new ZimoRpcError(
              errObj.data.errorCode,
              errObj.message,
              errObj.data.details,
            ),
            true,
          );
        } else {
          pending.reject(
            new ZimoRpcError(
              "INTERNAL_ERROR",
              `Host returned invalid JSON-RPC error envelope for "${pending.method}"`,
              raw,
            ),
          );
        }
        return;
      }

      const parsedSuccess = JsonRpcSuccessResponseSchema.safeParse(raw);
      if (!parsedSuccess.success) {
        pending.reject(
          new ZimoRpcError(
            "INTERNAL_ERROR",
            `Host returned invalid JSON-RPC success envelope for "${pending.method}"`,
            raw,
          ),
        );
        return;
      }

      const resultSchema = RPC_METHOD_SCHEMAS[pending.method].result;
      const validatedResult = resultSchema.safeParse(parsedSuccess.data.result);
      if (!validatedResult.success) {
        pending.reject(
          new ZimoRpcError(
            "INTERNAL_ERROR",
            `Host returned schema-invalid result for "${pending.method}": ${validatedResult.error.message}`,
            validatedResult.error.issues,
          ),
        );
        return;
      }
      pending.resolve(validatedResult.data);
    }
  }

  private handleStderrChunk(chunk: string): void {
    this.stderrBuffer += chunk;
    const parts = this.stderrBuffer.split(/\r?\n/);
    this.stderrBuffer = parts.pop() ?? "";
    for (const line of parts) {
      this.recordStderrLine(line);
    }
  }

  private recordStderrLine(line: string): void {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed) {
      return;
    }
    this.stderrLines.push(trimmed);
    if (this.stderrLines.length > MAX_STDERR_LINES) {
      this.stderrLines.shift();
    }
    const harmless = isHarmlessHostStderrLine(trimmed);
    if (!harmless) {
      this.significantStderrLines.push(trimmed);
      if (this.significantStderrLines.length > MAX_STDERR_LINES) {
        this.significantStderrLines.shift();
      }
    }
    this.options.onStderr?.(trimmed, harmless);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

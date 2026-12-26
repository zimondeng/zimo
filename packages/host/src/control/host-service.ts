import { spawnSync } from "node:child_process";
import { selectReusableSession, buildFallbackHandoffPrompt, executionDelta, workerUsage } from "./session-affinity.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  PROTOCOL_VERSION,
  RPC_METHOD_SCHEMAS,
  ZimoRpcError,
  createUnavailableUsage, normalizeUsageMetrics, UsageSchema,
  type ApprovalRecord,
  type ArtifactKind,
  type ArtifactRef,
  type CancelTaskParams,
  type CancelTaskResult,
  type CreateTaskParams,
  type CreateTaskResult,
  type DecideApprovalParams,
  type DecideApprovalResult,
  type DispatchTaskParams,
  type DispatchTaskResult,
  type ExecutionMode,
  type EnrichedExecutionUsageItem,
  type Handoff,
  type HostImpl,
  type HostInfoParams,
  type HostInfoResult,
  type ListWorkersParams,
  type ListWorkersResult,
  type MessageWorkerParams,
  type MessageWorkerResult,
  type QualityGrade,
  type QueryTaskParams,
  type QueryTaskResult,
  type ReadResultParams,
  type ReadResultResult,
  type RequestApprovalParams,
  type RequestApprovalResult,
  type RpcMethodName,
  type RpcParamsByMethod,
  type RpcResultByMethod,
  type TaskRecord,
  type TaskStatus,
  type Usage,
  type UsageAggregateMetrics,
  type UsageSummaryParams,
  type UsageSummaryResult,
  type WorkerAdapter,
  type WorkerConfigOverride,
  type WorkerDispatchRequest,
  type WorkerExecutionResult,
  type WorkerName,
  type WorkerProbeResult,
  type WorkerRole,
  type WorkerRunHandle,
  type WorkerUsageBreakdown,
} from "@zimo/protocol";
import { MemoryStore, ReadOnlySqlSandbox, type MemoryEntryInput } from "../memory/index.js";
import type { z } from "zod";
import { isProcessAlive } from "../adapters/process-utils.js";
import {
  HostDatabase,
  toExecutionSummary,
  type ExecutionRecord,
  type ExecutionTelemetryRow,
} from "../db/sqlite.js";
import {
  TokenOptimizerTelemetry,
  WORKER_TOKEN_OPTIMIZER_META,
  mergeEnrichedUsage,
  type TokenOptimizerOptions,
} from "../telemetry/token-optimizer.js";
import {
  TraceWriter,
  type TraceEventListener,
} from "./trace-writer.js";
import { WorkspaceGuard } from "./workspace-guard.js";

export type WorkerAdapterCollection =
  | readonly WorkerAdapter[]
  | ReadonlyMap<WorkerName, WorkerAdapter>
  | Partial<Record<WorkerName, WorkerAdapter>>;

export interface HostServiceOptions {
  zimoHome: string;
  allowedWorkspaces: readonly string[];
  adapters?: WorkerAdapterCollection;
  readWorkerConfig?: (worker: WorkerName) => WorkerConfigOverride | undefined;
  hostImpl?: HostImpl;
  defaultTimeoutMs?: number;
  defaultCancelGracePeriodMs?: number;
  tokenOptimizer?: TokenOptimizerTelemetry | TokenOptimizerOptions | false;
}

interface ActiveExecution {
  dispatchId: string;
  taskId: string;
  runId: string;
  sessionId: string;
  worker: WorkerName;
  role: WorkerRole;
  mode: ExecutionMode;
  workspace: string;
  artifactDir: string;
  startedAtMs: number;
  adapter: WorkerAdapter;
  handle: WorkerRunHandle;
  timeoutTimer: NodeJS.Timeout | null;
  settled: boolean;
  cancelRequested: boolean;
  timedOutByHost: boolean;
  flushProgress: () => void;
  finalizePromise: Promise<void>;
  resolveFinalize: () => void;
}

const WORKER_ORDER: readonly WorkerName[] = ["agy", "codex", "claude", "grok"];

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function sha256Hex(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function normalizeAdapters(
  adapters?: WorkerAdapterCollection,
): Map<WorkerName, WorkerAdapter> {
  const map = new Map<WorkerName, WorkerAdapter>();
  if (!adapters) {
    return map;
  }
  if (adapters instanceof Map) {
    for (const [name, adapter] of adapters.entries()) {
      if (adapter) {
        map.set(name, adapter);
      }
    }
    return map;
  }
  if (Array.isArray(adapters)) {
    for (const adapter of adapters) {
      map.set(adapter.name, adapter);
    }
    return map;
  }
  for (const adapter of Object.values(adapters)) {
    if (adapter) {
      map.set(adapter.name, adapter);
    }
  }
  return map;
}

function formatHandoffPrompt(
  handoff: Handoff,
  explicitPrompt?: string,
  originalPrompt?: string | null,
): string {
  const sections: string[] = [];
  if (explicitPrompt && explicitPrompt.trim().length > 0) {
    sections.push(explicitPrompt.trim());
  }
  sections.push(`Goal:\n${handoff.goal}`);
  if (handoff.planVersion !== undefined) {
    sections.push(`Plan Version: v${handoff.planVersion}`);
  }
  if (handoff.planSummary) {
    sections.push(`Plan Summary:\n${handoff.planSummary}`);
  }
  if (handoff.constraints && handoff.constraints.length > 0) {
    sections.push(
      `Constraints:\n${handoff.constraints.map((c) => `- ${c}`).join("\n")}`,
    );
  }
  if (handoff.acceptanceCriteria && handoff.acceptanceCriteria.length > 0) {
    sections.push(
      `Acceptance Criteria:\n${handoff.acceptanceCriteria.map((a) => `- ${a}`).join("\n")}`,
    );
  }
  if (handoff.artifactRefs && handoff.artifactRefs.length > 0) {
    sections.push(
      `Referenced Artifacts:\n${handoff.artifactRefs.map((r) => `- ${r}`).join("\n")}`,
    );
  }
  if (handoff.context) {
    sections.push(`Context:\n${handoff.context}`);
  }
  const assembled = sections.join("\n\n");
  const verbatim = originalPrompt?.trim();
  if (
    verbatim &&
    verbatim !== handoff.goal.trim() &&
    !assembled.includes(verbatim)
  ) {
    return `Original User Request (verbatim):\n${verbatim}\n\n${assembled}`;
  }
  return assembled;
}

function parseParams<S extends z.ZodType>(
  schema: S,
  raw: unknown,
  method: string,
): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ZimoRpcError(
      "INVALID_PARAMS",
      `Invalid params for ${method}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
      parsed.error.issues,
    );
  }
  return parsed.data;
}

export class HostService {
  readonly zimoHome: string;
  readonly hostImpl: HostImpl;
  readonly db: HostDatabase;
  readonly memoryStore: MemoryStore;
  readonly sqlSandbox: ReadOnlySqlSandbox;
  readonly workspaceGuard: WorkspaceGuard;
  readonly traceWriter: TraceWriter;

  private readonly readWorkerConfig: HostServiceOptions["readWorkerConfig"];
  private readonly adapters: Map<WorkerName, WorkerAdapter>;
  private readonly probeCache = new Map<WorkerName, WorkerProbeResult>();
  private readonly probeInFlight = new Map<WorkerName, Promise<WorkerProbeResult>>();
  private readonly activeExecutions = new Map<string, ActiveExecution>();
  private readonly finalizingExecutions = new Set<Promise<void>>();
  private readonly tokenOptimizer: TokenOptimizerTelemetry | null;
  private readonly defaultTimeoutMs: number;
  private readonly defaultCancelGracePeriodMs: number;
  private closing = false;
  private closed = false;

  constructor(options: HostServiceOptions) {
    this.zimoHome = path.resolve(options.zimoHome);
    this.hostImpl = options.hostImpl ?? "ts";
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
    this.defaultCancelGracePeriodMs =
      options.defaultCancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS;

    fs.mkdirSync(this.zimoHome, { recursive: true });
    fs.mkdirSync(path.join(this.zimoHome, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(this.zimoHome, "logs"), { recursive: true });

    this.db = new HostDatabase(path.join(this.zimoHome, "state.sqlite"));
    this.memoryStore = new MemoryStore(this.db, this.zimoHome);
    this.sqlSandbox = new ReadOnlySqlSandbox({
      dbPath: this.db.getDbPath(),
      fallbackReadOnlyDb: this.db.getDbPath() === ":memory:" ? this.db.raw : undefined,
    });
    this.workspaceGuard = new WorkspaceGuard(options.allowedWorkspaces);
    this.traceWriter = new TraceWriter(this.zimoHome, this.db);
    this.readWorkerConfig = options.readWorkerConfig;
    this.adapters = normalizeAdapters(options.adapters);

    const allMock =
      this.adapters.size > 0 &&
      [...this.adapters.values()].every((a) => a.transport === "mock");
    if (
      options.tokenOptimizer === false ||
      (options.tokenOptimizer === undefined && allMock)
    ) {
      this.tokenOptimizer = null;
    } else if (
      options.tokenOptimizer &&
      typeof options.tokenOptimizer === "object" &&
      "inspectSessions" in options.tokenOptimizer &&
      typeof options.tokenOptimizer.inspectSessions === "function"
    ) {
      this.tokenOptimizer = options.tokenOptimizer;
    } else {
      this.tokenOptimizer = new TokenOptimizerTelemetry(
        this.zimoHome,
        options.tokenOptimizer as TokenOptimizerOptions | undefined,
      );
    }

    this.reconcileInFlightExecutions();
  }

  onEvent(listener: TraceEventListener): () => void {
    return this.traceWriter.subscribe(listener);
  }

  /**
   * Startup reconciliation rule (p0-spec §4.2):
   * Any leftover execution in STARTING or RUNNING is marked UNKNOWN with
   * error_message = 'host_restarted_before_completion' and an `error` event is emitted.
   * Leftover executions are NEVER auto-redispatched.
   */
  private reconcileInFlightExecutions(): void {
    const inFlight = this.db.listInFlightExecutions();
    if (inFlight.length === 0) {
      return;
    }
    const now = new Date().toISOString();

    for (const exec of inFlight) {
      // Do not mark executions belonging to another live zimo-host process as UNKNOWN.
      if (
        exec.hostPid != null &&
        exec.hostPid !== process.pid &&
        isProcessAlive(exec.hostPid)
      ) {
        continue;
      }

      const task = this.db.getTask(exec.taskId);
      this.db.transaction(() => {
        if (exec.sessionId) this.db.updateSession(exec.sessionId, { status: "CLOSED" }, now);
        this.db.markExecutionUnknown(
          exec.dispatchId,
          "host_restarted_before_completion",
          now,
        );
        if (task && task.status === "RUNNING") {
          this.db.updateTaskStatus(task.taskId, "UNKNOWN", now, task.version);
        }
      });

      this.traceWriter.emit({
        runId: task?.runId ?? null,
        taskId: exec.taskId,
        dispatchId: exec.dispatchId,
        sessionId: exec.sessionId,
        eventType: "error",
        source: "host",
        timestamp: now,
        status: "UNKNOWN",
        payload: {
          reason: "host_restarted_before_completion",
          previousStatus: exec.status,
          worker: exec.worker,
          transport: exec.transport,
          reconciledOnStartup: true,
        },
      });
    }
  }

  private recordMemoryEntrySafe(input: MemoryEntryInput): void {
    try {
      this.memoryStore.appendEntry(input);
    } catch {
      console.warn(`Memory capture failed for ${input.kind}`);
    }
  }

  async invoke<M extends RpcMethodName>(
    method: M,
    rawParams: RpcParamsByMethod[M] | unknown,
  ): Promise<RpcResultByMethod[M]> {
    switch (method) {
      case "host.info":
        return (await this.hostInfo(
          rawParams as HostInfoParams,
        )) as RpcResultByMethod[M];
      case "list_workers":
        return (await this.listWorkers(
          rawParams as ListWorkersParams,
        )) as RpcResultByMethod[M];
      case "create_task":
        return (await this.createTask(
          rawParams as CreateTaskParams,
        )) as RpcResultByMethod[M];
      case "request_approval":
        return (await this.requestApproval(
          rawParams as RequestApprovalParams,
        )) as RpcResultByMethod[M];
      case "decide_approval":
        return (await this.decideApproval(
          rawParams as DecideApprovalParams,
        )) as RpcResultByMethod[M];
      case "dispatch_task":
        return (await this.dispatchTask(
          rawParams as DispatchTaskParams,
        )) as RpcResultByMethod[M];
      case "query_task":
        return (await this.queryTask(
          rawParams as QueryTaskParams,
        )) as RpcResultByMethod[M];
      case "message_worker":
        return (await this.messageWorker(
          rawParams as MessageWorkerParams,
        )) as RpcResultByMethod[M];
      case "cancel_task":
        return (await this.cancelTask(
          rawParams as CancelTaskParams,
        )) as RpcResultByMethod[M];
      case "read_result":
        return (await this.readResult(
          rawParams as ReadResultParams,
        )) as RpcResultByMethod[M];
      case "usage_summary":
        return (await this.usageSummary(
          rawParams as UsageSummaryParams,
        )) as RpcResultByMethod[M];
      case "memory_search":
        return this.memoryStore.search(
          parseParams(RPC_METHOD_SCHEMAS.memory_search.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_read":
        return this.memoryStore.read(
          parseParams(RPC_METHOD_SCHEMAS.memory_read.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_get_brief":
        return this.memoryStore.getBrief(
          parseParams(RPC_METHOD_SCHEMAS.memory_get_brief.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_upsert_note":
        return this.memoryStore.upsertNote(
          parseParams(RPC_METHOD_SCHEMAS.memory_upsert_note.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_profile":
        return this.memoryStore.profile(
          parseParams(RPC_METHOD_SCHEMAS.memory_profile.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_query_sql":
        return this.sqlSandbox.query(
          parseParams(RPC_METHOD_SCHEMAS.memory_query_sql.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_backfill":
        return this.memoryStore.backfillFromLegacyTables(
          parseParams(RPC_METHOD_SCHEMAS.memory_backfill.params, rawParams, method),
        ) as RpcResultByMethod[M];
      case "memory_stats":
        parseParams(RPC_METHOD_SCHEMAS.memory_stats.params, rawParams, method);
        return this.memoryStore.stats() as RpcResultByMethod[M];
      default: {
        const exhaustive: never = method;
        throw new ZimoRpcError(
          "INVALID_PARAMS",
          `Unknown RPC method: ${String(exhaustive)}`,
        );
      }
    }
  }

  async hostInfo(rawParams: unknown): Promise<HostInfoResult> {
    parseParams(RPC_METHOD_SCHEMAS["host.info"].params, rawParams, "host.info");
    return {
      protocolVersion: PROTOCOL_VERSION,
      hostImpl: this.hostImpl,
      zimoHome: this.zimoHome,
      allowedWorkspaces: this.workspaceGuard.getAllowedWorkspaces(),
    };
  }

  async listWorkers(rawParams: unknown): Promise<ListWorkersResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.list_workers.params,
      rawParams,
      "list_workers",
    );

    const registered = WORKER_ORDER.map((name) => this.adapters.get(name)).filter(
      (adapter): adapter is WorkerAdapter => Boolean(adapter),
    );
    const workers = await Promise.all(
      registered.map((adapter) => this.probeWorker(adapter, params.refresh === true)),
    );

    return { workers };
  }

  async createTask(rawParams: unknown): Promise<CreateTaskResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.create_task.params,
      rawParams,
      "create_task",
    );

    const canonicalWorkspace = this.workspaceGuard.assertAllowed(
      params.workspace,
    );

    let parentTask: TaskRecord | null = null;
    if (params.parentTaskId) {
      const parent = this.db.getTask(params.parentTaskId);
      if (!parent) {
        throw new ZimoRpcError(
          "INVALID_PARAMS",
          `Parent task not found: ${params.parentTaskId}`,
        );
      }
      if (parent.parentTaskId !== null) {
        throw new ZimoRpcError(
          "INVALID_STATE_TRANSITION",
          "Delegation depth > 1 is not permitted (strict 1-layer Router -> Worker delegation)",
          { parentTaskId: parent.taskId, rootTaskId: parent.parentTaskId },
        );
      }
      parentTask = parent;
    }

    const originalPrompt =
      params.originalPrompt ?? parentTask?.originalPrompt ?? params.goal;

    const now = new Date().toISOString();
    const runId = params.runId ?? generateId("run");
    const taskId = generateId("task");
    let createdRun = false;

    this.db.transaction(() => {
      const existingRun = this.db.getRun(runId);
      if (!existingRun) {
        this.db.insertRun({
          runId,
          goal: params.goal,
          workspace: canonicalWorkspace,
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        });
        createdRun = true;
      }

      // Task starts in PENDING and transitions immediately to READY upon workspace verification.
      this.db.insertTask({
        taskId,
        runId,
        parentTaskId: params.parentTaskId ?? null,
        goal: params.goal,
        originalPrompt,
        constraints: params.constraints,
        acceptance: params.acceptance,
        workspace: canonicalWorkspace,
        planVersion: 0,
        status: "READY",
        version: 1,
        createdAt: now,
        updatedAt: now,
      });
    });

    this.recordMemoryEntrySafe({
      kind: "task.created", idempotencyKey: `l2:task.created:${taskId}`,
      sourceRef: taskId, runId, taskId, workspace: canonicalWorkspace,
      title: params.goal.slice(0, 256), content: params.goal, createdAt: now,
      metadata: { constraints: params.constraints, acceptance: params.acceptance },
    });

    if (createdRun) {
      this.traceWriter.emit({
        runId,
        eventType: "run.created",
        source: "host",
        timestamp: now,
        status: "ACTIVE",
        payload: {
          goal: params.goal,
          workspace: canonicalWorkspace,
        },
      });
    }

    this.traceWriter.emit({
      runId,
      taskId,
      eventType: "task.created",
      source: "host",
      timestamp: now,
      status: "READY",
      payload: {
        goal: params.goal,
        workspace: canonicalWorkspace,
        parentTaskId: params.parentTaskId ?? null,
      },
    });

    return {
      runId,
      taskId,
      status: "READY",
      workspace: canonicalWorkspace,
      version: 1,
      createdAt: now,
    };
  }

  async requestApproval(rawParams: unknown): Promise<RequestApprovalResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.request_approval.params,
      rawParams,
      "request_approval",
    );

    const task = this.db.getTask(params.taskId);
    if (!task) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        `Task not found: ${params.taskId}`,
      );
    }

    if (
      task.status === "DONE" ||
      task.status === "CANCELLED" ||
      task.status === "FAILED"
    ) {
      throw new ZimoRpcError(
        "INVALID_STATE_TRANSITION",
        `Cannot request approval for task in terminal status ${task.status}`,
      );
    }

    const activeExec = this.db.getActiveExecutionByTask(task.taskId);
    if (activeExec) {
      throw new ZimoRpcError(
        "TASK_ALREADY_RUNNING",
        `Cannot freeze plan while execution ${activeExec.dispatchId} is active`,
      );
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const nextPlanVersion = task.planVersion + 1;
    const planDir = path.join(
      this.zimoHome,
      "artifacts",
      task.runId,
      task.taskId,
    );
    fs.mkdirSync(planDir, { recursive: true });
    const planPath = path.join(planDir, `plan-v${nextPlanVersion}.md`);

    const contentBuf = Buffer.from(params.planContent, "utf8");
    try {
      // wx guarantees frozen plan files are immutable and never silently overwritten.
      fs.writeFileSync(planPath, contentBuf, { flag: "wx" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ZimoRpcError(
        "INTERNAL_ERROR",
        `Failed to write immutable plan file ${planPath}: ${msg}`,
      );
    }

    const sha256 = sha256Hex(contentBuf);
    const artifactId = generateId("art");
    const approvalId = generateId("apr");
    const expiresAt =
      params.expiresInMs !== undefined
        ? new Date(nowMs + params.expiresInMs).toISOString()
        : null;

    const artifact: ArtifactRef = {
      artifactId,
      runId: task.runId,
      taskId: task.taskId,
      kind: "plan",
      version: nextPlanVersion,
      locator: planPath,
      sha256,
      producer: "host",
      sizeBytes: contentBuf.byteLength,
      createdAt: now,
    };

    const approval: ApprovalRecord = {
      approvalId,
      taskId: task.taskId,
      planVersion: nextPlanVersion,
      artifactId,
      action: params.action,
      status: "PENDING",
      decidedBy: null,
      comment: null,
      expiresAt,
      createdAt: now,
      decidedAt: null,
    };

    const updatedTask = this.db.transaction(() => {
      this.db.insertArtifact(artifact);
      this.db.insertApproval(approval);
      return this.db.updateTaskPlanVersionAndStatus(
        task.taskId,
        nextPlanVersion,
        "WAITING_USER",
        now,
        task.version,
      );
    });

    this.recordMemoryEntrySafe({
      kind: "plan.frozen", idempotencyKey: `l2:plan.frozen:${approvalId}`,
      sourceRef: approvalId, runId: task.runId, taskId: task.taskId, workspace: task.workspace,
      title: params.summary ?? `Plan v${nextPlanVersion}`, content: params.planContent,
      artifactLocator: planPath, createdAt: now, metadata: { artifactId, sha256 },
    });

    this.traceWriter.emit({
      runId: task.runId,
      taskId: task.taskId,
      eventType: "artifact.registered",
      source: "host",
      timestamp: now,
      artifactRef: artifactId,
      payload: {
        kind: "plan",
        version: nextPlanVersion,
        locator: planPath,
        sha256,
        sizeBytes: contentBuf.byteLength,
      },
    });

    this.traceWriter.emit({
      runId: task.runId,
      taskId: task.taskId,
      eventType: "plan.versioned",
      source: "host",
      timestamp: now,
      status: updatedTask.status,
      artifactRef: artifactId,
      payload: {
        planVersion: nextPlanVersion,
        planPath,
        sha256,
        summary: params.summary ?? null,
      },
    });

    this.traceWriter.emit({
      runId: task.runId,
      taskId: task.taskId,
      eventType: "approval.requested",
      source: "host",
      timestamp: now,
      status: "PENDING",
      artifactRef: artifactId,
      payload: {
        approvalId,
        planVersion: nextPlanVersion,
        action: params.action,
        expiresAt,
        summary: params.summary ?? null,
      },
    });

    return {
      approvalId,
      taskId: task.taskId,
      planVersion: nextPlanVersion,
      artifactId,
      planPath,
      sha256,
      status: "PENDING",
      taskStatus: updatedTask.status,
      expiresAt,
    };
  }

  async decideApproval(rawParams: unknown): Promise<DecideApprovalResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.decide_approval.params,
      rawParams,
      "decide_approval",
    );

    const approval = this.db.getApproval(params.approvalId);
    if (!approval) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval not found: ${params.approvalId}`,
      );
    }

    if (params.taskId !== undefined && params.taskId !== approval.taskId) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${params.approvalId} belongs to task ${approval.taskId}, not ${params.taskId}`,
      );
    }

    if (
      params.planVersion !== undefined &&
      params.planVersion !== approval.planVersion
    ) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${params.approvalId} is for plan v${approval.planVersion}, not v${params.planVersion}`,
      );
    }

    if (approval.status !== "PENDING") {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${params.approvalId} is already ${approval.status} and cannot be decided again`,
      );
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();

    if (
      approval.expiresAt !== null &&
      Date.parse(approval.expiresAt) <= nowMs
    ) {
      this.db.updateApprovalStatus(approval.approvalId, "EXPIRED", {
        decidedAt: now,
      });
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${params.approvalId} expired at ${approval.expiresAt}`,
      );
    }

    const task = this.db.getTask(approval.taskId);
    if (!task) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        `Task not found for approval: ${approval.taskId}`,
      );
    }

    if (task.planVersion !== approval.planVersion) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${params.approvalId} targets stale plan v${approval.planVersion}; current task plan is v${task.planVersion}`,
      );
    }

    const nextTaskStatus: TaskStatus =
      params.decision === "APPROVED"
        ? "READY"
        : (params.nextTaskStatus ?? "BLOCKED");

    const { updatedApproval, updatedTask } = this.db.transaction(() => {
      const apr = this.db.updateApprovalStatus(
        approval.approvalId,
        params.decision,
        {
          decidedBy: params.decidedBy,
          comment: params.comment ?? null,
          decidedAt: now,
        },
      );
      const tsk = this.db.updateTaskStatus(
        task.taskId,
        nextTaskStatus,
        now,
        task.version,
      );
      return { updatedApproval: apr, updatedTask: tsk };
    });

    this.recordMemoryEntrySafe({
      kind: "approval.decided", idempotencyKey: `l2:approval.decided:${approval.approvalId}`,
      sourceRef: approval.approvalId, runId: task.runId, taskId: task.taskId, workspace: task.workspace,
      title: params.decision, content: params.comment ?? params.decision,
      createdAt: now, metadata: { decidedBy: params.decidedBy },
    });

    this.traceWriter.emit({
      runId: task.runId,
      taskId: task.taskId,
      eventType: "approval.decided",
      source: "cli",
      timestamp: now,
      status: updatedApproval.status,
      artifactRef: approval.artifactId,
      payload: {
        approvalId: updatedApproval.approvalId,
        planVersion: updatedApproval.planVersion,
        decision: params.decision,
        decidedBy: params.decidedBy,
        comment: params.comment ?? null,
        taskStatus: updatedTask.status,
      },
    });

    return {
      approvalId: updatedApproval.approvalId,
      taskId: updatedApproval.taskId,
      planVersion: updatedApproval.planVersion,
      status: updatedApproval.status,
      taskStatus: updatedTask.status,
      decidedBy: updatedApproval.decidedBy ?? params.decidedBy,
      decidedAt: updatedApproval.decidedAt ?? now,
      comment: updatedApproval.comment,
    };
  }

  private workerSettings(adapter: WorkerAdapter, mode: ExecutionMode) {
    const config = this.readWorkerConfig?.(adapter.name);
    if (config?.enabled === false || (mode === "workspace-write" && config?.maxMode === "read-only")) {
      throw new ZimoRpcError("UNSUPPORTED_CAPABILITY", `${adapter.name} does not allow ${mode} under its worker settings`);
    }
    return {
      defaultModel: this.readWorkerConfig ? config?.defaultModel : adapter.defaultModel,
      effort: config?.effort,
    };
  }

  async dispatchTask(rawParams: unknown): Promise<DispatchTaskResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.dispatch_task.params,
      rawParams,
      "dispatch_task",
    );

    // Gate 1: Idempotency deduplication
    const existingByKey = this.db.getExecutionByIdempotencyKey(
      params.idempotencyKey,
    );
    if (existingByKey) {
      if (
        existingByKey.taskId !== params.taskId ||
        existingByKey.worker !== params.worker ||
        existingByKey.role !== params.role ||
        existingByKey.mode !== params.mode
      ) {
        throw new ZimoRpcError(
          "DUPLICATE_DISPATCH",
          `idempotencyKey ${params.idempotencyKey} was already used for a different dispatch (${existingByKey.dispatchId})`,
          { existingDispatchId: existingByKey.dispatchId },
        );
      }
      return {
        dispatchId: existingByKey.dispatchId,
        taskId: existingByKey.taskId,
        sessionId: existingByKey.sessionId ?? "",
        sessionReused: existingByKey.sessionReused,
        sessionReuseReason: existingByKey.sessionReuseReason,
        attempt: existingByKey.attempt,
        worker: existingByKey.worker,
        status: existingByKey.status,
        idempotentHit: true,
        startedAt: existingByKey.startedAt,
      };
    }

    const task = this.db.getTask(params.taskId);
    if (!task) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        `Task not found: ${params.taskId}`,
      );
    }

    if (task.status === "DONE" || task.status === "CANCELLED") {
      throw new ZimoRpcError(
        "INVALID_STATE_TRANSITION",
        `Cannot dispatch task in terminal status ${task.status}`,
      );
    }

    // Gate 2: Single active execution per task
    const activeExec = this.db.getActiveExecutionByTask(task.taskId);
    if (activeExec) {
      throw new ZimoRpcError(
        "TASK_ALREADY_RUNNING",
        `Task ${task.taskId} already has an active execution: ${activeExec.dispatchId} (${activeExec.status})`,
        { activeDispatchId: activeExec.dispatchId },
      );
    }

    // Gate 3: Workspace containment check
    const canonicalWorkspace = this.workspaceGuard.assertAllowed(
      params.workspace,
    );

    this.assertWorkspaceAvailable(params.mode, canonicalWorkspace);

    // Gate 4: Approval gate for workspace-write when planVersion > 0 or requireApproval === true
    const validatedApproval = this.enforceApprovalGate({
      task,
      mode: params.mode,
      requireApproval: params.requireApproval === true,
      approvalId: params.approvalId,
      planVersion: params.planVersion,
    });

    const adapter = await this.requireAvailableAdapter(params.worker);

    const promptText = params.handoff
      ? formatHandoffPrompt(params.handoff, params.prompt, task.originalPrompt)
      : (params.prompt ?? "");

    const probe = await this.probeWorker(adapter, false);
    const settings = this.workerSettings(adapter, params.mode);
    const requestedPolicy = params.sessionPolicy ?? "auto";
    const policy = process.env.ZIMO_SESSION_AFFINITY === "off" && requestedPolicy === "auto"
      ? "force_new" : requestedPolicy;
    const { session, reason } = selectReusableSession(this.db.listSessionsByTask(task.taskId), {
      ...params, workspace: canonicalWorkspace, sessionPolicy: policy, transport: probe.transport,
      supportsResume: probe.supportsResume && !!adapter.resume && probe.transport !== "native-cli",
      model: settings.defaultModel ?? null,
    });
    if (!session && policy === "require_resume")
      throw new ZimoRpcError("UNSUPPORTED_CAPABILITY", reason);
    const sessionId = session?.sessionId ?? generateId("sess");
    const fallback = () => {
      const artifacts = this.db.listArtifactsByTask(task.taskId);
      const plan = artifacts.find(a => a.kind === "plan" && a.version === task.planVersion);
      let summary = params.handoff?.planSummary ?? "";
      if (plan) {
        const content = fs.readFileSync(plan.locator);
        if (sha256Hex(content) !== plan.sha256)
          throw new ZimoRpcError("APPROVAL_MISMATCH", "Frozen plan content changed");
        summary = content.toString("utf8");
      }
      return buildFallbackHandoffPrompt(task.originalPrompt ?? task.goal, task.planVersion,
        summary, [...(params.handoff?.artifactRefs ?? []), ...artifacts.reverse().map(a => a.artifactId)],
        params.deltaPrompt ?? promptText);
    };
    const launched = await this.launchExecution({
      settings,
      task,
      adapter,
      sessionId,
      createSession: !session,
      sessionReuseReason: reason,
      nativeSessionId: session?.nativeSessionId ?? undefined,
      fallback: session && policy === "auto" ? fallback : undefined,
      role: params.role,
      mode: params.mode,
      workspace: canonicalWorkspace,
      prompt: session ? params.deltaPrompt ?? promptText :
        promptText || fallback(),
      idempotencyKey: params.idempotencyKey,
      planVersion:
        params.planVersion ??
        (task.planVersion > 0 ? task.planVersion : null),
      approvalId: validatedApproval?.approvalId ?? null,
      timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs,
    });

    return {
      dispatchId: launched.dispatchId,
      taskId: task.taskId,
      sessionId: launched.sessionId,
      sessionReused: launched.sessionReused,
      sessionReuseReason: launched.sessionReuseReason,
      attempt: launched.attempt,
      worker: adapter.name,
      status: launched.status,
      idempotentHit: false,
      startedAt: launched.startedAt,
    };
  }

  async queryTask(rawParams: unknown): Promise<QueryTaskResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.query_task.params,
      rawParams,
      "query_task",
    );

    if (params.taskId) {
      const task = this.db.getTask(params.taskId);
      if (!task) {
        return {
          task: null,
          executions: [],
          approvals: [],
          latestApproval: null,
          artifacts: [],
        };
      }
      const executions = this.db
        .listExecutionsByTask(task.taskId)
        .map(toExecutionSummary);
      const approvals = this.db.listApprovalsByTask(task.taskId);
      const latestApproval = this.db.getLatestApprovalByTask(task.taskId);
      const artifacts = this.db.listArtifactsByTask(task.taskId);
      return {
        task,
        executions,
        sessions: this.db.listSessionsByTask(task.taskId).map(s => ({
          sessionId: s.sessionId, worker: s.worker, role: s.role, mode: s.mode, model: s.model,
          status: s.status, reuseCount: s.reuseCount, lastUsedAt: s.lastUsedAt,
          resumable: s.status === "ACTIVE" && !!s.nativeSessionId && !!s.workspace &&
            !!this.probeCache.get(s.worker)?.supportsResume,
        })),
        approvals,
        latestApproval,
        artifacts,
      };
    }

    const tasks = this.db.listTasks({
      ...(params.runId !== undefined ? { runId: params.runId } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    });

    return {
      task: null,
      tasks,
      executions: [],
      approvals: [],
      latestApproval: null,
      artifacts: [],
    };
  }

  async messageWorker(rawParams: unknown): Promise<MessageWorkerResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.message_worker.params,
      rawParams,
      "message_worker",
    );

    // Idempotency deduplication
    const existingByKey = this.db.getExecutionByIdempotencyKey(
      params.idempotencyKey,
    );
    if (existingByKey) {
      if (
        existingByKey.taskId !== params.taskId ||
        existingByKey.sessionId !== params.sessionId
      ) {
        throw new ZimoRpcError(
          "DUPLICATE_DISPATCH",
          `idempotencyKey ${params.idempotencyKey} was already used for another execution`,
        );
      }
      const existingSession = existingByKey.sessionId
        ? this.db.getSession(existingByKey.sessionId)
        : null;
      if (!existingSession?.nativeSessionId) {
        throw new ZimoRpcError(
          "UNSUPPORTED_CAPABILITY",
          `Session ${params.sessionId} does not have a nativeSessionId`,
        );
      }
      return {
        dispatchId: existingByKey.dispatchId,
        taskId: existingByKey.taskId,
        sessionId: existingSession.sessionId,
        nativeSessionId: existingSession.nativeSessionId,
        attempt: existingByKey.attempt,
        worker: existingByKey.worker,
        status: existingByKey.status,
        idempotentHit: true,
        startedAt: existingByKey.startedAt,
      };
    }

    const task = this.db.getTask(params.taskId);
    if (!task) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        `Task not found: ${params.taskId}`,
      );
    }

    const session = this.db.getSession(params.sessionId);
    if (!session || session.taskId !== task.taskId) {
      throw new ZimoRpcError(
        "UNSUPPORTED_CAPABILITY",
        `Session ${params.sessionId} does not exist for task ${task.taskId}`,
      );
    }

    if (!session.nativeSessionId) {
      throw new ZimoRpcError(
        "UNSUPPORTED_CAPABILITY",
        `Session ${params.sessionId} has no nativeSessionId and cannot be resumed`,
      );
    }

    const adapter = await this.requireAvailableAdapter(session.worker);
    const probe = await this.probeWorker(adapter, false);
    if (typeof adapter.resume !== "function" || !probe.supportsResume) {
      throw new ZimoRpcError(
        "UNSUPPORTED_CAPABILITY",
        `Worker ${adapter.name} does not support session resume`,
      );
    }

    const activeExec = this.db.getActiveExecutionByTask(task.taskId);
    if (activeExec) {
      throw new ZimoRpcError(
        "TASK_ALREADY_RUNNING",
        `Task ${task.taskId} already has an active execution: ${activeExec.dispatchId}`,
      );
    }

    const canonicalWorkspace = this.workspaceGuard.assertAllowed(
      session.workspace ?? task.workspace,
    );

    const priorExecs = this.db.listExecutionsByTask(task.taskId);
    const priorForSession = [...priorExecs]
      .reverse()
      .find((e) => e.sessionId === session.sessionId);

    const mode: ExecutionMode =
      params.mode ?? priorForSession?.mode ?? "read-only";
    this.assertWorkspaceAvailable(mode, canonicalWorkspace);
    const settings = this.workerSettings(adapter, mode);
    if (session.status !== "ACTIVE" || session.mode !== mode || session.role !== priorForSession?.role ||
        session.workspace !== canonicalWorkspace || session.transport !== probe.transport ||
        (settings.defaultModel && settings.defaultModel !== session.model))
      throw new ZimoRpcError("UNSUPPORTED_CAPABILITY", "Incompatible session scope");
    const role: WorkerRole =
      priorForSession?.role ?? adapter.defaultRoles[0] ?? "developer";

    const validatedApproval = this.enforceApprovalGate({
      task,
      mode,
      requireApproval: false,
      approvalId: params.approvalId,
      planVersion: params.planVersion,
    });

    const launched = await this.launchExecution({
      settings,
      task,
      adapter,
      sessionId: session.sessionId,
      createSession: false,
      nativeSessionId: session.nativeSessionId,
      role,
      mode,
      workspace: canonicalWorkspace,
      prompt: params.prompt,
      idempotencyKey: params.idempotencyKey,
      planVersion:
        params.planVersion ??
        (task.planVersion > 0 ? task.planVersion : null),
      approvalId: validatedApproval?.approvalId ?? null,
      timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs,
    });

    return {
      dispatchId: launched.dispatchId,
      taskId: task.taskId,
      sessionId: session.sessionId,
      nativeSessionId: session.nativeSessionId,
      attempt: launched.attempt,
      worker: adapter.name,
      status: launched.status,
      idempotentHit: false,
      startedAt: launched.startedAt,
    };
  }

  async cancelTask(rawParams: unknown): Promise<CancelTaskResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.cancel_task.params,
      rawParams,
      "cancel_task",
    );

    const task = this.db.getTask(params.taskId);
    if (!task) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        `Task not found: ${params.taskId}`,
      );
    }

    let active: ActiveExecution | undefined;
    if (params.dispatchId) {
      const candidate = this.activeExecutions.get(params.dispatchId);
      if (candidate && candidate.taskId === task.taskId) {
        active = candidate;
      }
    } else {
      for (const candidate of this.activeExecutions.values()) {
        if (candidate.taskId === task.taskId) {
          active = candidate;
          break;
        }
      }
    }

    if (!active) {
      const now = new Date().toISOString();
      let taskStatus = task.status;
      if (
        task.status !== "DONE" &&
        task.status !== "FAILED" &&
        task.status !== "CANCELLED"
      ) {
        const updated = this.db.updateTaskStatus(
          task.taskId,
          "CANCELLED",
          now,
          task.version,
        );
        taskStatus = updated.status;
      }
      return {
        taskId: task.taskId,
        dispatchId: params.dispatchId ?? null,
        status: taskStatus,
        taskStatus,
        cancelled: false,
        forcedKill: false,
      };
    }

    active.cancelRequested = true;
    if (active.timeoutTimer) {
      clearTimeout(active.timeoutTimer);
      active.timeoutTimer = null;
    }

    const gracePeriodMs =
      params.gracePeriodMs ?? this.defaultCancelGracePeriodMs;

    let forcedKill = false;
    try {
      await active.adapter.cancel(active.handle, gracePeriodMs);
    } catch {
      forcedKill = true;
    }

    // Wait for handle.done + finalization, bounded so cancel_task always converges.
    const waitLimitMs = Math.max(gracePeriodMs + 500, 1_000);
    await Promise.race([
      active.finalizePromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitLimitMs);
        timer.unref?.();
      }),
    ]);

    if (!active.settled) {
      forcedKill = true;
      this.finalizeExecution(active, {
        dispatchId: active.dispatchId,
        worker: active.worker,
        transport: active.adapter.transport,
        status: "CANCELLED",
        nativeSessionId: null,
        stdout: "",
        stderr: params.reason ?? "cancelled",
        outputText: "",
        outcome: "cancelled",
        usage: createUnavailableUsage("execution_cancelled"),
        exitCode: null,
        timedOut: false,
        cancelled: true,
        durationMs: Math.max(0, Date.now() - active.startedAtMs),
        errorMessage: params.reason ?? "cancelled",
      });
    }

    const updatedTask = this.db.getTask(task.taskId);
    const updatedExec = this.db.getExecution(active.dispatchId);

    return {
      taskId: task.taskId,
      dispatchId: active.dispatchId,
      status: updatedExec?.status ?? "CANCELLED",
      taskStatus: updatedTask?.status ?? "CANCELLED",
      cancelled: true,
      forcedKill,
    };
  }

  async readResult(rawParams: unknown): Promise<ReadResultResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.read_result.params,
      rawParams,
      "read_result",
    );

    const execution: ExecutionRecord | null = params.dispatchId
      ? this.db.getExecution(params.dispatchId)
      : params.taskId
        ? this.db.getLatestExecutionByTask(params.taskId)
        : null;

    if (!execution) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        params.dispatchId
          ? `Execution not found: ${params.dispatchId}`
          : `No executions found for task: ${params.taskId}`,
      );
    }

    if (params.taskId && execution.taskId !== params.taskId) {
      throw new ZimoRpcError(
        "INVALID_PARAMS",
        `Execution ${execution.dispatchId} does not belong to task ${params.taskId}`,
      );
    }

    const session = execution.sessionId
      ? this.db.getSession(execution.sessionId)
      : null;

    const allTaskArtifacts = this.db.listArtifactsByTask(execution.taskId);
    const dispatchSegment = `${path.sep}${execution.dispatchId}${path.sep}`;
    const dispatchArtifacts = allTaskArtifacts.filter(
      (a) =>
        a.locator.includes(dispatchSegment) ||
        a.locator.includes(`/${execution.dispatchId}/`) ||
        a.producer.endsWith(`:${execution.dispatchId}`),
    );

    const findKind = (kind: ArtifactKind): ArtifactRef | null => {
      for (let i = dispatchArtifacts.length - 1; i >= 0; i -= 1) {
        const item = dispatchArtifacts[i];
        if (item && item.kind === kind) {
          return item;
        }
      }
      return null;
    };

    const outputRef =
      (execution.outputArtifactId
        ? this.db.getArtifact(execution.outputArtifactId)
        : null) ?? findKind("output");
    const stdoutRef = findKind("stdout");
    const stderrRef = findKind("stderr");
    const diffRef = findKind("diff");
    const testResultRef = findKind("test_result");

    let outputText: string | null = null;
    if (outputRef && fs.existsSync(outputRef.locator)) {
      try {
        outputText = fs.readFileSync(outputRef.locator, "utf8");
      } catch {
        outputText = null;
      }
    }

    const summary =
      outputText !== null && outputText.trim().length > 0
        ? outputText.trim().slice(0, 500)
        : execution.errorMessage ?? execution.outcome;

    const usage: Usage =
      execution.usage ??
      createUnavailableUsage(
        execution.status === "STARTING" || execution.status === "RUNNING"
          ? "execution_in_progress"
          : "usage_not_reported_by_worker",
      );

    return {
      dispatchId: execution.dispatchId,
      taskId: execution.taskId,
      sessionId: execution.sessionId,
      worker: execution.worker,
      role: execution.role,
      status: execution.status,
      outcome: execution.outcome,
      summary,
      outputText,
      nativeSessionId: session?.nativeSessionId ?? null,
      exitCode: execution.exitCode,
      stdoutRef,
      stderrRef,
      outputRef,
      diffRef,
      testResultRef,
      usage,
      errorMessage: execution.errorMessage,
      startedAt: execution.startedAt,
      endedAt: execution.endedAt,
    };
  }

  /**
   * Wait for all currently active executions to settle (useful in tests / shutdown).
   */
  async waitForAllActive(): Promise<void> {
    const active = [...this.activeExecutions.values()];
    await Promise.all([
      ...active.map((item) => item.finalizePromise),
      ...this.finalizingExecutions,
    ]);
  }

  async close(): Promise<void> {
    if (this.closing || this.closed) {
      return;
    }
    this.closing = true;

    const active = [...this.activeExecutions.values()];
    for (const item of active) {
      item.cancelRequested = true;
      if (item.timeoutTimer) {
        clearTimeout(item.timeoutTimer);
        item.timeoutTimer = null;
      }
      try {
        await item.adapter.cancel(item.handle, 500);
      } catch {
        // Ignore shutdown cancel errors.
      }
    }

    const closeWaitMs = Math.max(this.defaultCancelGracePeriodMs + 1_000, 3_000);
    await Promise.race([
      Promise.all([
        ...active.map((item) => item.finalizePromise),
        ...this.finalizingExecutions,
      ]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, closeWaitMs);
        timer.unref?.();
      }),
    ]);

    this.closed = true;
    this.db.close();
  }

  async usageSummary(rawParams: unknown): Promise<UsageSummaryResult> {
    const params = parseParams(
      RPC_METHOD_SCHEMAS.usage_summary.params,
      rawParams,
      "usage_summary",
    );

    const sinceIso =
      params.sinceDays !== undefined
        ? new Date(Date.now() - params.sinceDays * 86_400_000).toISOString()
        : undefined;

    const rows = this.db.listExecutionsForUsage({
      ...(params.worker ? { worker: params.worker } : {}),
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      ...(sinceIso ? { sinceIso } : {}),
      limit: params.limit ?? 200,
    });

    let backfilledCount = 0;
    if (params.backfill === true && this.tokenOptimizer?.isEnabled()) {
      const candidates = rows.filter(
        (row) =>
          row.transport === "acp" &&
          Boolean(row.nativeSessionId) &&
          // A current cumulative snapshot cannot reconstruct individual historical turns.
          !this.db.listSessionsByTask(row.taskId).some(s =>
            s.nativeSessionId === row.nativeSessionId && s.reuseCount > 0) &&
          row.status !== "STARTING" &&
          row.status !== "RUNNING" &&
          (!row.usage ||
            row.usage.enrichedBy !== "token_optimizer" ||
            row.usage.cacheReadTokens == null ||
            row.usage.costUsd == null),
      );
      if (candidates.length > 0) {
        const enrichedMap = await this.tokenOptimizer.inspectSessions(
          candidates.map((row) => ({
            dispatchId: row.dispatchId,
            worker: row.worker,
            nativeSessionId: row.nativeSessionId!,
            model: row.model,
          })),
        );
        if (!this.closed) {
          for (const row of candidates) {
            const metrics = enrichedMap.get(row.dispatchId);
            if (!metrics || !metrics.ok) {
              continue;
            }
            const cumulative = mergeEnrichedUsage(null, metrics, row.model);
            const base = row.usage ?? createUnavailableUsage("no_base_usage");
            const merged = workerUsage(row.worker, executionDelta(cumulative, null, base, false));
            const execution = this.db.getExecution(row.dispatchId);
            if (!execution?.sessionId || this.db.getActiveExecutionByTask(row.taskId)) continue;
            const session = this.db.getSession(execution.sessionId);
            if (!session || session.reuseCount || session.nativeSessionId !== row.nativeSessionId) continue;
            this.db.updateSession(session.sessionId, {
              lastUsageSnapshotJson: JSON.stringify({ ...cumulative, usageScope: "session_cumulative" }),
            }, session.updatedAt);
            merged.usageScope = "execution_delta";
            this.db.updateExecutionUsage(row.dispatchId, merged);
            row.usage = merged;
            if (!row.model && merged.model) {
              row.model = merged.model;
            }
            backfilledCount += 1;
          }
        }
      }
    }

    const aggregate = (items: readonly ExecutionTelemetryRow[]): UsageAggregateMetrics => {
      let succeeded = 0;
      let failed = 0;
      let cancelled = 0;
      let withTokens = 0;
      let withCache = 0;
      let withCost = 0;
      let withMeasuredCost = 0;
      let withEstimatedCost = 0;
      let withQuality = 0;
      let normalizedTotalInputTokens: number | null = null;
      let uncachedInputTokens: number | null = null;
      let inputSum = 0;
      let outputSum = 0;
      let cacheReadSum = 0;
      let cacheCreateSum = 0;
      let reasoningSum = 0;
      let hasCacheRead = false;
      let hasCacheCreate = false;
      let hasReasoning = false;
      let cacheHitNum = 0;
      let cacheHitDen = 0;
      let costSum = 0;
      let measuredCostSum = 0;
      let estimatedCostSum = 0;
      let qualitySum = 0;
      let activeMs = 0;

      for (const row of items) {
        if (row.status === "SUCCEEDED") succeeded += 1;
        else if (row.status === "FAILED") failed += 1;
        else if (row.status === "CANCELLED") cancelled += 1;
        if (typeof row.durationMs === "number" && row.durationMs > 0) {
          activeMs += Math.trunc(row.durationMs);
        }
        const u = row.usage;
        if (!u) continue;
        const metrics = normalizeUsageMetrics(workerUsage(row.worker, u));
        if (metrics.normalizedTotalInputTokens != null)
          normalizedTotalInputTokens = (normalizedTotalInputTokens ?? 0) + metrics.normalizedTotalInputTokens;
        if (metrics.uncachedInputTokens != null)
          uncachedInputTokens = (uncachedInputTokens ?? 0) + metrics.uncachedInputTokens;
        if (u.inputTokens !== null || u.outputTokens !== null) {
          withTokens += 1;
          inputSum += u.inputTokens ?? 0;
          outputSum += u.outputTokens ?? 0;
        }
        if (
          u.cacheReadTokens != null ||
          u.cacheCreationTokens != null ||
          u.cacheTokens !== null
        ) {
          withCache += 1;
        }
        if (u.cacheReadTokens != null) {
          hasCacheRead = true;
          cacheReadSum += u.cacheReadTokens;
          if (metrics.cacheHitRate != null) {
            cacheHitNum += u.cacheReadTokens;
            cacheHitDen += metrics.normalizedTotalInputTokens!;
          }
        }
        if (u.cacheCreationTokens != null) {
          hasCacheCreate = true;
          cacheCreateSum += u.cacheCreationTokens;
        }
        if (u.reasoningTokens != null) {
          hasReasoning = true;
          reasoningSum += u.reasoningTokens;
        }
        if (u.costUsd !== null) {
          withCost += 1;
          costSum += u.costUsd;
          if (metrics.estimatedCostUsd !== null) {
            withEstimatedCost += 1;
            estimatedCostSum += metrics.estimatedCostUsd;
          }
          if (metrics.measuredCostUsd !== null) {
            withMeasuredCost += 1;
            measuredCostSum += metrics.measuredCostUsd;
          }
        }
        if (typeof u.qualityScore === "number" && Number.isFinite(u.qualityScore)) {
          withQuality += 1;
          qualitySum += u.qualityScore;
        }
      }

      return {
        executions: items.length,
        succeeded,
        failed,
        cancelled,
        withTokens,
        withCache,
        withCost,
        withMeasuredCost,
        withEstimatedCost,
        withQuality,
        normalizedTotalInputTokens, uncachedInputTokens,
        inputTokens: items.some(r => r.usage?.inputTokens != null) ? inputSum : null,
        outputTokens: items.some(r => r.usage?.outputTokens != null) ? outputSum : null,
        cacheReadTokens: hasCacheRead ? cacheReadSum : null,
        cacheCreationTokens: hasCacheCreate ? cacheCreateSum : null,
        reasoningTokens: hasReasoning ? reasoningSum : null,
        cacheHitRate:
          cacheHitDen > 0 ? Math.min(1, cacheHitNum / cacheHitDen) : null,
        costUsd: withCost > 0 ? Number(costSum.toFixed(8)) : null,
        measuredCostUsd:
          withMeasuredCost > 0 ? Number(measuredCostSum.toFixed(8)) : null,
        estimatedCostUsd:
          withEstimatedCost > 0 ? Number(estimatedCostSum.toFixed(8)) : null,
        avgQualityScore:
          withQuality > 0
            ? Number((qualitySum / withQuality).toFixed(2))
            : null,
        activeMs,
      };
    };

    const byWorker: WorkerUsageBreakdown[] = WORKER_ORDER.map((worker) => {
      const workerRows = rows.filter((r) => r.worker === worker);
      const models = Array.from(
        new Set(
          workerRows
            .map((r) => r.model ?? r.usage?.model ?? null)
            .filter((m): m is string => Boolean(m && m.trim().length > 0)),
        ),
      );
      const latestGrade: QualityGrade | null =
        workerRows.find((r) => r.usage?.qualityGrade != null)?.usage
          ?.qualityGrade ?? null;
      const meta = WORKER_TOKEN_OPTIMIZER_META[worker];
      return {
        ...aggregate(workerRows),
        worker,
        runtime: meta.runtime,
        dashboardPort: meta.dashboardPort,
        models,
        latestGrade,
      };
    });

    const recentExecutions: EnrichedExecutionUsageItem[] = rows
      .slice(0, Math.min(50, rows.length))
      .map((r) => ({
        dispatchId: r.dispatchId,
        taskId: r.taskId,
        runId: r.runId,
        worker: r.worker,
        transport: r.transport,
        role: r.role,
        status: r.status,
        nativeSessionId: r.nativeSessionId,
        model: r.model,
        durationMs: r.durationMs,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        usage: r.usage,
      }));

    return {
      generatedAt: new Date().toISOString(),
      engine: this.tokenOptimizer
        ? this.tokenOptimizer.getEngineStatus()
        : {
            available: false,
            enabled: false,
            repoDir: null,
            pythonPath: null,
            reason: "disabled",
          },
      totals: aggregate(rows),
      byWorker,
      recentExecutions,
      backfilledCount,
    };
  }

  // ---- Internal Helpers ----

  private async probeWorker(
    adapter: WorkerAdapter,
    refresh: boolean,
  ): Promise<WorkerProbeResult> {
    if (!refresh) {
      const cached = this.probeCache.get(adapter.name);
      if (cached) {
        return cached;
      }
      const existing = this.probeInFlight.get(adapter.name);
      if (existing) {
        return existing;
      }
    }

    const probePromise = (async (): Promise<WorkerProbeResult> => {
      let result: WorkerProbeResult;
      try {
        result = await adapter.probe();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result = {
          name: adapter.name,
          available: false,
          version: null,
          authStatus: "unknown",
          roles: [...adapter.defaultRoles],
          supportsResume: false,
          binaryPath: null,
          transport: adapter.transport,
          reason: msg,
        };
      }
      this.probeCache.set(adapter.name, result);
      return result;
    })().finally(() => {
      if (this.probeInFlight.get(adapter.name) === probePromise) {
        this.probeInFlight.delete(adapter.name);
      }
    });

    if (!refresh) {
      this.probeInFlight.set(adapter.name, probePromise);
    }
    return probePromise;
  }

  private async requireAvailableAdapter(
    worker: WorkerName,
  ): Promise<WorkerAdapter> {
    const adapter = this.adapters.get(worker);
    if (!adapter) {
      throw new ZimoRpcError(
        "WORKER_UNAVAILABLE",
        `Worker adapter is not registered: ${worker}`,
      );
    }
    const probe = await this.probeWorker(adapter, false);
    if (!probe.available) {
      throw new ZimoRpcError(
        "WORKER_UNAVAILABLE",
        `Worker ${worker} is unavailable${probe.reason ? `: ${probe.reason}` : ""}`,
        { probe },
      );
    }
    return adapter;
  }

  private enforceApprovalGate(input: {
    task: TaskRecord;
    mode: ExecutionMode;
    requireApproval: boolean;
    approvalId?: string;
    planVersion?: number;
  }): ApprovalRecord | null {
    const needsApproval =
      input.mode === "workspace-write" &&
      (input.task.planVersion > 0 || input.requireApproval);

    if (!needsApproval) {
      if (
        input.planVersion !== undefined &&
        input.task.planVersion > 0 &&
        input.planVersion !== input.task.planVersion
      ) {
        throw new ZimoRpcError(
          "APPROVAL_MISMATCH",
          `Requested planVersion v${input.planVersion} does not match task planVersion v${input.task.planVersion}`,
        );
      }
      return null;
    }

    if (!input.approvalId) {
      throw new ZimoRpcError(
        "APPROVAL_REQUIRED",
        `workspace-write dispatch for task ${input.task.taskId} requires an APPROVED approvalId`,
      );
    }

    const approval = this.db.getApproval(input.approvalId);
    if (!approval) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval not found: ${input.approvalId}`,
      );
    }

    if (approval.taskId !== input.task.taskId) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${approval.approvalId} belongs to task ${approval.taskId}, not ${input.task.taskId}`,
      );
    }

    if (approval.planVersion !== input.task.planVersion) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${approval.approvalId} is for plan v${approval.planVersion}, but task is at plan v${input.task.planVersion}`,
      );
    }

    if (
      input.planVersion !== undefined &&
      input.planVersion !== approval.planVersion
    ) {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Requested planVersion v${input.planVersion} does not match approval planVersion v${approval.planVersion}`,
      );
    }

    const nowMs = Date.now();
    if (
      approval.expiresAt !== null &&
      Date.parse(approval.expiresAt) <= nowMs
    ) {
      if (approval.status === "PENDING" || approval.status === "APPROVED") {
        this.db.updateApprovalStatus(approval.approvalId, "EXPIRED", {
          decidedAt: new Date(nowMs).toISOString(),
        });
      }
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${approval.approvalId} expired at ${approval.expiresAt}`,
      );
    }

    if (approval.status === "PENDING") {
      throw new ZimoRpcError(
        "APPROVAL_REQUIRED",
        `Approval ${approval.approvalId} is still PENDING`,
      );
    }

    if (approval.status !== "APPROVED") {
      throw new ZimoRpcError(
        "APPROVAL_MISMATCH",
        `Approval ${approval.approvalId} cannot be used (status: ${approval.status})`,
      );
    }

    return approval;
  }

  private assertWorkspaceAvailable(mode: ExecutionMode, workspace: string): void {
    if (mode !== "workspace-write") return;
    const conflict = this.db.listActiveWorkspaceWrites().find((active) =>
      this.workspaceGuard.overlaps(active.workspace, workspace),
    );
    if (conflict) {
      const { taskId, dispatchId, worker, workspace: locked } = conflict;
      throw new ZimoRpcError(
        "WORKSPACE_WRITE_CONFLICT",
        `Active workspace-write taskId=${taskId} dispatchId=${dispatchId} worker=${worker} workspace=${locked}. Wait, use /cancel ${taskId}, or switch to read-only.`,
        conflict,
      );
    }
  }

  private async launchExecution(input: {
    settings: NonNullable<WorkerDispatchRequest["settings"]>;
    task: TaskRecord;
    adapter: WorkerAdapter;
    sessionId: string;
    createSession: boolean;
    sessionReuseReason?: string;
    fallback?: () => string;
    nativeSessionId?: string;
    role: WorkerRole;
    mode: ExecutionMode;
    workspace: string;
    prompt: string;
    idempotencyKey: string;
    planVersion: number | null;
    approvalId: string | null;
    timeoutMs: number;
  }): Promise<{
    sessionId: string;
    sessionReused: boolean;
    sessionReuseReason: string;
    dispatchId: string;
    attempt: number;
    status: "STARTING" | "RUNNING";
    startedAt: string;
  }> {
    const dispatchId = generateId("disp");
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const attempt = this.db.getNextAttemptNumber(input.task.taskId);

    const artifactDir = path.join(
      this.zimoHome,
      "artifacts",
      input.task.runId,
      input.task.taskId,
      dispatchId,
    );
    fs.mkdirSync(artifactDir, { recursive: true });

    let reason = input.sessionReuseReason ?? "explicit_message";
    const insertSession = () => this.db.insertSession({
      sessionId: input.sessionId, taskId: input.task.taskId, worker: input.adapter.name,
      nativeSessionId: null, status: "ACTIVE", createdAt: startedAt, updatedAt: startedAt,
      role: input.role, mode: input.mode, workspace: input.workspace,
      transport: input.adapter.transport, model: input.settings.defaultModel ?? null, lastUsedAt: startedAt,
    });
    const link = () => this.db.linkSession(dispatchId, input.sessionId, !input.createSession, reason);
    this.db.transaction(() => {
      if (this.db.getActiveExecutionByTask(input.task.taskId))
        throw new ZimoRpcError("TASK_ALREADY_RUNNING", "Task already running");
      this.assertWorkspaceAvailable(input.mode, input.workspace);
      if (input.createSession) insertSession();

      this.db.insertExecution({
        dispatchId,
        workspace: input.workspace,
        taskId: input.task.taskId,
        sessionId: input.sessionId,
        attempt,
        worker: input.adapter.name,
        transport: input.adapter.transport,
        role: input.role,
        mode: input.mode,
        planVersion: input.planVersion,
        approvalId: input.approvalId,
        idempotencyKey: input.idempotencyKey,
        pid: null,
        hostPid: process.pid,
        status: "STARTING",
        exitCode: null,
        outcome: null,
        outputArtifactId: null,
        usage: null,
        errorMessage: null,
        startedAt,
        endedAt: null,
      });

      link();
      if (input.approvalId) {
        this.db.updateApprovalStatus(input.approvalId, "CONSUMED");
      }

      this.db.updateTaskStatus(
        input.task.taskId,
        "RUNNING",
        startedAt,
        input.task.version,
      );
    });

    const kind = input.createSession ? "dispatch.prompt" : "worker.message";
    this.recordMemoryEntrySafe({
      kind, idempotencyKey: `l2:${kind}:${dispatchId}`, sourceRef: dispatchId,
      runId: input.task.runId, taskId: input.task.taskId, workspace: input.workspace,
      dispatchId, sessionId: input.sessionId, worker: input.adapter.name, role: input.role,
      title: `${input.adapter.name} ${kind}`, content: input.prompt, createdAt: startedAt,
    });
    let context = "";
    let watermark: string | undefined;
    try {
      context = this.memoryStore.promptContext(input.workspace);
      watermark = crypto.createHash("sha256").update(context).digest("hex");
    } catch {
      // Optional memory must never prevent dispatch.
    }

    const prior = this.db.getSession(input.sessionId)!;
    let sideEffects = false;
    const fallback = input.fallback ? () => {
      const running = this.activeExecutions.get(dispatchId);
      if (sideEffects || input.createSession || this.closing || this.closed ||
          running?.cancelRequested || running?.settled || running?.timedOutByHost)
        throw new Error("Unsafe session fallback");
      const prompt = input.fallback!();
      this.db.transaction(() => {
        if (this.db.getExecution(dispatchId)?.status !== "RUNNING" &&
            this.db.getExecution(dispatchId)?.status !== "STARTING") throw new Error("Inactive dispatch");
        this.db.updateSession(input.sessionId, { status: "CLOSED" }, startedAt);
        input.sessionId = generateId("sess");
        input.createSession = true;
        input.nativeSessionId = undefined;
        reason = "resume_failed_fallback";
        insertSession();
        link();
      });
      this.db.updateSession(input.sessionId, { memoryWatermark: watermark }, startedAt);
      if (running) running.sessionId = input.sessionId;
      this.recordMemoryEntrySafe({
        kind: "dispatch.prompt", idempotencyKey: `l2:fallback:${dispatchId}`, sourceRef: dispatchId,
        runId: input.task.runId, taskId: input.task.taskId, workspace: input.workspace,
        dispatchId, sessionId: input.sessionId, worker: input.adapter.name, role: input.role,
        title: "Session fallback", content: prompt, createdAt: startedAt,
      });
      this.traceWriter.emit({
        runId: input.task.runId, taskId: input.task.taskId, dispatchId, sessionId: input.sessionId,
        eventType: "worker.progress", source: "host", status: "RUNNING",
        payload: { sessionReused: false, sessionReuseReason: reason },
      });
      return context + prompt;
    } : undefined;
    let startedEmitted = false;
    let currentStatus: "STARTING" | "RUNNING" = "STARTING";
    let progressBuffer = "";
    let progressFlushTimer: NodeJS.Timeout | null = null;

    const flushProgress = (): void => {
      if (progressFlushTimer) {
        clearTimeout(progressFlushTimer);
        progressFlushTimer = null;
      }
      if (this.closed || progressBuffer.length === 0) {
        progressBuffer = "";
        return;
      }
      const chunk = progressBuffer;
      progressBuffer = "";
      for (let offset = 0; offset < chunk.length; offset += 4_096) {
        this.traceWriter.emit({
          runId: input.task.runId,
          taskId: input.task.taskId,
          dispatchId,
          sessionId: input.sessionId,
          eventType: "worker.progress",
          source: "worker",
          status: "RUNNING",
          payload: {
            worker: input.adapter.name,
            chunk: chunk.slice(offset, offset + 4_096),
          },
        });
      }
    };

    const hooks: import("@zimo/protocol").WorkerHooks = {
      onResumeFailed: fallback,
      onPermissionDecision: (event) => {
        if (event.allowed && event.sourceChannel !== "fs_read") sideEffects = true;
        if (this.closed) return;
        flushProgress();
        this.traceWriter.emit({
          runId: input.task.runId,
          taskId: input.task.taskId,
          dispatchId,
          sessionId: input.sessionId,
          eventType: "permission.decided",
          source: "host",
          status: event.allowed ? "ALLOWED" : "DENIED",
          payload: {
            worker: input.adapter.name,
            role: input.role,
            mode: input.mode,
            toolCallId: event.toolCallId ?? null,
            kind: event.kind ?? null,
            title: event.title ?? null,
            allowed: event.allowed,
            reason: event.reason,
            selectedOutcome: event.selectedOutcome ?? null,
            selectedOptionId: event.selectedOptionId ?? null,
            sourceChannel: event.sourceChannel ?? "request_permission",
            ...(event.paths?.length ? { paths: event.paths } : {}),
          },
        });
      },
      onActivity: (event) => {
        if (event.kind === "tool_call" || event.kind === "tool_call_update") sideEffects = true;
        if (this.closed || this.closing) return;
        flushProgress();
        this.traceWriter.emit({
          runId: input.task.runId,
          taskId: input.task.taskId,
          dispatchId,
          sessionId: input.sessionId,
          eventType: "worker.progress",
          source: "worker",
          status: "RUNNING",
          payload: {
            worker: input.adapter.name,
            kind: event.kind,
            ...(event.kind === "settings" ? { model: event.model, effort: event.effort, models: event.models } : {}),
            toolCallId: event.toolCallId ?? null,
            title: event.title ?? null,
            toolStatus: event.status ?? null,
            toolKind: event.toolKind ?? null,
          },
        });
      },
      onStarted: (pid: number | null): void => {
        if (this.closed) {
          return;
        }
        currentStatus = "RUNNING";
        this.db.updateExecutionStarted(dispatchId, pid, "RUNNING");
        if (!startedEmitted) {
          startedEmitted = true;
          this.traceWriter.emit({
            runId: input.task.runId,
            taskId: input.task.taskId,
            dispatchId,
            sessionId: input.sessionId,
            eventType: "worker.started",
            source: "host",
            status: "RUNNING",
            payload: {
              worker: input.adapter.name,
              transport: input.adapter.transport,
              role: input.role,
              mode: input.mode,
              model: input.settings.defaultModel,
              effort: input.settings.effort,
              pid,
              attempt,
              resumed: input.nativeSessionId !== undefined,
              sessionReuseReason: reason, sessionReused: !input.createSession,
            },
          });
        }
      },
      onProgress: (chunk: string): void => {
        if (chunk.length) sideEffects = true;
        if (this.closed || this.closing || chunk.length === 0) {
          return;
        }
        progressBuffer += chunk;
        if (progressBuffer.length >= 512) {
          flushProgress();
        } else if (!progressFlushTimer) {
          progressFlushTimer = setTimeout(() => {
            progressFlushTimer = null;
            flushProgress();
          }, 250);
          progressFlushTimer.unref?.();
        }
      },
    };

    const dispatchReq: WorkerDispatchRequest = {
      settings: input.settings,
      dispatchId,
      taskId: input.task.taskId,
      role: input.role,
      mode: input.mode,
      workspace: input.workspace,
      prompt: (!input.createSession && prior.memoryWatermark === watermark ? "" : context) + input.prompt,
      ...(input.nativeSessionId !== undefined
        ? { nativeSessionId: input.nativeSessionId, expectedSessionModel: prior.model ?? undefined }
        : {}),
      timeoutMs: input.timeoutMs,
      artifactDir,
    };

    let handle: WorkerRunHandle;
    try {
      if (input.nativeSessionId !== undefined && input.adapter.resume) {
        try {
          handle = await input.adapter.resume(
            { ...dispatchReq, nativeSessionId: input.nativeSessionId }, hooks);
        } catch (error) {
          if (!fallback || startedEmitted || sideEffects) throw error;
          const prompt = fallback();
          delete dispatchReq.nativeSessionId;
          delete dispatchReq.expectedSessionModel;
          handle = await input.adapter.dispatch({ ...dispatchReq, prompt }, hooks);
        }
      } else {
        handle = await input.adapter.dispatch(dispatchReq, hooks);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const endedAt = new Date().toISOString();
      this.db.transaction(() => {
        this.db.updateSession(input.sessionId, { status: "FAILED" }, endedAt);
        this.db.updateExecutionFinished(dispatchId, {
          status: "FAILED",
          exitCode: null,
          outcome: "launch_failed",
          outputArtifactId: null,
          usage: createUnavailableUsage("worker_launch_failed"),
          errorMessage: msg,
          endedAt,
        });
        this.db.updateTaskStatus(input.task.taskId, "FAILED", endedAt);
      });
      this.traceWriter.emit({
        runId: input.task.runId,
        taskId: input.task.taskId,
        dispatchId,
        sessionId: input.sessionId,
        eventType: "error",
        source: "host",
        timestamp: endedAt,
        status: "FAILED",
        payload: {
          errorCode: "INTERNAL_ERROR",
          message: msg,
        },
      });
      throw err instanceof ZimoRpcError
        ? err
        : new ZimoRpcError("INTERNAL_ERROR", `Failed to launch worker: ${msg}`);
    }

    if (!startedEmitted) {
      hooks.onStarted(handle.pid);
    } else if (handle.pid !== null) {
      this.db.updateExecutionStarted(dispatchId, handle.pid, "RUNNING");
    }

    let resolveFinalize!: () => void;
    const finalizePromise = new Promise<void>((resolve) => {
      resolveFinalize = resolve;
    });

    const active: ActiveExecution = {
      dispatchId,
      taskId: input.task.taskId,
      runId: input.task.runId,
      sessionId: input.sessionId,
      worker: input.adapter.name,
      role: input.role,
      mode: input.mode,
      workspace: input.workspace,
      artifactDir,
      startedAtMs,
      adapter: input.adapter,
      handle,
      timeoutTimer: null,
      settled: false,
      cancelRequested: false,
      timedOutByHost: false,
      flushProgress,
      finalizePromise,
      resolveFinalize,
    };

    this.db.updateSession(input.sessionId, { memoryWatermark: watermark }, startedAt);
    this.activeExecutions.set(dispatchId, active);

    // Host-side timeout safety net in case an adapter does not enforce timeoutMs itself.
    if (input.timeoutMs > 0) {
      active.timeoutTimer = setTimeout(() => {
        if (active.settled) {
          return;
        }
        active.timedOutByHost = true;
        void active.adapter
          .cancel(active.handle, this.defaultCancelGracePeriodMs)
          .catch(() => undefined)
          .then(async () => {
            if (active.settled) {
              return;
            }
            const settleGraceMs = Math.min(
              this.defaultCancelGracePeriodMs,
              1_500,
            );
            await Promise.race([
              active.handle.done.catch(() => undefined),
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, settleGraceMs);
                timer.unref?.();
              }),
            ]);
          })
          .finally(() => {
            if (!active.settled) {
              this.finalizeExecution(active, {
                dispatchId,
                worker: active.worker,
                transport: active.adapter.transport,
                status: "FAILED",
                nativeSessionId: null,
                stdout: "",
                stderr: "EXECUTION_TIMEOUT",
                outputText: "",
                outcome: "timeout",
                usage: createUnavailableUsage("execution_timeout"),
                exitCode: null,
                timedOut: true,
                cancelled: false,
                durationMs: Math.max(0, Date.now() - active.startedAtMs),
                errorMessage: "EXECUTION_TIMEOUT",
              });
            }
          });
      }, input.timeoutMs + 100);
      active.timeoutTimer.unref?.();
    }

    handle.done
      .then((result) => {
        this.finalizeExecution(active, result);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.finalizeExecution(active, {
          dispatchId,
          worker: active.worker,
          transport: active.adapter.transport,
          status: active.cancelRequested ? "CANCELLED" : "FAILED",
          nativeSessionId: null,
          stdout: "",
          stderr: msg,
          outputText: "",
          outcome: active.cancelRequested ? "cancelled" : "error",
          usage: createUnavailableUsage("worker_execution_rejected"),
          exitCode: null,
          timedOut: active.timedOutByHost,
          cancelled: active.cancelRequested,
          durationMs: Math.max(0, Date.now() - active.startedAtMs),
          errorMessage: msg,
        });
      });

    return {
      dispatchId, sessionId: input.sessionId, sessionReused: !input.createSession, sessionReuseReason: reason,
      attempt,
      status: currentStatus,
      startedAt,
    };
  }

  private finalizeExecution(
    active: ActiveExecution,
    result: WorkerExecutionResult,
  ): void {
    if (active.settled) {
      return;
    }
    active.settled = true;

    if (active.timeoutTimer) {
      clearTimeout(active.timeoutTimer);
      active.timeoutTimer = null;
    }
    this.activeExecutions.delete(active.dispatchId);

    if (this.closed) {
      active.resolveFinalize();
      return;
    }

    active.flushProgress();

    const taskPromise = this.completeFinalizeExecution(active, result)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[zimo-host] finalizeExecution error (${active.dispatchId}): ${msg}\n`,
        );
      })
      .finally(() => {
        this.finalizingExecutions.delete(taskPromise);
        active.resolveFinalize();
      });
    this.finalizingExecutions.add(taskPromise);
  }

  private async completeFinalizeExecution(
    active: ActiveExecution,
    result: WorkerExecutionResult,
  ): Promise<void> {
    let effectiveUsage: Usage = result.usage;
    let effectiveModel: string | null = result.model ?? null;
    const effectiveTransport = result.transport ?? active.adapter.transport;

    if (
      !this.closing &&
      !this.closed &&
      effectiveTransport === "acp" &&
      result.nativeSessionId &&
      this.tokenOptimizer?.isEnabled() &&
      this.tokenOptimizer.enrichOnFinish
    ) {
      const enriched = await this.tokenOptimizer.enrichExecution({
        dispatchId: active.dispatchId,
        worker: active.worker,
        nativeSessionId: result.nativeSessionId,
        // Preserve raw cumulative counters until after differencing.
        baseUsage: null,
        model: effectiveModel,
        timeoutMs: 4_000,
      });
      if (enriched) {
        effectiveUsage = enriched;
        if (!effectiveModel && enriched.model) {
          effectiveModel = enriched.model;
        }
      }
    }

    if (this.closed) {
      return;
    }

    const endedAt = new Date().toISOString();
    const timedOut = result.timedOut || active.timedOutByHost;
    const cancelled =
      !timedOut && (result.cancelled || active.cancelRequested);

    const finalStatus = cancelled
      ? "CANCELLED"
      : timedOut
        ? "FAILED"
        : result.status;

    const finalErrorMessage = timedOut
      ? (result.errorMessage ?? "EXECUTION_TIMEOUT")
      : (result.errorMessage ?? null);

    const producerTag = `${active.worker}:${active.dispatchId}`;
    const registeredArtifacts: ArtifactRef[] = [];

    const writeAndRegister = (
      kind: ArtifactKind,
      fileName: string,
      content: string,
    ): ArtifactRef => {
      fs.mkdirSync(active.artifactDir, { recursive: true });
      const filePath = path.join(active.artifactDir, fileName);
      const buf = Buffer.from(content, "utf8");
      fs.writeFileSync(filePath, buf);
      const artifact: ArtifactRef = {
        artifactId: generateId("art"),
        runId: active.runId,
        taskId: active.taskId,
        kind,
        version: 1,
        locator: filePath,
        sha256: sha256Hex(buf),
        producer: producerTag,
        sizeBytes: buf.byteLength,
        createdAt: endedAt,
      };
      registeredArtifacts.push(artifact);
      return artifact;
    };

    const registerIfExists = (
      kind: ArtifactKind,
      fileName: string,
    ): ArtifactRef | null => {
      const filePath = path.join(active.artifactDir, fileName);
      if (!fs.existsSync(filePath)) {
        return null;
      }
      try {
        const buf = fs.readFileSync(filePath);
        const artifact: ArtifactRef = {
          artifactId: generateId("art"),
          runId: active.runId,
          taskId: active.taskId,
          kind,
          version: 1,
          locator: filePath,
          sha256: sha256Hex(buf),
          producer: producerTag,
          sizeBytes: buf.byteLength,
          createdAt: endedAt,
        };
        registeredArtifacts.push(artifact);
        return artifact;
      } catch {
        return null;
      }
    };

    writeAndRegister("stdout", "stdout.log", result.stdout ?? "");
    writeAndRegister("stderr", "stderr.log", result.stderr ?? "");
    const outputArtifact = writeAndRegister(
      "output",
      "output.txt",
      result.outputText ?? "",
    );
    registerIfExists("diff", "diff.patch");
    registerIfExists("test_result", "test-result.json");

    const nextTaskStatus: TaskStatus =
      finalStatus === "SUCCEEDED"
        ? active.mode === "workspace-write"
          ? "REVIEW"
          : "READY"
        : finalStatus === "CANCELLED"
          ? "CANCELLED"
          : finalStatus === "UNKNOWN"
            ? "UNKNOWN"
            : "FAILED";

    this.db.transaction(() => {
      for (const art of registeredArtifacts) {
        this.db.insertArtifact(art);
      }

      const session = this.db.getSession(active.sessionId)!;
      const reused = this.db.getExecution(active.dispatchId)?.sessionReused === true;
      let snapshot: string | null = null;
      if (effectiveUsage.enrichedBy === "token_optimizer" && result.nativeSessionId) {
        const same = result.nativeSessionId === session.nativeSessionId;
        let previous: Usage | null = null;
        if (same && session.lastUsageSnapshotJson) {
          try {
            previous = UsageSchema.parse(JSON.parse(session.lastUsageSnapshotJson));
          } catch {
            // A corrupt baseline cannot safely be subtracted.
          }
        }
        snapshot = JSON.stringify({ ...effectiveUsage, usageScope: "session_cumulative" });
        effectiveUsage = executionDelta(effectiveUsage, previous, result.usage, reused && same);
      }
      effectiveUsage = workerUsage(active.worker, effectiveUsage);
      this.db.updateSession(
        active.sessionId,
        {
          lastUsageSnapshotJson: snapshot, model: effectiveModel, transport: effectiveTransport,
          lastUsedAt: endedAt, reuseCount: session.reuseCount + Number(reused),
          ...(result.nativeSessionId !== null
            ? { nativeSessionId: result.nativeSessionId }
            : {}),
          status:
            finalStatus === "FAILED"
              ? "FAILED"
              : finalStatus === "SUCCEEDED" && result.nativeSessionId
                ? "ACTIVE"
                : "CLOSED",
        },
        endedAt,
      );

      this.db.updateExecutionFinished(active.dispatchId, {
        status: finalStatus,
        transport: result.transport ?? active.adapter.transport,
        exitCode: result.exitCode,
        outcome:
          result.outcome ??
          (finalStatus === "SUCCEEDED"
            ? "completed"
            : timedOut
              ? "timeout"
              : cancelled
                ? "cancelled"
                : "failed"),
        outputArtifactId: outputArtifact.artifactId,
        usage: effectiveUsage,
        errorMessage: finalErrorMessage,
        endedAt,
      });

      this.db.updateTaskStatus(active.taskId, nextTaskStatus, endedAt);
    });

    this.recordMemoryEntrySafe({
      kind: "execution.result", idempotencyKey: `l2:execution.result:${active.dispatchId}`,
      sourceRef: active.dispatchId, runId: active.runId, taskId: active.taskId,
      workspace: active.workspace, dispatchId: active.dispatchId, sessionId: active.sessionId,
      worker: active.worker, role: active.role, title: `${active.worker} ${finalStatus}`,
      content: result.outputText || finalErrorMessage || result.stderr || "",
      artifactLocator: outputArtifact.locator, createdAt: endedAt,
      metadata: { status: finalStatus, exitCode: result.exitCode, model: effectiveModel,
        usage: effectiveUsage, stderr: result.stderr?.slice(0, 8192) },
    });

    for (const art of registeredArtifacts) {
      this.traceWriter.emit({
        runId: active.runId,
        taskId: active.taskId,
        dispatchId: active.dispatchId,
        sessionId: active.sessionId,
        eventType: "artifact.registered",
        source: "host",
        timestamp: endedAt,
        artifactRef: art.artifactId,
        payload: {
          kind: art.kind,
          locator: art.locator,
          sha256: art.sha256,
          sizeBytes: art.sizeBytes,
        },
      });
    }

    if (timedOut) {
      this.traceWriter.emit({
        runId: active.runId,
        taskId: active.taskId,
        dispatchId: active.dispatchId,
        sessionId: active.sessionId,
        eventType: "error",
        source: "host",
        timestamp: endedAt,
        status: "FAILED",
        durationMs: result.durationMs,
        payload: {
          errorCode: "EXECUTION_TIMEOUT",
          worker: active.worker,
          message: finalErrorMessage,
        },
      });
    }

    let verification: {
      emptyOutput: boolean;
      timedOut: boolean;
      cancelled: boolean;
      gitChecked: boolean;
      changedFiles: string[];
      untrackedFiles: string[];
    } = {
      emptyOutput: (result.outputText ?? "").trim().length === 0,
      timedOut,
      cancelled,
      gitChecked: false,
      changedFiles: [],
      untrackedFiles: [],
    };
    if (active.mode === "workspace-write" && fs.existsSync(active.workspace)) {
      try {
        const gitRes = spawnSync(
          "git",
          ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          {
            cwd: active.workspace,
            encoding: "utf8",
            windowsHide: true,
            timeout: 3_000,
          },
        );
        if (gitRes.status === 0 && typeof gitRes.stdout === "string") {
          const changedFiles: string[] = [];
          const untrackedFiles: string[] = [];
          for (const rawLine of gitRes.stdout.trimEnd().split(/\r?\n/)) {
            if (rawLine.length < 4) continue;
            const code = rawLine.slice(0, 2);
            const rest = rawLine.slice(3).trim();
            const paths = rest.includes(" -> ")
              ? rest.split(" -> ").map((p) => p.trim().replace(/\\/g, "/"))
              : [rest.replace(/\\/g, "/")];
            if (code === "??") {
              untrackedFiles.push(...paths);
            } else {
              changedFiles.push(...paths);
            }
          }
          verification = {
            ...verification,
            gitChecked: true,
            changedFiles,
            untrackedFiles,
          };
        }
      } catch {
        // Best-effort zero-token post-execution check only
      }
    }

    this.traceWriter.emit({
      runId: active.runId,
      taskId: active.taskId,
      dispatchId: active.dispatchId,
      sessionId: active.sessionId,
      eventType: "worker.finished",
      source: "host",
      timestamp: endedAt,
      status: finalStatus,
      durationMs: result.durationMs,
      artifactRef: outputArtifact.artifactId,
      model: effectiveModel,
      agentVersion: result.agentVersion ?? null,
      usage: effectiveUsage,
      payload: {
        worker: active.worker,
        transport: result.transport ?? active.adapter.transport,
        role: active.role,
        mode: active.mode,
        exitCode: result.exitCode,
        timedOut,
        cancelled,
        taskStatus: nextTaskStatus,
        sessionReused: this.db.getExecution(active.dispatchId)?.sessionReused,
        sessionReuseReason: this.db.getExecution(active.dispatchId)?.sessionReuseReason,
        nativeSessionId: result.nativeSessionId,
        errorMessage: finalErrorMessage,
        verification,
      },
    });
  }
}

export function createHostService(options: HostServiceOptions): HostService {
  return new HostService(options);
}

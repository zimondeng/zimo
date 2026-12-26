import * as memory from "./memory.js";
import { z } from "zod";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  SchemaVersionSchema,
} from "./constants.js";
import {
  ApprovalStatusSchema,
  ArtifactKindSchema,
  ExecutionModeSchema,
  ExecutionStatusSchema,
  HostImplSchema, RunStatusSchema, SessionStatusSchema,
  TaskStatusSchema,
  WorkerNameSchema,
  WorkerRoleSchema,
  WorkerTransportSchema,
} from "./enums.js";
import { QualityGradeSchema, UsageSchema } from "./usage.js";
import { WorkerProbeResultSchema } from "./worker-adapter.js";

export const ArtifactRefSchema = z.object({
  artifactId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  kind: ArtifactKindSchema,
  version: z.number().int().positive(),
  locator: z.string().min(1),
  sha256: z.string().min(1),
  producer: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: z.string().min(1),
  taskId: z.string().min(1),
  planVersion: z.number().int().positive(),
  artifactId: z.string().min(1),
  action: z.string().min(1),
  status: ApprovalStatusSchema,
  decidedBy: z.string().nullable(),
  comment: z.string().nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ExecutionSummarySchema = z.object({
  sessionReused: z.boolean().optional(),
  sessionReuseReason: z.string().optional(),
  dispatchId: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1).nullable(),
  attempt: z.number().int().positive(),
  worker: WorkerNameSchema,
  role: WorkerRoleSchema,
  mode: ExecutionModeSchema,
  planVersion: z.number().int().nonnegative().nullable(),
  approvalId: z.string().min(1).nullable(),
  idempotencyKey: z.string().min(1),
  pid: z.number().int().positive().nullable(),
  status: ExecutionStatusSchema,
  exitCode: z.number().int().nullable(),
  outcome: z.string().nullable(),
  outputArtifactId: z.string().min(1).nullable(),
  usage: UsageSchema.nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ExecutionSummary = z.infer<typeof ExecutionSummarySchema>;

export const TaskBudgetSchema = z.object({
  maxAttempts: z.number().int().positive().optional(),
  maxDurationMs: z.number().int().positive().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  maxConsecutiveNoProgress: z.number().int().positive().optional(),
});
export type TaskBudget = z.infer<typeof TaskBudgetSchema>;

export const TaskBudgetUsageSchema = z.object({
  attempts: z.number().int().nonnegative(),
  activeDurationMs: z.number().int().nonnegative(),
  knownCostUsd: z.number().nonnegative().nullable(),
  executionsWithCost: z.number().int().nonnegative(),
  consecutiveNoProgress: z.number().int().nonnegative(),
  limits: TaskBudgetSchema.nullable(),
});
export type TaskBudgetUsage = z.infer<typeof TaskBudgetUsageSchema>;

export const AcceptanceCheckSchema = z.object({
  criterion: z.string().min(1),
  passed: z.boolean(),
  evidenceArtifactId: z.string().min(1).nullable().optional(),
  evidenceSummary: z.string().min(1).nullable().optional(),
  verifiedBy: z.string().min(1).default("host"),
  dispatchId: z.string().min(1).nullable().optional(),
  planVersion: z.number().int().nonnegative(),
  writeDispatchId: z.string().min(1).nullable().optional(),
  recordedAt: z.iso.datetime({ offset: true }),
});
export type AcceptanceCheck = z.infer<typeof AcceptanceCheckSchema>;

export const TaskRecordSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  parentTaskId: z.string().min(1).nullable(),
  goal: z.string().min(1),
  originalPrompt: z.string().min(1).nullable().optional(),
  constraints: z.array(z.string()),
  acceptance: z.array(z.string()),
  workspace: z.string().min(1),
  planVersion: z.number().int().nonnegative(),
  status: TaskStatusSchema,
  version: z.number().int().positive(),
  budget: TaskBudgetSchema.nullable().optional(),
  stopReason: z.string().min(1).nullable().optional(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const HandoffSchema = z.object({
  goal: z.string().min(1),
  constraints: z.array(z.string()).optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  planVersion: z.number().int().positive().optional(),
  planSummary: z.string().optional(),
  artifactRefs: z.array(z.string().min(1)).optional(),
  context: z.string().optional(),
});
export type Handoff = z.infer<typeof HandoffSchema>;

// 1. host.info
export const HostInfoParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
});
export type HostInfoParams = z.infer<typeof HostInfoParamsSchema>;

export const HostInfoResultSchema = z.object({
  protocolVersion: SchemaVersionSchema,
  hostImpl: HostImplSchema,
  zimoHome: z.string().min(1),
  allowedWorkspaces: z.array(z.string().min(1)),
});
export type HostInfoResult = z.infer<typeof HostInfoResultSchema>;

// 2. list_workers
export const ListWorkersParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  refresh: z.boolean().optional(),
});
export type ListWorkersParams = z.infer<typeof ListWorkersParamsSchema>;

export const ListWorkersResultSchema = z.object({
  workers: z.array(WorkerProbeResultSchema),
});
export type ListWorkersResult = z.infer<typeof ListWorkersResultSchema>;

// 3. create_task
export const CreateTaskParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  runId: z.string().min(1).optional(),
  parentTaskId: z.string().min(1).optional(),
  goal: z.string().min(1),
  originalPrompt: z.string().min(1).optional(),
  workspace: z.string().min(1),
  constraints: z.array(z.string()).default([]),
  acceptance: z.array(z.string()).default([]),
  budget: TaskBudgetSchema.optional(),
});
export type CreateTaskParams = z.infer<typeof CreateTaskParamsSchema>;

export const CreateTaskResultSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  status: TaskStatusSchema,
  workspace: z.string().min(1),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type CreateTaskResult = z.infer<typeof CreateTaskResultSchema>;

// 4. request_approval
export const RequestApprovalParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  taskId: z.string().min(1),
  planContent: z.string().min(1),
  summary: z.string().optional(),
  action: z.string().min(1).default("approve_plan"),
  expiresInMs: z.number().int().positive().optional(),
});
export type RequestApprovalParams = z.infer<typeof RequestApprovalParamsSchema>;

export const RequestApprovalResultSchema = z.object({
  approvalId: z.string().min(1),
  taskId: z.string().min(1),
  planVersion: z.number().int().positive(),
  artifactId: z.string().min(1),
  planPath: z.string().min(1),
  sha256: z.string().min(1),
  status: ApprovalStatusSchema,
  taskStatus: TaskStatusSchema,
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});
export type RequestApprovalResult = z.infer<typeof RequestApprovalResultSchema>;

// 5. decide_approval (CLI-only; MUST NOT be exposed to Pi Runner LLM)
export const DecideApprovalParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  approvalId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  planVersion: z.number().int().positive().optional(),
  decision: z.enum(["APPROVED", "REJECTED"]),
  decidedBy: z.string().min(1).default("cli-user"),
  comment: z.string().optional(),
  nextTaskStatus: z.enum(["READY", "BLOCKED"]).optional(),
});
export type DecideApprovalParams = z.infer<typeof DecideApprovalParamsSchema>;

export const DecideApprovalResultSchema = z.object({
  approvalId: z.string().min(1),
  taskId: z.string().min(1),
  planVersion: z.number().int().positive(),
  status: ApprovalStatusSchema,
  taskStatus: TaskStatusSchema,
  decidedBy: z.string().min(1),
  decidedAt: z.iso.datetime({ offset: true }),
  comment: z.string().nullable(),
});
export type DecideApprovalResult = z.infer<typeof DecideApprovalResultSchema>;

// 6. dispatch_task
export const DispatchTaskParamsSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    idempotencyKey: z.string().min(1),
    taskId: z.string().min(1),
    worker: WorkerNameSchema,
    role: WorkerRoleSchema,
    workspace: z.string().min(1),
    prompt: z.string().min(1).optional(),
    handoff: HandoffSchema.optional(),
    sessionPolicy: z.enum(["auto", "force_new", "require_resume"]).default("auto").optional(),
    preferredSessionId: z.string().min(1).optional(),
    deltaPrompt: z.string().min(1).optional(),
    mode: ExecutionModeSchema,
    useWorktree: z.boolean().optional(),
    queueOnConflict: z.boolean().optional(),
    priority: z.number().int().optional(),
    dependsOn: z.array(z.string().min(1)).optional(),
    approvalId: z.string().min(1).optional(),
    planVersion: z.number().int().positive().optional(),
    requireApproval: z.boolean().optional(),
    timeoutMs: z.number().int().positive().default(DEFAULT_DISPATCH_TIMEOUT_MS),
  })
  .refine(
    (value) => value.prompt !== undefined || value.handoff !== undefined || value.deltaPrompt !== undefined,
    {
      message: "Provide prompt, handoff or deltaPrompt",
      path: ["prompt"],
    },
  );
export type DispatchTaskParams = z.infer<typeof DispatchTaskParamsSchema>;

export const DispatchTaskResultSchema = z.object({
  sessionReused: z.boolean().optional(),
  sessionReuseReason: z.string().optional(),
  dispatchId: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  attempt: z.number().int().positive(),
  worker: WorkerNameSchema,
  status: ExecutionStatusSchema,
  idempotentHit: z.boolean(),
  worktreePath: z.string().min(1).nullable().optional(),
  worktreeBranch: z.string().min(1).nullable().optional(),
  startedAt: z.iso.datetime({ offset: true }),
});
export type DispatchTaskResult = z.infer<typeof DispatchTaskResultSchema>;

// 7. query_task
export const QueryTaskParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  taskId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  limit: z.number().int().positive().max(200).optional(),
});
export type QueryTaskParams = z.infer<typeof QueryTaskParamsSchema>;

export const SessionSummarySchema = z.object({
  sessionId: z.string(), worker: WorkerNameSchema, role: WorkerRoleSchema.nullable(),
  mode: ExecutionModeSchema.nullable(), model: z.string().nullable(), status: SessionStatusSchema,
  resumable: z.boolean(), reuseCount: z.number().int().nonnegative(), lastUsedAt: z.string().nullable(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const QueryTaskResultSchema = z.object({
  sessions: z.array(SessionSummarySchema).optional(),
  task: TaskRecordSchema.nullable(),
  tasks: z.array(TaskRecordSchema).optional(),
  runStatus: RunStatusSchema.optional(),
  acceptanceResults: z.array(AcceptanceCheckSchema).optional(),
  budgetUsage: TaskBudgetUsageSchema.optional(),
  executions: z.array(ExecutionSummarySchema),
  approvals: z.array(ApprovalRecordSchema),
  latestApproval: ApprovalRecordSchema.nullable(),
  artifacts: z.array(ArtifactRefSchema),
});
export type QueryTaskResult = z.infer<typeof QueryTaskResultSchema>;

// 8. message_worker
export const MessageWorkerParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  idempotencyKey: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  prompt: z.string().min(1),
  mode: ExecutionModeSchema.optional(),
  approvalId: z.string().min(1).optional(),
  planVersion: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().default(DEFAULT_DISPATCH_TIMEOUT_MS),
});
export type MessageWorkerParams = z.infer<typeof MessageWorkerParamsSchema>;

export const MessageWorkerResultSchema = z.object({
  dispatchId: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  nativeSessionId: z.string().min(1),
  attempt: z.number().int().positive(),
  worker: WorkerNameSchema,
  status: ExecutionStatusSchema,
  idempotentHit: z.boolean(),
  startedAt: z.iso.datetime({ offset: true }),
});
export type MessageWorkerResult = z.infer<typeof MessageWorkerResultSchema>;

// 9. cancel_task
export const CancelTaskParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  taskId: z.string().min(1),
  dispatchId: z.string().min(1).optional(),
  gracePeriodMs: z
    .number()
    .int()
    .nonnegative()
    .default(DEFAULT_CANCEL_GRACE_PERIOD_MS),
  reason: z.string().optional(),
});
export type CancelTaskParams = z.infer<typeof CancelTaskParamsSchema>;

export const CancelTaskResultSchema = z.object({
  taskId: z.string().min(1),
  dispatchId: z.string().min(1).nullable(),
  status: z.union([ExecutionStatusSchema, TaskStatusSchema]),
  taskStatus: TaskStatusSchema,
  cancelled: z.boolean(),
  forcedKill: z.boolean(),
});
export type CancelTaskResult = z.infer<typeof CancelTaskResultSchema>;

// 10. read_result
export const ReadResultParamsSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    taskId: z.string().min(1).optional(),
    dispatchId: z.string().min(1).optional(),
  })
  .refine(
    (value) => value.taskId !== undefined || value.dispatchId !== undefined,
    {
      message: "Either taskId or dispatchId must be provided",
      path: ["dispatchId"],
    },
  );
export type ReadResultParams = z.infer<typeof ReadResultParamsSchema>;

export const ReadResultResultSchema = z.object({
  dispatchId: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1).nullable(),
  worker: WorkerNameSchema,
  role: WorkerRoleSchema,
  status: ExecutionStatusSchema,
  outcome: z.string().nullable(),
  summary: z.string().nullable(),
  outputText: z.string().nullable(),
  nativeSessionId: z.string().min(1).nullable(),
  exitCode: z.number().int().nullable(),
  stdoutRef: ArtifactRefSchema.nullable(),
  stderrRef: ArtifactRefSchema.nullable(),
  outputRef: ArtifactRefSchema.nullable(),
  diffRef: ArtifactRefSchema.nullable(),
  testResultRef: ArtifactRefSchema.nullable(),
  usage: UsageSchema,
  errorMessage: z.string().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ReadResultResult = z.infer<typeof ReadResultResultSchema>;

// 11. usage_summary (read-only telemetry & token-optimizer rollup)
export const TokenOptimizerRuntimeSchema = z.enum([
  "antigravity",
  "codex",
  "claude",
  "grok",
]);
export type TokenOptimizerRuntime = z.infer<typeof TokenOptimizerRuntimeSchema>;

export const UsageSummaryParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  worker: WorkerNameSchema.optional(),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  sinceDays: z.number().int().min(1).max(365).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  backfill: z.boolean().optional(),
});
export type UsageSummaryParams = z.infer<typeof UsageSummaryParamsSchema>;

export const UsageAggregateMetricsSchema = z.object({
  executions: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  withTokens: z.number().int().nonnegative(),
  withCache: z.number().int().nonnegative(),
  withCost: z.number().int().nonnegative(),
  withMeasuredCost: z.number().int().nonnegative(),
  withEstimatedCost: z.number().int().nonnegative(),
  withQuality: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cacheReadTokens: z.number().int().nonnegative().nullable(),
  cacheCreationTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  normalizedTotalInputTokens: z.number().nullable().optional(),
  uncachedInputTokens: z.number().nullable().optional(),
  cacheHitRate: z.number().min(0).max(1).nullable(),
  costUsd: z.number().nonnegative().nullable(),
  measuredCostUsd: z.number().nonnegative().nullable(),
  estimatedCostUsd: z.number().nonnegative().nullable(),
  avgQualityScore: z.number().min(0).max(100).nullable(),
  activeMs: z.number().int().nonnegative(),
});
export type UsageAggregateMetrics = z.infer<typeof UsageAggregateMetricsSchema>;

export const WorkerUsageBreakdownSchema = UsageAggregateMetricsSchema.extend({
  worker: WorkerNameSchema,
  runtime: TokenOptimizerRuntimeSchema,
  dashboardPort: z.number().int().positive(),
  models: z.array(z.string()),
  latestGrade: QualityGradeSchema.nullable(),
});
export type WorkerUsageBreakdown = z.infer<typeof WorkerUsageBreakdownSchema>;

export const EnrichedExecutionUsageItemSchema = z.object({
  dispatchId: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().min(1),
  worker: WorkerNameSchema,
  transport: WorkerTransportSchema,
  role: WorkerRoleSchema,
  status: ExecutionStatusSchema,
  nativeSessionId: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
  usage: UsageSchema.nullable(),
});
export type EnrichedExecutionUsageItem = z.infer<
  typeof EnrichedExecutionUsageItemSchema
>;

export const TokenOptimizerEngineStatusSchema = z.object({
  available: z.boolean(),
  enabled: z.boolean(),
  repoDir: z.string().min(1).nullable(),
  pythonPath: z.string().min(1).nullable(),
  reason: z.string().nullable(),
});
export type TokenOptimizerEngineStatus = z.infer<
  typeof TokenOptimizerEngineStatusSchema
>;

export const UsageSummaryResultSchema = z.object({
  generatedAt: z.iso.datetime({ offset: true }),
  engine: TokenOptimizerEngineStatusSchema,
  totals: UsageAggregateMetricsSchema,
  byWorker: z.array(WorkerUsageBreakdownSchema),
  recentExecutions: z.array(EnrichedExecutionUsageItemSchema),
  backfilledCount: z.number().int().nonnegative(),
});
export type UsageSummaryResult = z.infer<typeof UsageSummaryResultSchema>;

// 12. complete_task (verify per-criterion evidence before transitioning to DONE; not in RUNNER_TOOL_METHODS)
export const AcceptanceCheckInputSchema = z.object({
  criterion: z.string().min(1),
  passed: z.boolean(),
  evidenceArtifactId: z.string().min(1).optional(),
  evidenceSummary: z.string().min(1).optional(),
  verifiedBy: z.string().min(1).default("host"),
  dispatchId: z.string().min(1).optional(),
});
export type AcceptanceCheckInput = z.infer<typeof AcceptanceCheckInputSchema>;

export const CompleteTaskParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  taskId: z.string().min(1),
  checks: z.array(AcceptanceCheckInputSchema).default([]),
  reviewerSummary: z.string().optional(),
});
export type CompleteTaskParams = z.infer<typeof CompleteTaskParamsSchema>;

export const CompleteTaskResultSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  taskStatus: TaskStatusSchema,
  runStatus: RunStatusSchema,
  completed: z.boolean(),
  missingCriteria: z.array(z.string()),
  failedCriteria: z.array(z.string()),
  acceptanceResults: z.array(AcceptanceCheckSchema),
});
export type CompleteTaskResult = z.infer<typeof CompleteTaskResultSchema>;

// 13. recovery_status (read-only restart reconciliation audit; not in RUNNER_TOOL_METHODS)
export const RecoveryStatusParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
});
export type RecoveryStatusParams = z.infer<typeof RecoveryStatusParamsSchema>;

export const RecoveryStatusResultSchema = z.object({
  liveExternalCount: z.number().int().nonnegative(),
  unknownExecutions: z.array(ExecutionSummarySchema),
  pendingApprovals: z.array(ApprovalRecordSchema),
  approvedUnconsumed: z.array(ApprovalRecordSchema),
  explicitlyCancelledTasks: z.array(TaskRecordSchema),
  blockedTasks: z.array(TaskRecordSchema),
});
export type RecoveryStatusResult = z.infer<typeof RecoveryStatusResultSchema>;

// 14. worktree_manage (list/remove Zimo-managed worktrees safely; not in RUNNER_TOOL_METHODS)
export const WorktreeRecordSchema = z.object({
  taskId: z.string().min(1),
  repoRoot: z.string().min(1),
  path: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
});
export type WorktreeRecord = z.infer<typeof WorktreeRecordSchema>;

export const WorktreeManageParamsSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  action: z.enum(["list", "remove"]),
  taskId: z.string().min(1).optional(),
});
export type WorktreeManageParams = z.infer<typeof WorktreeManageParamsSchema>;

export const WorktreeManageResultSchema = z.object({
  worktrees: z.array(WorktreeRecordSchema).optional(),
  removed: z.boolean().optional(),
  reason: z.string().optional(),
  dirtyPaths: z.array(z.string()).optional(),
  message: z.string().optional(),
});
export type WorktreeManageResult = z.infer<typeof WorktreeManageResultSchema>;

export const RpcMethodNameSchema = z.enum([
  "host.info",
  "list_workers",
  "create_task",
  "request_approval",
  "decide_approval",
  "dispatch_task",
  "query_task",
  "message_worker",
  "cancel_task",
  "read_result",
  "complete_task",
  "recovery_status",
  "worktree_manage",
  "usage_summary",
  "memory_search",
  "memory_read",
  "memory_get_brief",
  "memory_upsert_note",
  "memory_profile",
  "memory_query_sql",
  "memory_backfill",
  "memory_stats",
]);
export type RpcMethodName = z.infer<typeof RpcMethodNameSchema>;

export const RPC_METHOD_SCHEMAS = {
  "host.info": {
    params: HostInfoParamsSchema,
    result: HostInfoResultSchema,
  },
  list_workers: {
    params: ListWorkersParamsSchema,
    result: ListWorkersResultSchema,
  },
  create_task: {
    params: CreateTaskParamsSchema,
    result: CreateTaskResultSchema,
  },
  request_approval: {
    params: RequestApprovalParamsSchema,
    result: RequestApprovalResultSchema,
  },
  decide_approval: {
    params: DecideApprovalParamsSchema,
    result: DecideApprovalResultSchema,
  },
  dispatch_task: {
    params: DispatchTaskParamsSchema,
    result: DispatchTaskResultSchema,
  },
  query_task: {
    params: QueryTaskParamsSchema,
    result: QueryTaskResultSchema,
  },
  message_worker: {
    params: MessageWorkerParamsSchema,
    result: MessageWorkerResultSchema,
  },
  cancel_task: {
    params: CancelTaskParamsSchema,
    result: CancelTaskResultSchema,
  },
  read_result: {
    params: ReadResultParamsSchema,
    result: ReadResultResultSchema,
  },
  complete_task: {
    params: CompleteTaskParamsSchema,
    result: CompleteTaskResultSchema,
  },
  recovery_status: {
    params: RecoveryStatusParamsSchema,
    result: RecoveryStatusResultSchema,
  },
  worktree_manage: {
    params: WorktreeManageParamsSchema,
    result: WorktreeManageResultSchema,
  },
  usage_summary: {
    params: UsageSummaryParamsSchema,
    result: UsageSummaryResultSchema,
  },
  memory_search: {
    params: memory.MemorySearchParamsSchema,
    result: memory.MemorySearchResultSchema,
  },
  memory_read: {
    params: memory.MemoryReadParamsSchema,
    result: memory.MemoryReadResultSchema,
  },
  memory_get_brief: {
    params: memory.MemoryGetBriefParamsSchema,
    result: memory.MemoryGetBriefResultSchema,
  },
  memory_upsert_note: {
    params: memory.MemoryUpsertNoteParamsSchema,
    result: memory.MemoryUpsertNoteResultSchema,
  },
  memory_profile: {
    params: memory.MemoryProfileParamsSchema,
    result: memory.MemoryProfileResultSchema,
  },
  memory_query_sql: {
    params: memory.MemoryQuerySqlParamsSchema,
    result: memory.MemoryQuerySqlResultSchema,
  },
  memory_backfill: {
    params: memory.MemoryBackfillParamsSchema,
    result: memory.MemoryBackfillResultSchema,
  },
  memory_stats: {
    params: memory.MemoryStatsParamsSchema,
    result: memory.MemoryStatsResultSchema,
  },
} as const;

export const RUNNER_TOOL_METHODS = [
  "list_workers",
  "create_task",
  "request_approval",
  "dispatch_task",
  "query_task",
  "message_worker",
  "cancel_task",
  "read_result",
] as const satisfies readonly RpcMethodName[];

export type RunnerToolMethod = (typeof RUNNER_TOOL_METHODS)[number];

export const CLI_ONLY_RPC_METHODS = [
  "decide_approval",
] as const satisfies readonly RpcMethodName[];

export type RpcParamsByMethod = {
  [K in RpcMethodName]: z.input<(typeof RPC_METHOD_SCHEMAS)[K]["params"]>;
};

export type RpcParsedParamsByMethod = {
  [K in RpcMethodName]: z.output<(typeof RPC_METHOD_SCHEMAS)[K]["params"]>;
};

export type RpcResultByMethod = {
  [K in RpcMethodName]: z.infer<(typeof RPC_METHOD_SCHEMAS)[K]["result"]>;
};

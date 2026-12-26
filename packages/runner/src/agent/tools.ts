import { selectWorkerForRole } from "./model-routing.js";
import { createHash, randomUUID } from "node:crypto";
import type {
  AgentTool,
  AgentToolResult,
} from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { arr, bool, int, nul, num, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import {
  CLI_ONLY_RPC_METHODS,
  RUNNER_TOOL_METHODS,
  ZimoRpcError,
  type ModelRoutes,
  type CancelTaskResult,
  type CreateTaskResult,
  type DispatchTaskResult,
  type ExecutionStatus,
  type ListWorkersResult,
  type MessageWorkerResult,
  type QueryTaskResult,
  type ReadResultResult,
  type RequestApprovalResult,
  RPC_METHOD_SCHEMAS,
  SCHEMA_VERSION,
  MemoryNoteCategorySchema,
  MemoryEntryKindSchema,
  MemoryNoteStatusSchema,
  MemoryScopeTypeSchema,
} from "@zimo/protocol";
import {
  dispatchWaitMs,
  type HostRpcClient,
} from "../rpc/host-client.js";

const WORKER_NAMES = ["agy", "codex", "claude", "grok"] as const;
const WORKER_ROLES = [
  "planner",
  "developer",
  "reviewer",
  "researcher",
] as const;
const EXECUTION_MODES = ["read-only", "workspace-write"] as const;

const NON_TERMINAL_STATUSES: ReadonlySet<ExecutionStatus> = new Set([
  "QUEUED",
  "STARTING",
  "RUNNING",
]);

export interface BuildRunnerToolsOptions {
  modelRoutes?: ModelRoutes;
  enableMemoryTools?: boolean;
  /**
   * Optional extension-registered tools. Must NOT collide with built-in tools
   * or any CLI-only RPC method (e.g. `decide_approval`).
   */
  extraTools?: readonly AgentTool<any>[];
  /**
   * When true (default), `dispatch_task` and `message_worker` wait for the
   * Host's async `worker.finished` event before returning unless the tool call
   * explicitly passes `wait: false`. Prevents tight LLM polling loops.
   */
  awaitDispatch?: boolean;
  allowWaitOverride?: boolean;
  /** Default workspace applied if the model omits it on create_task / dispatch_task. */
  defaultWorkspace?: string;
  /** Called right after create_task and before request_approval/dispatch_task/message_worker/cancel_task RPCs. */
  onTaskBound?: (taskId: string, runId?: string | null) => void;
  /** Called when cancel_task reports the task cancelled. */
  onTaskCancelled?: (taskId: string) => void;
}

export interface DispatchToolDetails {
  target?: import("@zimo/protocol").ModelTarget;
  fallbackNotice?: string;
  dispatch: DispatchTaskResult;
  result?: ReadResultResult;
}

export interface MessageWorkerToolDetails {
  dispatch: MessageWorkerResult;
  result?: ReadResultResult;
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * Derives a deterministic idempotencyKey from Pi's toolCallId so replaying or
 * recovering the exact same tool call reconciles with Host Gate 1 instead of
 * bypassing deduplication with a fresh random UUID.
 */
export function deriveStableIdempotencyKey(
  prefix: "disp" | "msg",
  taskId: string,
  toolCallId: string | undefined,
  scope: string,
): string {
  const cleanToolCallId = toolCallId?.trim();
  if (!cleanToolCallId) {
    return `${prefix}_${taskId}_${randomUUID()}`;
  }
  const digest = createHash("sha256")
    .update(`${prefix}:${taskId}:${cleanToolCallId}:${scope}`)
    .digest("hex")
    .slice(0, 16);
  return `${prefix}_${taskId}_${digest}`;
}

function boundedOutput(result: ReadResultResult) {
  if (!result.outputText || result.outputText.length <= 1500) return result;
  return { ...result, outputText: result.outputText.slice(0, 1500),
    outputTruncated: true, readFullOutput: "Use read_result with dispatchId for the complete output." };
}

function okResult<T>(
  details: T,
  note?: string,
): AgentToolResult<T> {
  const body = note
    ? `${note}\n\n${JSON.stringify(details)}`
    : JSON.stringify(details);
  return {
    content: [{ type: "text", text: body }],
    details,
    structuredContent: toJsonValue(details),
  };
}

function errorResult(err: unknown): AgentToolResult<JsonValue> {
  if (err instanceof ZimoRpcError) {
    const payload = {
      error: true,
      errorCode: err.errorCode,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
    const jsonPayload = toJsonValue(payload);
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      details: jsonPayload,
      structuredContent: jsonPayload,
      isError: true,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const payload = {
    error: true,
    errorCode: "INTERNAL_ERROR",
    message,
  };
  const jsonPayload = toJsonValue(payload);
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: jsonPayload,
    structuredContent: jsonPayload,
    isError: true,
  };
}

const listWorkersParams = obj({
  refresh: opt(
    bool({
      description:
        "If true, re-probe local worker CLIs instead of using cached probe results.",
    }),
  ),
});

const createTaskParams = obj({
  runId: opt(str({ description: "Existing runId to attach this task to." })),
  parentTaskId: opt(str({ description: "Optional parent taskId." })),
  goal: str({
    minLength: 1,
    description: "Clear, concrete task objective.",
  }),
  workspace: str({
    minLength: 1,
    description:
      "Absolute path to an authorized target workspace directory.",
  }),
  constraints: opt(
    arr(str(), {
      description: "Hard constraints the worker must follow.",
    }),
  ),
  acceptance: opt(
    arr(str(), {
      description: "Observable acceptance criteria for verifying completion.",
    }),
  ),
  targetBranch: opt(
    str({
      minLength: 1,
      description:
        "Optional target local branch to pin for isolated Git Worktree delivery (defaults to current branch).",
    }),
  ),
});

const requestApprovalParams = obj({
  taskId: str({ minLength: 1, description: "Task ID whose plan is frozen." }),
  planContent: str({
    minLength: 1,
    description:
      "Complete markdown plan content to freeze as an immutable plan-vN.md artifact.",
  }),
  summary: opt(
    str({
      description: "Short human-readable summary shown in the approval prompt.",
    }),
  ),
  action: opt(
    str({
      description: "Approval action label (default: approve_plan).",
    }),
  ),
  expiresInMs: opt(
    int({
      minimum: 1,
      description: "Optional approval expiry duration in milliseconds.",
    }),
  ),
});

const handoffSchema = obj({
  goal: str({ minLength: 1, description: "Structured goal for the worker." }),
  constraints: opt(arr(str(), { description: "Explicit constraints." })),
  acceptanceCriteria: opt(
    arr(str(), { description: "Verification criteria." }),
  ),
  planVersion: opt(
    int({ minimum: 1, description: "Approved plan version number." }),
  ),
  planSummary: opt(str({ description: "Summary of the approved plan." })),
  artifactRefs: opt(
    arr(str({ minLength: 1 }), {
      description: "Relevant artifact IDs or paths.",
    }),
  ),
  context: opt(str({ description: "Additional handoff context." })),
});

const dispatchTaskParams = obj({
  sessionPolicy: opt(oneOf(["auto", "force_new", "require_resume"] as const, { description: "Session reuse policy" })),
  preferredSessionId: opt(str({ minLength: 1 })),
  deltaPrompt: opt(str({ minLength: 1, description: "Incremental instructions and evidence refs for rework" })),
  idempotencyKey: opt(
    str({
      minLength: 1,
      description:
        "Unique idempotency key for this dispatch attempt. Auto-generated if omitted.",
    }),
  ),
  taskId: str({ minLength: 1, description: "Target taskId." }),
  worker: opt(oneOf(WORKER_NAMES, { description: "CLI for roles without a configured model route." })),
  complexity: opt(oneOf(["simple", "complex"] as const, { description: "Developer task complexity, defaults to complex." })),
  candidate: opt(int({ minimum: 1, description: "1-based position within this route for a specific model and effort. Omit for first available." })),
  role: oneOf(WORKER_ROLES, {
    description: "Worker role for this dispatch.",
  }),
  workspace: str({
    minLength: 1,
    description: "Authorized workspace path.",
  }),
  prompt: opt(
    str({
      minLength: 1,
      description: "Full worker instructions for a new session. On rework prefer deltaPrompt.",
    }),
  ),
  handoff: opt(handoffSchema),
  mode: oneOf(EXECUTION_MODES, {
    description:
      "Execution mode: read-only for planning/research/review, workspace-write for implementation.",
  }),
  useWorktree: opt(
    bool({
      description:
        "Optional: when omitted, workspace-write tasks on valid Git repositories default to isolated managed Git Worktrees. Pass true to require isolation or false to force shared-directory write lock.",
    }),
  ),
  targetBranch: opt(
    str({
      minLength: 1,
      description:
        "Optional target local branch for isolated Git Worktree tasks (defaults to current checked-out branch).",
    }),
  ),
  includeBaselineDrafts: opt(
    bool({
      description:
        "Explicitly capture local drafts into a task-private baseline snapshot (excluded from auto-merge) without modifying the main working tree or index.",
    }),
  ),
  baselineDraftPaths: opt(
    arr(str({ minLength: 1 }), {
      description:
        "Optional subset of repo-relative draft paths to include in the private baseline snapshot.",
    }),
  ),
  dependsOnDrafts: opt(
    bool({
      description:
        "Set true if the task depends on uncommitted local drafts; Host requires baseline confirmation before starting.",
    }),
  ),
  queueOnConflict: opt(
    bool({
      description:
        "Opt-in: enqueue this dispatch in Host's priority scheduler instead of failing with WORKSPACE_WRITE_CONFLICT when another write holds the workspace.",
    }),
  ),
  priority: opt(
    int({
      minimum: -1000,
      maximum: 1000,
      description:
        "Optional scheduling priority (-1000 to 1000; higher values dispatch earlier when queued; default 0).",
    }),
  ),
  dependsOn: opt(
    arr(str({ minLength: 1 }), {
      description:
        "Optional taskIds that must reach DONE before this dispatch launches.",
    }),
  ),
  approvalId: opt(
    str({
      minLength: 1,
      description:
        "Approved approvalId required by Host for workspace-write dispatches on planned tasks.",
    }),
  ),
  planVersion: opt(
    int({
      minimum: 1,
      description: "Frozen plan version matching approvalId.",
    }),
  ),
  requireApproval: opt(
    bool({
      description: "Explicitly enforce approval gate for this dispatch.",
    }),
  ),
  timeoutMs: opt(
    int({
      minimum: 1,
      description: "Execution timeout in milliseconds (default 600000).",
    }),
  ),
  wait: opt(
    bool({
      description:
        "Wait for worker completion via Host events (default true in zimo run, disabled in 1-on-1 chat).",
    }),
  ),
});

const queryTaskParams = obj({
  taskId: opt(str({ minLength: 1, description: "Specific taskId to query." })),
  runId: opt(str({ minLength: 1, description: "Filter tasks by runId." })),
  limit: opt(
    int({
      minimum: 1,
      maximum: 200,
      description: "Maximum tasks to return when listing.",
    }),
  ),
});

const messageWorkerParams = obj({
  idempotencyKey: opt(
    str({
      minLength: 1,
      description: "Unique idempotency key. Auto-generated if omitted.",
    }),
  ),
  taskId: str({ minLength: 1, description: "Task ID." }),
  sessionId: str({
    minLength: 1,
    description: "Existing Host sessionId with a resumable nativeSessionId.",
  }),
  prompt: str({
    minLength: 1,
    description: "Follow-up message to send to the existing worker session.",
  }),
  mode: opt(oneOf(EXECUTION_MODES, { description: "Optional mode override." })),
  approvalId: opt(str({ minLength: 1 })),
  planVersion: opt(int({ minimum: 1 })),
  timeoutMs: opt(int({ minimum: 1 })),
  wait: opt(
    bool({
      description:
        "Wait for worker completion via Host events (default true in zimo run, disabled in 1-on-1 chat).",
    }),
  ),
});

const cancelTaskParams = obj({
  taskId: str({ minLength: 1, description: "Task ID to cancel." }),
  dispatchId: opt(
    str({ minLength: 1, description: "Optional specific dispatchId to cancel." }),
  ),
  gracePeriodMs: opt(
    int({
      minimum: 0,
      description: "Grace period before force-killing worker process tree.",
    }),
  ),
  reason: opt(str({ description: "Human-readable cancellation reason." })),
});

const readResultParams = obj({
  taskId: opt(
    str({
      minLength: 1,
      description: "Task ID to read latest execution result for.",
    }),
  ),
  dispatchId: opt(
    str({
      minLength: 1,
      description: "Specific dispatchId to read structured result and artifact refs for.",
    }),
  ),
});

const RECALL_METHODS = [
  "memory_search", "memory_read", "memory_get_brief", "memory_query_sql",
] as const;

function recallTools(client: HostRpcClient): AgentTool<any>[] {
  const context = { workspace: opt(str()), runId: opt(str()), taskId: opt(str()) };
  const filters = { ...context, worker: opt(oneOf(WORKER_NAMES)), limit: opt(int()) };
  const scope = { scopeType: opt(oneOf(MemoryScopeTypeSchema.options)), scopeId: opt(str()) };

  function recall<T>(
    name: typeof RECALL_METHODS[number],
    description: string,
    parameters: AgentTool<any>["parameters"],
    run: (input: unknown) => Promise<T>,
  ): AgentTool<any> {
    return {
      name, label: name, description, parameters,
      execute: async (_, params) => {
        try {
          return okResult(await run({ ...params, schemaVersion: SCHEMA_VERSION }));
        } catch (err) {
          return errorResult(err);
        }
      },
    };
  }

  return [
    recall("memory_search", "Search L1 notes and L2 logs for decisions and source IDs.", obj({
      ...filters, query: str(), layer: opt(oneOf(["all", "l1", "l2"])),
      kinds: opt(arr(oneOf(MemoryEntryKindSchema.options))),
      categories: opt(arr(oneOf(MemoryNoteCategorySchema.options))),
      status: opt(oneOf(MemoryNoteStatusSchema.options)), since: opt(str()),
    }), p => client.memorySearch(RPC_METHOD_SCHEMAS.memory_search.params.parse(p))),
    recall("memory_read", "Read verbatim L2 entries by ID or sequence range.", obj({
      ...filters, entryId: opt(str()), entryIds: opt(arr(str())), dispatchId: opt(str()),
      sessionId: opt(str()), kind: opt(oneOf(MemoryEntryKindSchema.options)),
      fromSeq: opt(int()), toSeq: opt(int()), order: opt(oneOf(["asc", "desc"])), maxChars: opt(int()),
    }), p => client.memoryRead(RPC_METHOD_SCHEMAS.memory_read.params.parse(p))),
    recall("memory_get_brief", "Recall L0 context. Supply scopeId for non-global scopes.", obj({
      ...context, ...scope, maxChars: opt(int()), includeGlobalRules: opt(bool()), includeRecentEntries: opt(bool()),
    }), p => client.memoryGetBrief(RPC_METHOD_SCHEMAS.memory_get_brief.params.parse(p))),
    recall("memory_query_sql", "Run one read-only SELECT over memory_entries, memory_notes or memory_profiles.", obj({
      sql: str(), params: opt(arr(union([str(), num(), nul()]))),
      maxRows: opt(int()), timeoutMs: opt(int()),
    }), p => client.memoryQuerySql(RPC_METHOD_SCHEMAS.memory_query_sql.params.parse(p))),
  ];
}

/**
 * Builds eight orchestration tools plus optional read-only memory recall.
 * NEVER exposes `decide_approval` or any direct shell / file-write capability.
 */
export function buildRunnerTools(
  client: HostRpcClient,
  options: BuildRunnerToolsOptions = {},
): AgentTool<any>[] {
  const resolveWait = (wait?: boolean) =>
    (options.allowWaitOverride === false ? undefined : wait) ?? (options.awaitDispatch !== false);

  const listWorkersTool: AgentTool<typeof listWorkersParams, ListWorkersResult | JsonValue> = {
    name: "list_workers",
    label: "List Workers",
    description:
      "Inspect local worker CLIs (agy, codex, claude, grok), their availability, version, auth status, supported roles, transport, and resume capability. Always call this before routing work.",
    parameters: listWorkersParams,
    execute: async (_toolCallId, params) => {
      try {
        const result = await client.listWorkers(
          params.refresh !== undefined ? { refresh: params.refresh } : {},
        );
        return okResult({ ...result, modelRoutes: options.modelRoutes });
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const createTaskTool: AgentTool<typeof createTaskParams, CreateTaskResult | JsonValue> = {
    name: "create_task",
    label: "Create Task",
    description:
      "Create a tracked task inside an authorized workspace. Host verifies workspace containment against allowedWorkspaces.",
    parameters: createTaskParams,
    execute: async (_toolCallId, params) => {
      try {
        const workspace = params.workspace || options.defaultWorkspace || "";
        const result = await client.createTask({
          ...(params.runId ? { runId: params.runId } : {}),
          ...(params.parentTaskId ? { parentTaskId: params.parentTaskId } : {}),
          goal: params.goal,
          workspace,
          constraints: params.constraints ?? [],
          acceptance: params.acceptance ?? [],
          ...(params.targetBranch ? { targetBranch: params.targetBranch } : {}),
        });
        options.onTaskBound?.(result.taskId, result.runId);
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const requestApprovalTool: AgentTool<
    typeof requestApprovalParams,
    RequestApprovalResult | JsonValue
  > = {
    name: "request_approval",
    label: "Request Approval",
    description:
      "Freeze an immutable plan-vN.md artifact and move the task to WAITING_USER for human CLI approval. After this succeeds, stop and hand back approvalId, planVersion, and planPath to the user; do NOT try to self-approve.",
    parameters: requestApprovalParams,
    execute: async (_toolCallId, params) => {
      try {
        options.onTaskBound?.(params.taskId);
        const result = await client.requestApproval({
          taskId: params.taskId,
          planContent: params.planContent,
          ...(params.summary ? { summary: params.summary } : {}),
          ...(params.action ? { action: params.action } : {}),
          ...(params.expiresInMs !== undefined
            ? { expiresInMs: params.expiresInMs }
            : {}),
        });
        return okResult(
          result,
          `Task ${result.taskId} is now ${result.taskStatus}. Stop and ask the user to run \`zimo approve ${result.approvalId}\` (or \`zimo reject ${result.approvalId}\`).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const dispatchTaskTool: AgentTool<
    typeof dispatchTaskParams,
    DispatchToolDetails | JsonValue
  > = {
    name: "dispatch_task",
    label: "Dispatch Task",
    description:
      "Dispatch by role. Use modelRoutes from list_workers when present. For developer choose simple for bounded routine work, complex for risky or cross-module work. Omit worker for configured routes. Host enforces idempotency, single-active-execution per task, workspace containment, and approval gates for workspace-write dispatches.",
    parameters: dispatchTaskParams,
    execute: async (toolCallId, params, signal) => {
      try {
        const category = params.role === "developer" ? params.complexity ?? "complex" : params.role;
        const selection = options.modelRoutes?.[category] || params.candidate !== undefined
          ? selectWorkerForRole((await client.listWorkers()).workers, params.role, undefined, false,
              { modelRoutes: options.modelRoutes, complexity: params.complexity, candidate: params.candidate })
          : undefined;
        const worker = selection ? selection.worker?.name : params.worker;
        if (!worker) throw new Error(selection?.reason ?? "Specify worker for a role without a configured route");
        options.onTaskBound?.(params.taskId);
        const idempotencyKey =
          params.idempotencyKey ??
          deriveStableIdempotencyKey(
            "disp",
            params.taskId,
            toolCallId,
            `${worker}:${params.role}:${params.mode}` + (selection?.target ? ":" + JSON.stringify(selection.target) : ""),
          );
        const workspace = params.workspace || options.defaultWorkspace || "";
        const dispatch = await client.dispatchTask({
          idempotencyKey,
          taskId: params.taskId,
          worker,
          target: selection?.target,
          role: params.role,
          workspace,
          ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
          sessionPolicy: params.sessionPolicy,
          preferredSessionId: params.preferredSessionId,
          deltaPrompt: params.deltaPrompt,
          ...(params.handoff !== undefined ? { handoff: params.handoff } : {}),
          mode: params.mode,
          ...(params.useWorktree !== undefined
            ? { useWorktree: params.useWorktree }
            : {}),
          ...(params.targetBranch !== undefined
            ? { targetBranch: params.targetBranch }
            : {}),
          ...(params.includeBaselineDrafts !== undefined
            ? { includeBaselineDrafts: params.includeBaselineDrafts }
            : {}),
          ...(params.baselineDraftPaths !== undefined
            ? { baselineDraftPaths: params.baselineDraftPaths }
            : {}),
          ...(params.dependsOnDrafts !== undefined
            ? { dependsOnDrafts: params.dependsOnDrafts }
            : {}),
          ...(params.queueOnConflict !== undefined
            ? { queueOnConflict: params.queueOnConflict }
            : {}),
          ...(params.priority !== undefined
            ? { priority: params.priority }
            : {}),
          ...(params.dependsOn !== undefined
            ? { dependsOn: params.dependsOn }
            : {}),
          ...(params.approvalId ? { approvalId: params.approvalId } : {}),
          ...(params.planVersion !== undefined
            ? { planVersion: params.planVersion }
            : {}),
          ...(params.requireApproval !== undefined
            ? { requireApproval: params.requireApproval }
            : {}),
          ...(params.timeoutMs !== undefined
            ? { timeoutMs: params.timeoutMs }
            : {}),
        });

        const details: DispatchToolDetails = { dispatch, target: selection?.target, fallbackNotice: selection?.reason };
        if (resolveWait(params.wait) && NON_TERMINAL_STATUSES.has(dispatch.status)) {
          const result = await client.waitForDispatch(dispatch.dispatchId, {
            taskId: params.taskId,
            timeoutMs: dispatchWaitMs(params.timeoutMs),
            ...(signal ? { signal } : {}),
          });
          details.result = boundedOutput(result);
        }
        return okResult(details);
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const queryTaskTool: AgentTool<typeof queryTaskParams, QueryTaskResult | JsonValue> = {
    name: "query_task",
    label: "Query Task",
    description:
      "Query task state, executions, approvals, and registered artifacts from Host SQLite.",
    parameters: queryTaskParams,
    execute: async (_toolCallId, params) => {
      try {
        const result = await client.queryTask({
          ...(params.taskId ? { taskId: params.taskId } : {}),
          ...(params.runId ? { runId: params.runId } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const messageWorkerTool: AgentTool<
    typeof messageWorkerParams,
    MessageWorkerToolDetails | JsonValue
  > = {
    name: "message_worker",
    label: "Message Worker",
    description:
      "Send a controlled follow-up message to an existing resumable worker session. Fails with UNSUPPORTED_CAPABILITY if the worker adapter does not support resume.",
    parameters: messageWorkerParams,
    execute: async (toolCallId, params, signal) => {
      try {
        options.onTaskBound?.(params.taskId);
        const idempotencyKey =
          params.idempotencyKey ??
          deriveStableIdempotencyKey(
            "msg",
            params.taskId,
            toolCallId,
            params.sessionId,
          );
        const dispatch = await client.messageWorker({
          idempotencyKey,
          taskId: params.taskId,
          sessionId: params.sessionId,
          prompt: params.prompt,
          ...(params.mode ? { mode: params.mode } : {}),
          ...(params.approvalId ? { approvalId: params.approvalId } : {}),
          ...(params.planVersion !== undefined
            ? { planVersion: params.planVersion }
            : {}),
          ...(params.timeoutMs !== undefined
            ? { timeoutMs: params.timeoutMs }
            : {}),
        });

        const shouldWait =
          resolveWait(params.wait) &&
          NON_TERMINAL_STATUSES.has(dispatch.status);

        if (shouldWait) {
          const result = await client.waitForDispatch(dispatch.dispatchId, {
            taskId: params.taskId,
            timeoutMs: dispatchWaitMs(params.timeoutMs),
            ...(signal ? { signal } : {}),
          });
          return okResult<MessageWorkerToolDetails>({ dispatch, result: boundedOutput(result) });
        }

        return okResult<MessageWorkerToolDetails>({ dispatch });
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const cancelTaskTool: AgentTool<typeof cancelTaskParams, CancelTaskResult | JsonValue> = {
    name: "cancel_task",
    label: "Cancel Task",
    description:
      "Cancel a running task execution and clean up its worker process tree.",
    parameters: cancelTaskParams,
    execute: async (_toolCallId, params) => {
      try {
        options.onTaskBound?.(params.taskId);
        const result = await client.cancelTask({
          taskId: params.taskId,
          ...(params.dispatchId ? { dispatchId: params.dispatchId } : {}),
          ...(params.gracePeriodMs !== undefined
            ? { gracePeriodMs: params.gracePeriodMs }
            : {}),
          ...(params.reason ? { reason: params.reason } : {}),
        });
        if (result.cancelled || result.status === "CANCELLED") {
          options.onTaskCancelled?.(params.taskId);
        }
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const readResultTool: AgentTool<typeof readResultParams, ReadResultResult | JsonValue> = {
    name: "read_result",
    label: "Read Result",
    description:
      "Read structured execution summary, outcome, outputText, artifact references, and honest usage telemetry for a dispatchId or taskId.",
    parameters: readResultParams,
    execute: async (_toolCallId, params) => {
      try {
        const result = await client.readResult({
          ...(params.taskId ? { taskId: params.taskId } : {}),
          ...(params.dispatchId ? { dispatchId: params.dispatchId } : {}),
        });
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  };

  const tools: AgentTool<any>[] = [
    listWorkersTool,
    createTaskTool,
    requestApprovalTool,
    dispatchTaskTool,
    queryTaskTool,
    messageWorkerTool,
    cancelTaskTool,
    readResultTool,
  ];

  if (options.enableMemoryTools === true) tools.push(...recallTools(client));
  if (options.extraTools && options.extraTools.length > 0) {
    tools.push(...options.extraTools);
  }
  assertRunnerToolBoundary(tools, options);
  return tools;
}

export function assertRunnerToolBoundary(
  tools: readonly AgentTool<any>[],
  options?: Pick<BuildRunnerToolsOptions, "enableMemoryTools" | "extraTools">,
): void {
  const actualNames = tools.map((tool) => tool.name);
  const expectedSet = new Set<string>(RUNNER_TOOL_METHODS);
  if (options?.enableMemoryTools === true) {
    for (const name of RECALL_METHODS) expectedSet.add(name);
  }
  const forbiddenSet = new Set<string>(CLI_ONLY_RPC_METHODS);

  if (options?.extraTools && options.extraTools.length > 0) {
    for (const extTool of options.extraTools) {
      if (forbiddenSet.has(extTool.name)) {
        throw new Error(
          `Security boundary violation: CLI-only RPC method "${extTool.name}" MUST NOT be registered as an extension tool`,
        );
      }
      if (expectedSet.has(extTool.name)) {
        throw new Error(
          `Security boundary violation: extension tool "${extTool.name}" collides with a built-in tool`,
        );
      }
      expectedSet.add(extTool.name);
    }
  }

  for (const name of actualNames) {
    if (forbiddenSet.has(name)) {
      throw new Error(
        `Security boundary violation: CLI-only RPC method "${name}" MUST NOT be registered as a Pi Runner tool`,
      );
    }
    if (!expectedSet.has(name)) {
      throw new Error(
        `Security boundary violation: unauthorized tool "${name}" is outside the allowed tool set`,
      );
    }
  }

  const actualSet = new Set(actualNames);
  if (actualSet.size !== expectedSet.size || actualNames.length !== expectedSet.size) {
    const missing = [...expectedSet].filter((method) => !actualSet.has(method));
    throw new Error(
      `Runner tool set mismatch: expected exactly [${[...expectedSet].join(", ")}], missing=[${missing.join(", ")}]`,
    );
  }
}

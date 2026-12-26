import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type JsonObject,
  type Model,
  type TextContent,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage as PiUsage,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_DISPATCH_TIMEOUT_MS,
  type CreateTaskResult,
  type ExecutionMode,
  type ReadResultResult,
  type RequestApprovalResult,
  type WorkerName,
  type WorkerProbeResult,
  type WorkerRole,
} from "@zimo/protocol";
import {
  DEFAULT_WAIT_GRACE_BUFFER_MS,
  type HostRpcClient,
} from "../rpc/host-client.js";

export const DEFAULT_ROLE_ROUTING: Readonly<
  Record<WorkerRole, readonly WorkerName[]>
> = {
  planner: ["agy", "claude"],
  developer: ["codex", "claude"],
  reviewer: ["claude", "agy"],
  researcher: ["grok", "agy"],
};

export interface WorkerSelectionResult {
  worker: WorkerProbeResult | null;
  fallbackUsed: boolean;
  reason?: string;
}

export function selectWorkerForRole(
  workers: readonly WorkerProbeResult[],
  role: WorkerRole,
  preferredWorker?: WorkerName,
  strictPreferred = false,
): WorkerSelectionResult {
  const byName = new Map<WorkerName, WorkerProbeResult>();
  for (const worker of workers) {
    byName.set(worker.name, worker);
  }

  if (preferredWorker) {
    const chosen = byName.get(preferredWorker);
    if (chosen && chosen.available && chosen.authStatus !== "unauthenticated") {
      return { worker: chosen, fallbackUsed: false };
    }
    if (strictPreferred) {
      const detail = chosen
        ? `available=${String(chosen.available)}, authStatus=${chosen.authStatus}${chosen.reason ? ` (${chosen.reason})` : ""}`
        : "not reported by host";
      return {
        worker: null,
        fallbackUsed: false,
        reason: `Requested worker "${preferredWorker}" is unavailable: ${detail}`,
      };
    }
  }

  const candidates = DEFAULT_ROLE_ROUTING[role];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidateName = candidates[i]!;
    const candidate = byName.get(candidateName);
    if (
      candidate &&
      candidate.available &&
      candidate.authStatus !== "unauthenticated"
    ) {
      const isPreferred = preferredWorker
        ? candidateName === preferredWorker
        : i === 0;
      return {
        worker: candidate,
        fallbackUsed: !isPreferred,
        ...(!isPreferred
          ? {
              reason: `Preferred worker "${preferredWorker ?? candidates[0]!}" unavailable; fell back to "${candidateName}"`,
            }
          : {}),
      };
    }
  }

  const summary = workers
    .map(
      (w) =>
        `${w.name}(available=${String(w.available)}, auth=${w.authStatus}${w.reason ? `, ${w.reason}` : ""})`,
    )
    .join("; ");
  return {
    worker: null,
    fallbackUsed: false,
    reason: `No available worker for role "${role}". Probed: ${summary || "none"}`,
  };
}

export interface DirectRunOptions {
  prompt?: string;
  workspace: string;
  runId?: string;
  worker?: WorkerName;
  role?: WorkerRole;
  workflow?: "plan-then-code" | "single";
  noPlan?: boolean;
  mode?: ExecutionMode;
  constraints?: string[];
  acceptance?: string[];
  timeoutMs?: number;
  continueTaskId?: string;
  approvalId?: string;
}

export interface DirectRunResult {
  workflow: "plan-then-code" | "single" | "continue-approved";
  runId: string;
  taskId: string;
  status: string;
  workerUsed: WorkerName | null;
  roleUsed: WorkerRole | null;
  fallbackNotice?: string;
  approval?: RequestApprovalResult;
  planSummary?: string;
  planResult?: ReadResultResult;
  executionResult?: ReadResultResult;
  error?: string;
}

function summarizePlanText(planText: string): string {
  const lines = planText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return "Frozen plan ready for approval.";
  }
  const preview = lines.slice(0, 4).join(" ");
  return preview.length > 240 ? `${preview.slice(0, 237)}...` : preview;
}

function defaultModeForRole(role: WorkerRole): ExecutionMode {
  return role === "developer" ? "workspace-write" : "read-only";
}

/**
 * Deterministic direct orchestrator that drives Host stdio RPCs without
 * requiring an external Runner LLM API key. Supports single bounded tasks and
 * optional review of a frozen plan via explicit --workflow plan-then-code.
 */
export async function runDirectTask(
  client: HostRpcClient,
  options: DirectRunOptions,
): Promise<DirectRunResult> {
  // Phase 2: Resume an approved task into developer execution
  if (options.continueTaskId) {
    return await continueApprovedDirectTask(client, options);
  }

  const prompt = options.prompt?.trim();
  if (!prompt) {
    throw new Error("A non-empty prompt is required unless --continue-task is provided.");
  }

  const { workers } = await client.listWorkers();

  const shouldPlanThenCode =
    options.workflow === "plan-then-code" ||
    (!options.noPlan &&
      options.workflow !== "single" &&
      !options.worker &&
      (!options.role || options.role === "developer"));

  if (shouldPlanThenCode) {
    return await runPlanThenCodePhase1(client, workers, options, prompt);
  }

  return dispatchDirect(client, workers, options, prompt);
}

async function dispatchDirect(
  client: HostRpcClient,
  workers: readonly WorkerProbeResult[],
  options: DirectRunOptions,
  prompt: string,
  planned?: CreateTaskResult,
): Promise<DirectRunResult> {
  const role: WorkerRole =
    options.role ?? inferRoleFromWorker(options.worker) ?? "developer";
  const selection = selectWorkerForRole(
    workers,
    role,
    options.worker,
    Boolean(options.worker),
  );

  if (!selection.worker) {
    return {
      workflow: "single",
      runId: options.runId ?? "",
      taskId: "",
      status: "FAILED",
      workerUsed: null,
      roleUsed: role,
      error: selection.reason ?? `No available worker for role "${role}"`,
    };
  }

  const created = planned ?? await client.createTask({
    ...(options.runId ? { runId: options.runId } : {}),
    goal: prompt,
    workspace: options.workspace,
    constraints: options.constraints ?? [],
    acceptance: options.acceptance ?? [],
  });

  const mode: ExecutionMode = options.mode ?? defaultModeForRole(role);
  const dispatch = await client.dispatchTask({
    idempotencyKey: `direct_${created.taskId}_${selection.worker.name}_${randomUUID()}`,
    taskId: created.taskId,
    worker: selection.worker.name,
    role,
    workspace: created.workspace,
    prompt,
    mode,
    ...(options.approvalId ? { approvalId: options.approvalId } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  const result = await client.waitForDispatch(dispatch.dispatchId, {
    taskId: created.taskId,
    timeoutMs: (options.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS) + DEFAULT_WAIT_GRACE_BUFFER_MS,
  });

  return {
    workflow: "single",
    runId: created.runId,
    taskId: created.taskId,
    status: result.status,
    workerUsed: selection.worker.name,
    roleUsed: role,
    ...(selection.fallbackUsed && selection.reason
      ? { fallbackNotice: selection.reason }
      : {}),
    executionResult: result,
    ...(result.errorMessage ? { error: result.errorMessage } : {}),
  };
}

async function runPlanThenCodePhase1(
  client: HostRpcClient,
  workers: readonly WorkerProbeResult[],
  options: DirectRunOptions,
  prompt: string,
): Promise<DirectRunResult> {
  const selection = selectWorkerForRole(
    workers,
    "planner",
    options.worker,
    Boolean(options.worker),
  );

  if (!selection.worker) {
    return {
      workflow: "plan-then-code",
      runId: options.runId ?? "",
      taskId: "",
      status: "FAILED",
      workerUsed: null,
      roleUsed: "planner",
      error: selection.reason ?? "No available planner worker",
    };
  }

  const created = await client.createTask({
    ...(options.runId ? { runId: options.runId } : {}),
    goal: prompt,
    workspace: options.workspace,
    constraints: options.constraints ?? [
      "Do not push to git remote or merge to main branch",
      "Stay strictly inside the authorized workspace",
    ],
    acceptance: options.acceptance ?? [
      "Produce an actionable, concrete implementation plan",
      "Include verification steps and tests",
    ],
  });

  const plannerPrompt = [
    "Produce a concise, actionable Markdown engineering plan for the following goal.",
    "Do NOT edit repository files in this planning phase.",
    "",
    `Goal: ${prompt}`,
    ...(options.constraints?.length
      ? ["", "Constraints:", ...options.constraints.map((c) => `- ${c}`)]
      : []),
    ...(options.acceptance?.length
      ? [
          "",
          "Acceptance Criteria:",
          ...options.acceptance.map((a) => `- ${a}`),
        ]
      : []),
  ].join("\n");

  const dispatch = await client.dispatchTask({
    idempotencyKey: `plan_${created.taskId}_${selection.worker.name}_${randomUUID()}`,
    taskId: created.taskId,
    worker: selection.worker.name,
    role: "planner",
    workspace: created.workspace,
    prompt: plannerPrompt,
    mode: "read-only",
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  const planResult = await client.waitForDispatch(dispatch.dispatchId, {
    taskId: created.taskId,
    timeoutMs: (options.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS) + DEFAULT_WAIT_GRACE_BUFFER_MS,
  });

  if (planResult.status !== "SUCCEEDED") {
    return {
      workflow: "plan-then-code",
      runId: created.runId,
      taskId: created.taskId,
      status: planResult.status,
      workerUsed: selection.worker.name,
      roleUsed: "planner",
      ...(selection.fallbackUsed && selection.reason
        ? { fallbackNotice: selection.reason }
        : {}),
      planResult,
      error:
        planResult.errorMessage ??
        `Planner execution ended with status ${planResult.status}`,
    };
  }

  const planContent =
    planResult.outputText?.trim() ||
    planResult.summary?.trim() ||
    `# Plan for ${prompt}\n\n(Planner returned empty text; review output artifact.)`;
  const planSummary = summarizePlanText(planContent);

  if (options.workflow !== "plan-then-code") {
    if (!planResult.outputText?.trim() && !planResult.summary?.trim()) {
      return {
        workflow: "plan-then-code", runId: created.runId, taskId: created.taskId,
        status: "FAILED", workerUsed: selection.worker.name, roleUsed: "planner",
        planResult, error: "Planner returned no plan.",
      };
    }
    const execution = await dispatchDirect(client, workers, options,
      [prompt, "", "Implement and verify the following plan:", planContent].join("\n"), created);
    return { ...execution, workflow: "plan-then-code", runId: created.runId,
      taskId: created.taskId, planResult, planSummary };
  }

  const approval = await client.requestApproval({
    taskId: created.taskId,
    planContent,
    summary: planSummary,
    action: "approve_plan",
  });

  return {
    workflow: "plan-then-code",
    runId: created.runId,
    taskId: created.taskId,
    status: approval.taskStatus,
    workerUsed: selection.worker.name,
    roleUsed: "planner",
    ...(selection.fallbackUsed && selection.reason
      ? { fallbackNotice: selection.reason }
      : {}),
    approval,
    planSummary,
    planResult,
  };
}

async function continueApprovedDirectTask(
  client: HostRpcClient,
  options: DirectRunOptions,
): Promise<DirectRunResult> {
  const taskId = options.continueTaskId!;
  const queried = await client.queryTask({ taskId });
  if (!queried.task) {
    throw new Error(`Task "${taskId}" not found.`);
  }

  const approvalRecord = options.approvalId
    ? queried.approvals.find((a) => a.approvalId === options.approvalId) ??
      queried.latestApproval
    : queried.latestApproval;

  if (!approvalRecord) {
    throw new Error(
      `No approval record found for task "${taskId}". Run planning & approval first.`,
    );
  }

  const approvalId = options.approvalId ?? approvalRecord.approvalId;
  const planVersion = approvalRecord.planVersion;

  const planArtifact = queried.artifacts.find(
    (art) => art.artifactId === approvalRecord.artifactId,
  );
  let planSummary = `Approved plan v${planVersion}`;
  let planBody = "";
  if (planArtifact && fs.existsSync(planArtifact.locator)) {
    try {
      planBody = fs.readFileSync(planArtifact.locator, "utf8");
      planSummary = summarizePlanText(planBody);
    } catch {
      // Keep fallback summary if artifact file cannot be read directly.
    }
  }

  const { workers } = await client.listWorkers();
  const role: WorkerRole = options.role ?? "developer";
  const selection = selectWorkerForRole(
    workers,
    role,
    options.worker,
    Boolean(options.worker),
  );

  if (!selection.worker) {
    return {
      workflow: "continue-approved",
      runId: queried.task.runId,
      taskId: queried.task.taskId,
      status: "FAILED",
      workerUsed: null,
      roleUsed: role,
      error: selection.reason ?? `No available worker for role "${role}"`,
    };
  }

  const dispatch = await client.dispatchTask({
    idempotencyKey: `exec_${queried.task.taskId}_v${planVersion}_${selection.worker.name}_${randomUUID()}`,
    taskId: queried.task.taskId,
    worker: selection.worker.name,
    role,
    workspace: options.workspace || queried.task.workspace,
    mode: options.mode ?? "workspace-write",
    approvalId,
    planVersion,
    requireApproval: true,
    handoff: {
      goal: options.prompt?.trim() || queried.task.goal,
      constraints: queried.task.constraints,
      acceptanceCriteria: queried.task.acceptance,
      planVersion,
      planSummary,
      ...(planArtifact ? { artifactRefs: [planArtifact.artifactId] } : {}),
      ...(planBody ? { context: planBody } : {}),
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  const executionResult = await client.waitForDispatch(dispatch.dispatchId, {
    taskId: queried.task.taskId,
    timeoutMs: (options.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS) + DEFAULT_WAIT_GRACE_BUFFER_MS,
  });

  return {
    workflow: "continue-approved",
    runId: queried.task.runId,
    taskId: queried.task.taskId,
    status: executionResult.status,
    workerUsed: selection.worker.name,
    roleUsed: role,
    ...(selection.fallbackUsed && selection.reason
      ? { fallbackNotice: selection.reason }
      : {}),
    planSummary,
    executionResult,
    ...(executionResult.errorMessage
      ? { error: executionResult.errorMessage }
      : {}),
  };
}

function inferRoleFromWorker(
  worker: WorkerName | undefined,
): WorkerRole | undefined {
  switch (worker) {
    case "agy":
      return "planner";
    case "codex":
      return "developer";
    case "claude":
      return "reviewer";
    case "grok":
      return "researcher";
    default:
      return undefined;
  }
}

export interface ParallelBranchSpec {
  id: string;
  prompt: string;
  worker?: WorkerName;
  role?: WorkerRole;
  mode?: ExecutionMode;
  workspace?: string;
  goal?: string;
  constraints?: string[];
  acceptance?: string[];
  timeoutMs?: number;
}

export interface ParallelSynthesizeSpec {
  prompt: string;
  worker?: WorkerName;
  role?: WorkerRole;
  mode?: ExecutionMode;
  workspace?: string;
  goal?: string;
  constraints?: string[];
  acceptance?: string[];
  timeoutMs?: number;
  maxBranchChars?: number;
}

export interface ParallelDirectRunOptions {
  workspace: string;
  runId?: string;
  goal?: string;
  branches: readonly ParallelBranchSpec[];
  synthesize?: ParallelSynthesizeSpec;
  timeoutMs?: number;
  maxConcurrency?: number;
  requireAllBranches?: boolean;
}

export interface ParallelBranchResult {
  id: string;
  taskId: string;
  dispatchId: string | null;
  workerUsed: WorkerName | null;
  roleUsed: WorkerRole;
  mode: ExecutionMode;
  status: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  executionResult?: ReadResultResult;
  error?: string;
}

export interface ParallelDirectRunResult {
  workflow: "parallel";
  runId: string;
  status: "SUCCEEDED" | "FAILED" | "PARTIAL";
  parallelWallClockMs: number;
  sumBranchDurationMs: number;
  branches: ParallelBranchResult[];
  synthesis?: ParallelBranchResult;
  error?: string;
}

function buildSynthesisPrompt(
  spec: ParallelSynthesizeSpec,
  branches: readonly ParallelBranchResult[],
): string {
  const maxChars = spec.maxBranchChars ?? 14_000;
  const sections = branches.map((b) => {
    const raw = b.executionResult?.outputText ?? "";
    const text =
      raw.length > maxChars
        ? `${raw.slice(0, maxChars)}\n\n[truncated at ${maxChars} chars; full output length ${raw.length}]`
        : raw;
    return [
      `### Branch \`${b.id}\` (${b.workerUsed ?? "none"} / ${b.roleUsed} / ${b.status})`,
      `- taskId: ${b.taskId || "(none)"}`,
      `- dispatchId: ${b.dispatchId ?? "(none)"}`,
      `- durationMs: ${b.durationMs}`,
      ...(b.error ? [`- error: ${b.error}`] : []),
      "",
      text || "(empty output)",
    ].join("\n");
  });

  return [spec.prompt.trim(), "", "---", "", ...sections].join("\n");
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number | undefined,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (
    !maxConcurrency ||
    maxConcurrency <= 0 ||
    maxConcurrency >= items.length
  ) {
    return await Promise.all(items.map((item, idx) => fn(item, idx)));
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(maxConcurrency, items.length));

  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) {
        return;
      }
      results[idx] = await fn(items[idx]!, idx);
    }
  });

  await Promise.all(runners);
  return results;
}

/**
 * Runs multiple independent branch tasks concurrently under a single shared `runId`,
 * then optionally dispatches a synthesis task receiving all branch outputs.
 */
export async function runParallelDirectWorkflow(
  client: HostRpcClient,
  options: ParallelDirectRunOptions,
): Promise<ParallelDirectRunResult> {
  if (!options.branches || options.branches.length === 0) {
    throw new Error("Parallel workflow requires at least one branch.");
  }

  const { workers } = await client.listWorkers();
  const runId = options.runId ?? `run_${randomUUID().replace(/-/g, "")}`;

  // Ensure worker selection is resolved upfront before launching tasks.
  const preparedBranches = options.branches.map((branch) => {
    const role: WorkerRole =
      branch.role ?? inferRoleFromWorker(branch.worker) ?? "researcher";
    const mode: ExecutionMode = branch.mode ?? defaultModeForRole(role);
    const selection = selectWorkerForRole(
      workers,
      role,
      branch.worker,
      Boolean(branch.worker),
    );
    return { branch, role, mode, selection };
  });

  const wallStartMs = Date.now();
  const branches = await runWithConcurrency(
    preparedBranches,
    options.maxConcurrency,
    async ({ branch, role, mode, selection }): Promise<ParallelBranchResult> => {
      const branchStartMs = Date.now();
      const startedAt = new Date(branchStartMs).toISOString();

      if (!selection.worker) {
        const endedAt = new Date().toISOString();
        return {
          id: branch.id,
          taskId: "",
          dispatchId: null,
          workerUsed: null,
          roleUsed: role,
          mode,
          status: "FAILED",
          startedAt,
          endedAt,
          durationMs: Date.now() - branchStartMs,
          error: selection.reason ?? `No available worker for role "${role}"`,
        };
      }

      try {
        const workspace = branch.workspace ?? options.workspace;
        const created = await client.createTask({
          runId,
          goal: branch.goal ?? branch.prompt,
          workspace,
          constraints: branch.constraints ?? [],
          acceptance: branch.acceptance ?? [],
        });

        const timeoutMs = branch.timeoutMs ?? options.timeoutMs;
        const dispatch = await client.dispatchTask({
          idempotencyKey: `par_${created.taskId}_${branch.id}_${selection.worker.name}_${randomUUID()}`,
          taskId: created.taskId,
          worker: selection.worker.name,
          role,
          workspace: created.workspace,
          prompt: branch.prompt,
          mode,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });

        const result = await client.waitForDispatch(dispatch.dispatchId, {
          taskId: created.taskId,
          timeoutMs: (timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS) + DEFAULT_WAIT_GRACE_BUFFER_MS,
        });

        const endedAt = new Date().toISOString();
        return {
          id: branch.id,
          taskId: created.taskId,
          dispatchId: result.dispatchId,
          workerUsed: selection.worker.name,
          roleUsed: role,
          mode,
          status: result.status,
          startedAt,
          endedAt,
          durationMs: Date.now() - branchStartMs,
          executionResult: result,
          ...(result.errorMessage ? { error: result.errorMessage } : {}),
        };
      } catch (err) {
        const endedAt = new Date().toISOString();
        return {
          id: branch.id,
          taskId: "",
          dispatchId: null,
          workerUsed: selection.worker.name,
          roleUsed: role,
          mode,
          status: "FAILED",
          startedAt,
          endedAt,
          durationMs: Date.now() - branchStartMs,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );
  const parallelWallClockMs = Date.now() - wallStartMs;
  const sumBranchDurationMs = branches.reduce((acc, b) => acc + b.durationMs, 0);

  const succeededCount = branches.filter((b) => b.status === "SUCCEEDED").length;
  const allSucceeded = succeededCount === branches.length;
  const requireAll = options.requireAllBranches !== false;
  const shouldSynthesize =
    Boolean(options.synthesize) &&
    (requireAll ? allSucceeded : succeededCount > 0);

  let synthesis: ParallelBranchResult | undefined;
  if (shouldSynthesize && options.synthesize) {
    const spec = options.synthesize;
    const role: WorkerRole =
      spec.role ?? inferRoleFromWorker(spec.worker) ?? "planner";
    const mode: ExecutionMode = spec.mode ?? "read-only";
    const selection = selectWorkerForRole(
      workers,
      role,
      spec.worker,
      Boolean(spec.worker),
    );
    const synthStartMs = Date.now();
    const startedAt = new Date(synthStartMs).toISOString();

    if (!selection.worker) {
      synthesis = {
        id: "synthesize",
        taskId: "",
        dispatchId: null,
        workerUsed: null,
        roleUsed: role,
        mode,
        status: "FAILED",
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - synthStartMs,
        error: selection.reason ?? `No available worker for synthesis role "${role}"`,
      };
    } else {
      try {
        const promptText = buildSynthesisPrompt(spec, branches);
        const created = await client.createTask({
          runId,
          goal: spec.goal ?? spec.prompt,
          workspace: spec.workspace ?? options.workspace,
          constraints: spec.constraints ?? [],
          acceptance: spec.acceptance ?? [],
        });
        const timeoutMs = spec.timeoutMs ?? options.timeoutMs;
        const dispatch = await client.dispatchTask({
          idempotencyKey: `syn_${created.taskId}_${selection.worker.name}_${randomUUID()}`,
          taskId: created.taskId,
          worker: selection.worker.name,
          role,
          workspace: created.workspace,
          prompt: promptText,
          mode,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        const result = await client.waitForDispatch(dispatch.dispatchId, {
          taskId: created.taskId,
          timeoutMs: (timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS) + DEFAULT_WAIT_GRACE_BUFFER_MS,
        });
        synthesis = {
          id: "synthesize",
          taskId: created.taskId,
          dispatchId: result.dispatchId,
          workerUsed: selection.worker.name,
          roleUsed: role,
          mode,
          status: result.status,
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - synthStartMs,
          executionResult: result,
          ...(result.errorMessage ? { error: result.errorMessage } : {}),
        };
      } catch (err) {
        synthesis = {
          id: "synthesize",
          taskId: "",
          dispatchId: null,
          workerUsed: selection.worker.name,
          roleUsed: role,
          mode,
          status: "FAILED",
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - synthStartMs,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  let status: "SUCCEEDED" | "FAILED" | "PARTIAL";
  if (allSucceeded && (!synthesis || synthesis.status === "SUCCEEDED")) {
    status = "SUCCEEDED";
  } else if (succeededCount > 0 || synthesis?.status === "SUCCEEDED") {
    status = "PARTIAL";
  } else {
    status = "FAILED";
  }

  const errorParts: string[] = [];
  for (const b of branches) {
    if (b.status !== "SUCCEEDED") {
      errorParts.push(`branch "${b.id}": ${b.error ?? b.status}`);
    }
  }
  if (synthesis && synthesis.status !== "SUCCEEDED") {
    errorParts.push(`synthesize: ${synthesis.error ?? synthesis.status}`);
  }

  return {
    workflow: "parallel",
    runId,
    status,
    parallelWallClockMs,
    sumBranchDurationMs,
    branches,
    ...(synthesis ? { synthesis } : {}),
    ...(errorParts.length > 0 ? { error: errorParts.join("; ") } : {}),
  };
}

// ============================================================================
// Scripted StreamFn helper for deterministic offline Evals & real Pi Agent E2E
// ============================================================================

export interface ScriptedToolCallSpec {
  id?: string;
  name: string;
  arguments: JsonObject;
}

export interface ScriptedAssistantStepResult {
  text?: string;
  toolCalls?: readonly ScriptedToolCallSpec[];
  stopReason?: "stop" | "toolUse" | "error";
  errorMessage?: string;
  usage?: Partial<PiUsage>;
}

export type ScriptedRunnerStep =
  | ScriptedAssistantStepResult
  | ((
      context: TranscriptContext,
      stepIndex: number,
    ) => ScriptedAssistantStepResult | Promise<ScriptedAssistantStepResult>);

const ZERO_PI_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
};

function mergePiUsage(partial?: Partial<PiUsage>): PiUsage {
  if (!partial) {
    return {
      ...ZERO_PI_USAGE,
      cost: { ...ZERO_PI_USAGE.cost },
    };
  }
  const input = partial.input ?? 0;
  const output = partial.output ?? 0;
  const cacheRead = partial.cacheRead ?? 0;
  const cacheWrite = partial.cacheWrite ?? 0;
  const totalTokens =
    partial.totalTokens ?? input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: {
      input: partial.cost?.input ?? 0,
      output: partial.cost?.output ?? 0,
      cacheRead: partial.cost?.cacheRead ?? 0,
      cacheWrite: partial.cost?.cacheWrite ?? 0,
      total: partial.cost?.total ?? 0,
      ...(partial.cost?.totalFromProvider !== undefined
        ? { totalFromProvider: partial.cost.totalFromProvider }
        : {}),
    },
  };
}

/**
 * Helper for dynamic scripted steps to inspect the latest JSON payload returned
 * by a previous tool call in the Pi Agent transcript.
 */
export function getLastToolResultJson<
  T = Record<string, unknown>,
>(context: TranscriptContext, toolName?: string): T | null {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const msg = context.messages[i];
    if (!msg || msg.role !== "toolResult") {
      continue;
    }
    const toolMsg = msg as ToolResultMessage;
    if (toolName && toolMsg.toolName !== toolName) {
      continue;
    }
    if (toolMsg.details && typeof toolMsg.details === "object") {
      return toolMsg.details as T;
    }
    const textBlock = toolMsg.content.find((c) => c.type === "text");
    if (textBlock && textBlock.type === "text") {
      const start = textBlock.text.indexOf("{");
      if (start >= 0) {
        try {
          return JSON.parse(textBlock.text.slice(start)) as T;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Builds a deterministic `@earendil-works/pi-agent-core` `StreamFn` from an
 * ordered sequence of scripted steps. Drives the REAL `Agent` loop, real
 * `@earendil-works/pi-schema` argument validation, and real Host stdio tool
 * calls without needing an external LLM API key.
 */
export function createScriptedRunnerStreamFn(
  steps: readonly ScriptedRunnerStep[],
): StreamFn {
  let cursor = 0;

  return (model: Model<Api>, context: TranscriptContext, options) => {
    const stream = createAssistantMessageEventStream();
    const stepIndex = cursor;
    cursor += 1;

    void (async () => {
      try {
        const step = steps[stepIndex];
        const spec: ScriptedAssistantStepResult =
          step === undefined
            ? { text: "Scripted runner completed.", stopReason: "stop" }
            : typeof step === "function"
              ? await step(context, stepIndex)
              : step;

        if (options?.signal?.aborted) {
          const abortedMsg: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: mergePiUsage(),
            stopReason: "aborted",
            errorMessage: "Request was aborted",
            timestamp: Date.now(),
          };
          stream.push({ type: "error", reason: "aborted", error: abortedMsg });
          stream.end(abortedMsg);
          return;
        }

        const content: (TextContent | ToolCall)[] = [];
        if (spec.text !== undefined && spec.text.length > 0) {
          content.push({ type: "text", text: spec.text });
        }
        const toolCalls = spec.toolCalls ?? [];
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i]!;
          content.push({
            type: "toolCall",
            id: tc.id ?? `scripted_call_${stepIndex}_${i}`,
            name: tc.name,
            arguments: tc.arguments,
          });
        }

        const stopReason =
          spec.stopReason ?? (toolCalls.length > 0 ? "toolUse" : "stop");

        const finalMessage: AssistantMessage = {
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: mergePiUsage(spec.usage),
          stopReason,
          ...(spec.errorMessage ? { errorMessage: spec.errorMessage } : {}),
          timestamp: Date.now(),
        };

        const partial: AssistantMessage = {
          ...finalMessage,
          content: [],
          stopReason: "pending",
        };

        stream.push({ type: "start", partial: { ...partial } });

        for (let i = 0; i < content.length; i += 1) {
          const block = content[i]!;
          if (block.type === "text") {
            partial.content = [...partial.content, { type: "text", text: "" }];
            stream.push({
              type: "text_start",
              contentIndex: i,
              partial: { ...partial },
            });
            partial.content[i] = { type: "text", text: block.text };
            stream.push({
              type: "text_delta",
              contentIndex: i,
              delta: block.text,
              partial: { ...partial },
            });
            stream.push({
              type: "text_end",
              contentIndex: i,
              content: block.text,
              partial: { ...partial },
            });
          } else {
            partial.content = [
              ...partial.content,
              { type: "toolCall", id: block.id, name: block.name, arguments: {} },
            ];
            stream.push({
              type: "toolcall_start",
              contentIndex: i,
              partial: { ...partial },
            });
            const argJson = JSON.stringify(block.arguments);
            partial.content[i] = {
              type: "toolCall",
              id: block.id,
              name: block.name,
              arguments: block.arguments,
            };
            stream.push({
              type: "toolcall_delta",
              contentIndex: i,
              delta: argJson,
              partial: { ...partial },
            });
            stream.push({
              type: "toolcall_end",
              contentIndex: i,
              toolCall: block,
              partial: { ...partial },
            });
          }
        }

        if (stopReason === "error") {
          stream.push({ type: "error", reason: "error", error: finalMessage });
          stream.end(finalMessage);
          return;
        }

        stream.push({
          type: "done",
          reason: stopReason,
          message: finalMessage,
        });
        stream.end(finalMessage);
      } catch (err) {
        const errorMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: mergePiUsage(),
          stopReason: "error",
          errorMessage: err instanceof Error ? err.message : String(err),
          timestamp: Date.now(),
        };
        stream.push({ type: "error", reason: "error", error: errorMsg });
        stream.end(errorMsg);
      }
    })();

    return stream;
  };
}

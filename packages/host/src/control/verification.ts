import { spawnSync } from "node:child_process";

export interface ReworkFeedbackCheckInput {
  feedbackDispatchId: string | null;
  latestDispatchId: string | null;
  latestDispatchStatus?: string | null;
  taskStatus: string | null;
  expectedOwnerConversationId?: string | null;
  currentOwnerConversationId?: string | null;
}

export interface ReworkFeedbackCheckResult {
  stale: boolean;
  reason:
    | "task_cancelled"
    | "task_done"
    | "already_fixed"
    | "superseded_dispatch"
    | "owner_changed"
    | null;
}

/**
 * Pure staleness guard inspired by ComposioHQ/agent-orchestrator `QueuedNudgeStale`.
 * Drops outdated rework prompts when a task is already cancelled/done, a newer
 * execution fixed/superseded the old attempt, or session ownership changed.
 */
export function evaluateReworkFeedback(
  input: ReworkFeedbackCheckInput,
): ReworkFeedbackCheckResult {
  if (
    input.expectedOwnerConversationId &&
    input.currentOwnerConversationId &&
    input.expectedOwnerConversationId !== input.currentOwnerConversationId
  ) {
    return { stale: true, reason: "owner_changed" };
  }
  const taskStatus = input.taskStatus?.toUpperCase() ?? null;
  if (taskStatus === "CANCELLED") {
    return { stale: true, reason: "task_cancelled" };
  }
  if (taskStatus === "DONE") {
    return { stale: true, reason: "task_done" };
  }
  if (
    input.feedbackDispatchId &&
    input.latestDispatchId &&
    input.feedbackDispatchId !== input.latestDispatchId
  ) {
    const latestStatus = input.latestDispatchStatus?.toUpperCase() ?? null;
    if (latestStatus === "SUCCEEDED") {
      return { stale: true, reason: "already_fixed" };
    }
    return { stale: true, reason: "superseded_dispatch" };
  }
  return { stale: false, reason: null };
}

export interface WorkspaceBaselineSnapshot {
  gitChecked: boolean;
  preExistingPaths: string[];
}

export function captureWorkspaceBaseline(
  workspaceDir: string,
): WorkspaceBaselineSnapshot {
  try {
    const res = spawnSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
      { cwd: workspaceDir, encoding: "utf8", timeout: 5_000, windowsHide: true },
    );
    if (res.status !== 0) {
      return { gitChecked: false, preExistingPaths: [] };
    }
    const paths: string[] = [];
    for (const line of (res.stdout ?? "").split(/\r?\n/)) {
      if (line.length < 4) continue;
      const body = line.slice(3).trim();
      const arrow = body.indexOf(" -> ");
      paths.push((arrow >= 0 ? body.slice(arrow + 4) : body).replaceAll("\\", "/"));
    }
    return { gitChecked: true, preExistingPaths: [...new Set(paths)].sort() };
  } catch {
    return { gitChecked: false, preExistingPaths: [] };
  }
}

export function computeBaselineDeltaPaths(
  baseline: WorkspaceBaselineSnapshot,
  currentChangedPaths: readonly string[],
  currentUntrackedPaths: readonly string[],
): string[] {
  const preExisting = new Set(baseline.preExistingPaths);
  const all = new Set(
    [...currentChangedPaths, ...currentUntrackedPaths].map((p) => p.replaceAll("\\", "/")),
  );
  return [...all].filter((p) => !preExisting.has(p)).sort();
}

import type { ExecutionMode, TaskStatus, WorkerName } from "@zimo/protocol";
import type { WorkspaceGuard } from "./workspace-guard.js";

export interface QueuedTask {
  taskId: string;
  runId: string;
  /** Higher value = dispatched earlier. */
  priority: number;
  createdAt: string;
  dependsOn: string[];
  workspace: string;
  worktreePath?: string | null;
  mode: ExecutionMode;
  worker: WorkerName;
  status: "queued" | "dispatched" | "cancelled" | "blocked";
  blockedReason?: string | null;
}

export interface DispatchCapacityState {
  maxConcurrent: number;
  activeExecutions: ReadonlyArray<{
    taskId: string;
    workspace: string;
    mode: ExecutionMode;
  }>;
  taskStatuses: ReadonlyMap<string, TaskStatus> | Readonly<Record<string, TaskStatus>>;
  workspaceGuard?: WorkspaceGuard;
}

function getStatus(
  map: DispatchCapacityState["taskStatuses"],
  taskId: string,
): TaskStatus | undefined {
  if (map instanceof Map) {
    return map.get(taskId);
  }
  return (map as Readonly<Record<string, TaskStatus>>)[taskId];
}

function pathsConflict(
  a: string,
  b: string,
  guard?: WorkspaceGuard,
): boolean {
  if (guard) {
    return guard.overlaps(a, b);
  }
  const norm = (p: string) => {
    const r = p.replaceAll("\\", "/").replace(/\/+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Deterministic ordering inspired by OpenAI Symphony:
 * priority DESC -> createdAt ASC -> taskId ASC.
 */
export function sortReadyQueue(entries: readonly QueuedTask[]): QueuedTask[] {
  return [...entries].sort((a, b) => {
    if (a.priority !== b.priority) {
      return b.priority - a.priority;
    }
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return ta - tb;
    }
    return a.taskId.localeCompare(b.taskId);
  });
}

export class TaskScheduler {
  private readonly entries = new Map<string, QueuedTask>();

  enqueue(input: Omit<QueuedTask, "status" | "blockedReason">): QueuedTask {
    const entry: QueuedTask = {
      ...input,
      dependsOn: [...input.dependsOn],
      status: "queued",
      blockedReason: null,
    };
    this.entries.set(entry.taskId, entry);
    return entry;
  }

  remove(taskId: string): boolean {
    return this.entries.delete(taskId);
  }

  cancel(taskId: string): boolean {
    const entry = this.entries.get(taskId);
    if (!entry || entry.status === "cancelled" || entry.status === "dispatched") {
      return false;
    }
    entry.status = "cancelled";
    entry.blockedReason = "cancelled";
    return true;
  }

  markDispatched(taskId: string): void {
    const entry = this.entries.get(taskId);
    if (entry) {
      entry.status = "dispatched";
      entry.blockedReason = null;
    }
  }

  list(): QueuedTask[] {
    return sortReadyQueue(Array.from(this.entries.values()));
  }

  /**
   * Selects the next dispatchable tasks honoring priority order, dependency
   * completion, concurrency limits, and workspace write conflict avoidance.
   * Tasks assigned distinct `worktreePath`s may write concurrently for the same repo.
   */
  selectReady(state: DispatchCapacityState): {
    dispatchable: QueuedTask[];
    waiting: Array<{ taskId: string; reason: string }>;
    blocked: Array<{ taskId: string; reason: string }>;
  } {
    const dispatchable: QueuedTask[] = [];
    const waiting: Array<{ taskId: string; reason: string }> = [];
    const blocked: Array<{ taskId: string; reason: string }> = [];

    const activeWrites = state.activeExecutions
      .filter((e) => e.mode === "workspace-write")
      .map((e) => e.workspace);
    let activeCount = state.activeExecutions.length;

    const ordered = sortReadyQueue(
      Array.from(this.entries.values()).filter((e) => e.status === "queued"),
    );

    for (const entry of ordered) {
      const targetDir = entry.worktreePath || entry.workspace;

      let depBlocked: string | null = null;
      let depWaiting: string | null = null;
      for (const depId of entry.dependsOn) {
        const depStatus = getStatus(state.taskStatuses, depId);
        if (
          depStatus === "FAILED" ||
          depStatus === "CANCELLED" ||
          depStatus === "BLOCKED"
        ) {
          depBlocked = `dependency_${depStatus.toLowerCase()}:${depId}`;
          break;
        }
        if (depStatus !== "DONE") {
          depWaiting = `waiting_dependency:${depId}`;
          break;
        }
      }
      if (depBlocked) {
        entry.status = "blocked";
        entry.blockedReason = depBlocked;
        blocked.push({ taskId: entry.taskId, reason: depBlocked });
        continue;
      }
      if (depWaiting) {
        waiting.push({ taskId: entry.taskId, reason: depWaiting });
        continue;
      }
      if (activeCount >= state.maxConcurrent) {
        waiting.push({ taskId: entry.taskId, reason: "capacity_full" });
        continue;
      }
      if (
        entry.mode === "workspace-write" &&
        activeWrites.some((w) => pathsConflict(w, targetDir, state.workspaceGuard))
      ) {
        waiting.push({ taskId: entry.taskId, reason: "workspace_write_conflict" });
        continue;
      }

      dispatchable.push(entry);
      activeCount += 1;
      if (entry.mode === "workspace-write") {
        activeWrites.push(targetDir);
      }
    }

    return { dispatchable, waiting, blocked };
  }
}

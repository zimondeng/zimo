import type { ApprovalRecord, TaskRecord } from "@zimo/protocol";
import { isProcessAlive } from "../adapters/process-utils.js";
import type { ExecutionRecord, HostDatabase } from "../db/sqlite.js";

export interface RecoverySummary {
  /** Executions owned by another still-alive zimo-host PID (must NOT be touched). */
  liveExternalExecutions: ExecutionRecord[];
  /** Executions marked UNKNOWN after Host restart (require explicit verification before retry). */
  unknownExecutions: ExecutionRecord[];
  /** Pending human approvals waiting for a decision. */
  pendingApprovals: ApprovalRecord[];
  /** Approved but unconsumed plans (not auto-dispatched on restart). */
  approvedUnconsumed: ApprovalRecord[];
  /** Tasks explicitly cancelled by user/CLI (must NOT wake or retry). */
  explicitlyCancelledTasks: TaskRecord[];
  /** Tasks stopped due to budget/no-progress or approval rejection. */
  blockedTasks: TaskRecord[];
}

/**
 * Inspects persisted SQLite state after a UI close or Host restart without
 * mutating tasks, retrying writes, or consuming approvals.
 */
export function inspectRecoveryState(db: HostDatabase): RecoverySummary {
  const tasks = db.listTasks({ limit: 500 });
  const liveExternalExecutions: ExecutionRecord[] = [];
  const unknownExecutions: ExecutionRecord[] = [];
  const pendingApprovals: ApprovalRecord[] = [];
  const approvedUnconsumed: ApprovalRecord[] = [];
  const explicitlyCancelledTasks: TaskRecord[] = [];
  const blockedTasks: TaskRecord[] = [];

  for (const exec of db.listInFlightExecutions()) {
    if (
      exec.hostPid != null &&
      exec.hostPid !== process.pid &&
      isProcessAlive(exec.hostPid)
    ) {
      liveExternalExecutions.push(exec);
    }
  }

  for (const task of tasks) {
    if (task.status === "CANCELLED") {
      explicitlyCancelledTasks.push(task);
    } else if (task.status === "BLOCKED") {
      blockedTasks.push(task);
    }

    for (const exec of db.listExecutionsByTask(task.taskId)) {
      if (exec.status === "UNKNOWN") {
        unknownExecutions.push(exec);
      }
    }

    for (const apr of db.listApprovalsByTask(task.taskId)) {
      if (apr.status === "PENDING") {
        pendingApprovals.push(apr);
      } else if (apr.status === "APPROVED") {
        approvedUnconsumed.push(apr);
      }
    }
  }

  return {
    liveExternalExecutions,
    unknownExecutions,
    pendingApprovals,
    approvedUnconsumed,
    explicitlyCancelledTasks,
    blockedTasks,
  };
}

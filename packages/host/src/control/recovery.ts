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
  const { tasks, approvals, unknownExecutions } = db.listRecoveryRecords();
  const liveExternalExecutions: ExecutionRecord[] = [];

  for (const exec of db.listInFlightExecutions()) {
    if (
      exec.hostPid != null &&
      exec.hostPid !== process.pid &&
      isProcessAlive(exec.hostPid)
    ) {
      liveExternalExecutions.push(exec);
    }
  }

  return {
    liveExternalExecutions,
    unknownExecutions,
    pendingApprovals: approvals.filter((a) => a.status === "PENDING"),
    approvedUnconsumed: approvals.filter((a) => a.status === "APPROVED"),
    explicitlyCancelledTasks: tasks.filter((t) => t.status === "CANCELLED"),
    blockedTasks: tasks.filter((t) => t.status === "BLOCKED"),
  };
}

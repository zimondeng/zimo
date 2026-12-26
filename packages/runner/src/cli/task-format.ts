import type {
  IntegrationRecord,
  QueryTaskResult,
  RecoveryStatusResult,
  TaskRecord,
} from "@zimo/protocol";

export function formatTaskPhase(
  task: Pick<TaskRecord, "status">,
  integration?: Pick<IntegrationRecord, "stage" | "mergedCommit"> | null,
): string {
  if (!integration) return task.status;
  if (task.status === "DONE") {
    return integration.stage === "MERGED"
      ? `DONE [MERGED${integration.mergedCommit ? ` ${integration.mergedCommit.slice(0, 12)}` : ""}]`
      : `DONE [${integration.stage}]`;
  }
  if (task.status === "REVIEW") {
    return `REVIEW / ${integration.stage}`;
  }
  if (task.status === "BLOCKED") {
    return `BLOCKED [${integration.stage}]`;
  }
  return `${task.status} (${integration.stage})`;
}

export function formatTaskStatusLines(result: QueryTaskResult): string[] {
  if (result.task) {
    const t = result.task;
    const phase = formatTaskPhase(t, result.integration ?? null);
    const lines = [
      `Task:      ${t.taskId} (run=${t.runId}${result.runStatus ? ` [${result.runStatus}]` : ""})`,
      `Status:    ${phase} (version=${t.version}, planVersion=${t.planVersion})${t.stopReason ? ` stopReason=${t.stopReason}` : ""}`,
      `Workspace: ${t.workspace}`,
      `Goal:      ${t.goal}`,
    ];
    if (result.worktree) {
      const wt = result.worktree;
      lines.push(
        `Worktree:  ${wt.effectiveWorkspace ?? wt.path} (branch=${wt.branch}, target=${wt.targetBranch ?? t.targetBranch ?? "n/a"}, base=${wt.baseCommit.slice(0, 12)}, cleanup=${wt.cleanupStatus ?? "PENDING"})`,
      );
      if (wt.cleanupError) {
        lines.push(`CleanupErr:${wt.cleanupError}`);
      }
    }
    if (result.baseline?.warnings?.length) {
      for (const w of result.baseline.warnings) {
        lines.push(`Baseline:  ${w}`);
      }
    }
    if (result.delivery) {
      const d = result.delivery;
      lines.push(
        `Delivery:  ${d.deliveryId} head=${d.headCommit.slice(0, 12)} ${d.noChanges ? `noChanges=true (${d.noChangesReason ?? ""})` : `files=[${d.changedFiles.join(", ")}]`}`,
      );
    }
    if (result.integration) {
      const ig = result.integration;
      lines.push(
        `Merge:     ${ig.queueId} stage=${ig.stage} target=${ig.targetBranch} attempt=${ig.attempt}/${ig.maxAttempts}${ig.mergedCommit ? ` merged=${ig.mergedCommit.slice(0, 12)}` : ""} cleanup=${ig.cleanupStatus}`,
      );
      if (ig.conflictFiles.length > 0) {
        lines.push(`Conflicts: ${ig.conflictFiles.join(", ")}`);
      }
      if (ig.failedChecks.length > 0) {
        lines.push(
          `FailedChk: ${ig.failedChecks.map((c) => `${c.name}(exit=${String(c.exitCode)})`).join(", ")}`,
        );
      }
      if (ig.failureReason) {
        lines.push(`Reason:    ${ig.failureReason}`);
      }
      if (ig.nextAction) {
        lines.push(`Next:      ${ig.nextAction}`);
      }
      if (ig.cleanupError) {
        lines.push(`CleanErr:  ${ig.cleanupError}`);
      }
    }
    if (result.budgetUsage) {
      const b = result.budgetUsage;
      lines.push(
        `Budget:    attempts=${b.attempts}/${b.limits?.maxAttempts ?? "∞"} activeMs=${b.activeDurationMs} cost=${b.knownCostUsd !== null ? `$${b.knownCostUsd.toFixed(6)}` : "unknown"} noProgress=${b.consecutiveNoProgress}/${b.limits?.maxConsecutiveNoProgress ?? "∞"}`,
      );
    }
    if (result.latestApproval) {
      const a = result.latestApproval;
      lines.push(
        `Approval:  ${a.approvalId} status=${a.status} planVersion=${a.planVersion}${a.comment ? ` comment="${a.comment}"` : ""}`,
      );
    }
    if (result.executions.length > 0) {
      lines.push("Executions:");
      for (const e of result.executions) {
        lines.push(
          `  - ${e.dispatchId} worker=${e.worker} role=${e.role} mode=${e.mode} status=${e.status} attempt=${e.attempt}`,
        );
      }
    }
    if (result.artifacts.length > 0) {
      lines.push("Artifacts:");
      for (const art of result.artifacts) {
        lines.push(`  - ${art.artifactId} [${art.kind} v${art.version}] ${art.locator}`);
      }
    }
    return lines;
  }

  const tasks = result.tasks ?? [];
  if (tasks.length === 0) {
    return ["No tasks found."];
  }
  return [
    "Tasks:",
    ...tasks.map(
      (t) =>
        `  - ${t.taskId} [${t.status}] planV=${t.planVersion} run=${t.runId} goal="${t.goal}"`,
    ),
  ];
}

export function formatRecoveryLines(recovery: RecoveryStatusResult): string[] {
  return [
    "Zimo Recovery Audit",
    `  Live external PIDs: ${recovery.liveExternalCount}`,
    `  UNKNOWN executions: ${recovery.unknownExecutions.length}`,
    `  Pending approvals:  ${recovery.pendingApprovals.length}`,
    `  Approved unconsumed:${recovery.approvedUnconsumed.length}`,
    `  Blocked tasks:      ${recovery.blockedTasks.length}`,
    `  Cancelled tasks:    ${recovery.explicitlyCancelledTasks.length}`,
    `  Pending merges:     ${recovery.pendingIntegrations?.length ?? 0}`,
    `  Blocked merges:     ${recovery.blockedIntegrations?.length ?? 0}`,
    `  Interrupted merges: ${recovery.interruptedMerges?.length ?? 0}`,
  ];
}

import type {
  UsageSummaryResult,
  WorkerName,
  WorkerProbeResult,
  WorkerRole,
} from "@zimo/protocol";

const DEFAULT_ROLE_PREFERENCE: Readonly<Record<WorkerRole, readonly WorkerName[]>> = {
  planner: ["agy", "claude", "codex", "grok"],
  developer: ["codex", "claude", "agy", "grok"],
  reviewer: ["claude", "agy", "codex", "grok"],
  researcher: ["grok", "agy", "claude", "codex"],
};

export interface RankedWorkerRecommendation {
  worker: WorkerName;
  available: boolean;
  executions: number;
  successRate: number | null;
  avgActiveMs: number | null;
  avgCostUsd: number | null;
  reason: string;
}

/**
 * Advisory-only worker ranking based on historical telemetry (`usage_summary`).
 * Falls back to role defaults when sample count < minSamples, preserving null
 * for missing cost/duration measurements. Never overrides explicit user choice.
 */
export function rankWorkersFromUsage(
  role: WorkerRole,
  workers: readonly WorkerProbeResult[],
  usageSummary: UsageSummaryResult | null | undefined,
  options?: { minSamples?: number },
): RankedWorkerRecommendation[] {
  const minSamples = options?.minSamples ?? 2;
  const defaults = DEFAULT_ROLE_PREFERENCE[role];
  const probeByName = new Map(workers.map((w) => [w.name, w]));
  const statsByName = new Map(
    (usageSummary?.byWorker ?? []).map((b) => [b.worker, b]),
  );

  const items: Array<RankedWorkerRecommendation & { roleIdx: number; sufficient: boolean }> =
    defaults.map((worker, roleIdx) => {
      const probe = probeByName.get(worker);
      const stat = statsByName.get(worker);
      const executions = stat?.executions ?? 0;
      const sufficient = executions >= minSamples;
      const successRate =
        executions > 0 && stat ? stat.succeeded / executions : null;
      const avgActiveMs =
        executions > 0 && stat ? Math.round(stat.activeMs / executions) : null;
      const avgCostUsd =
        stat && stat.withCost > 0 && stat.costUsd !== null
          ? stat.costUsd / stat.withCost
          : null;
      const available = probe?.available ?? false;
      const reason = !available
        ? probe?.reason ?? "unavailable"
        : !sufficient
          ? "insufficient_history"
          : `success=${((successRate ?? 0) * 100).toFixed(0)}% (n=${executions})`;
      return {
        worker,
        available,
        executions,
        successRate,
        avgActiveMs,
        avgCostUsd,
        reason,
        roleIdx,
        sufficient,
      };
    });

  items.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.sufficient && b.sufficient) {
      const srDiff = (b.successRate ?? 0) - (a.successRate ?? 0);
      if (Math.abs(srDiff) > 1e-6) return srDiff;
      if (a.avgCostUsd !== null && b.avgCostUsd !== null && a.avgCostUsd !== b.avgCostUsd) {
        return a.avgCostUsd - b.avgCostUsd;
      }
      if (a.avgActiveMs !== null && b.avgActiveMs !== null && a.avgActiveMs !== b.avgActiveMs) {
        return a.avgActiveMs - b.avgActiveMs;
      }
    }
    return a.roleIdx - b.roleIdx;
  });

  return items.map(({ roleIdx: _r, sufficient: _s, ...rest }) => rest);
}

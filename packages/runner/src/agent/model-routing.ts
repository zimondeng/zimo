import type { ModelRoutes, ModelTarget, WorkerName, WorkerProbeResult, WorkerRole } from "@zimo/protocol";

export const DEFAULT_ROLE_ROUTING: Readonly<
  Record<WorkerRole, readonly WorkerName[]>
> = {
  planner: ["agy", "claude"],
  developer: ["codex", "claude"],
  reviewer: ["claude", "agy"],
  researcher: ["grok", "agy"],
};

export interface RoutingOptions {
  modelRoutes?: ModelRoutes;
  complexity?: "simple" | "complex";
  candidate?: number;
}

export interface WorkerSelectionResult {
  target?: ModelTarget;
  worker: WorkerProbeResult | null;
  fallbackUsed: boolean;
  reason?: string;
}

export function selectWorkerForRole(
  workers: readonly WorkerProbeResult[],
  role: WorkerRole,
  preferredWorker?: WorkerName,
  strictPreferred = false,
  routing: RoutingOptions = {},
): WorkerSelectionResult {
  const byName = new Map<WorkerName, WorkerProbeResult>();
  for (const worker of workers) {
    byName.set(worker.name, worker);
  }

  if (routing.complexity !== undefined && routing.complexity !== "simple" && routing.complexity !== "complex")
    return { worker: null, fallbackUsed: false, reason: "Invalid task complexity" };
  const category = role === "developer" ? routing.complexity ?? "complex" : role;
  const route = routing.modelRoutes?.[category];
  if (route || routing.candidate !== undefined) {
    const failed = { worker: null, fallbackUsed: false };
    const index = routing.candidate;
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 1))
      return { ...failed, reason: "Candidate must be a positive integer" };
    const choices = index === undefined ? route : route?.slice(index - 1, index);
    const skipped: string[] = [];
    for (const { worker, ...target } of choices ?? []) {
      if (preferredWorker && preferredWorker !== worker) continue;
      const probe = byName.get(worker);
      const blocked = probe?.modelCooldowns?.find(c => c.model === target.model);
      if (blocked) {
        skipped.push(`${worker}/${target.model} cooling down until ${blocked.until}`);
        continue;
      }
      if (probe?.available && probe.authStatus !== "unauthenticated") {
        const fallbackUsed = skipped.length > 0;
        return { worker: probe, target, fallbackUsed,
          ...(fallbackUsed && { reason: `${skipped.join(", ")}; using ${worker}/${target.model}` }) };
      }
      skipped.push(`${worker}/${target.model} unavailable`);
    }
    return { ...failed, reason: `No available configured candidate for ${category} (${skipped.join(", ") || "no match"})` };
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

import path from "node:path";
import type { Usage, WorkerName } from "@zimo/protocol";
import type { SessionRecord } from "../db/sqlite.js";

type Target = Pick<SessionRecord, "taskId" | "worker" | "mode" | "role" | "model" | "transport"> & {
  workspace: string;
  targetJson?: string | null;
  supportsResume: boolean;
  preferredSessionId?: string;
  sessionPolicy?: "force_new" | "auto" | "require_resume";
};

export function selectReusableSession(sessions: readonly SessionRecord[], target: Target) {
  const miss = (reason: string) => ({ session: null, reason });
  if (target.sessionPolicy === "force_new") return miss("force_new");
  if (!target.supportsResume) return miss("resume_unsupported");
  let reason = target.preferredSessionId ? "preferred_session_missing" : "no_session";
  for (const session of sessions) {
    if (target.preferredSessionId && target.preferredSessionId !== session.sessionId) continue;
    const mismatch = (["taskId", "worker", "transport", "mode", "role"] as const)
      .find(k => session[k] !== target[k]);
    if (mismatch) reason = mismatch + "_mismatch";
    else if (!session.workspace || path.resolve(session.workspace) !== path.resolve(target.workspace))
      reason = "workspace_mismatch";
    else if ((session.targetJson ?? null) !== (target.targetJson ?? null)) reason = "model_target_mismatch";
    else if (target.model && session.model !== target.model) reason = "model_mismatch";
    else if (session.status !== "ACTIVE") reason = "session_inactive";
    else if (!session.nativeSessionId) reason = "missing_native_session";
    else return { session, reason: "affinity_match" };
  }
  return miss(reason);
}

export function buildFallbackHandoffPrompt(originalPrompt: string, planVersion: number,
  summary: string, artifactRefs: string[], instructions: string) {
  const refs = artifactRefs.filter(id => !instructions.includes(id)).slice(0, 8);
  return [instructions.includes(originalPrompt) ? "" : originalPrompt,
    `Frozen planVersion=${planVersion}` + (summary && !instructions.includes(summary) ? " " + summary.slice(0, 800) : ""),
    refs.length ? `artifactRefs: ${refs.join(", ")}` : "", instructions].filter(Boolean).join("\n");
}

// The local token-optimizer parsers are absent. Verify total_input_tokens for
// claude/codex/antigravity/grok before inferring semantics from optimizer totals.
// Only the worker-native counters below have known conventions.
export function workerUsage(worker: WorkerName, usage: Usage): Usage {
  if (usage.inputSemantics || usage.inputTokens == null) return usage;
  const inputSemantics = usage.source === "token_optimizer" ? "unknown" :
    worker === "codex" || worker === "grok" ? "inclusive_of_cache_read" : "exclusive_of_cache";
  return { ...usage, inputSemantics };
}

export function executionDelta(current: Usage, previous: Usage | null, base: Usage, reused: boolean): Usage {
  const delta: Usage = { ...current, usageScope: "execution_delta" };
  const reset: string[] = [];
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens",
    "normalizedTotalInputTokens", "uncachedInputTokens", "cacheTokens", "reasoningTokens", "costUsd"] as const) {
    // Worker-native values already describe the execution, even when the
    // optimizer also supplied a cumulative value for this field.
    if (base[key] != null) {
      delta[key] = base[key];
      continue;
    }
    const value = current[key];
    const prior = previous?.[key];
    if (value == null || !reused) continue;
    if (prior == null || prior > value || (key === "costUsd" && !!current.costEstimated !== !!previous?.costEstimated)) {
      delta[key] = null;
      reset.push(key);
    } else delta[key] = value - prior;
  }
  if (base.inputTokens != null) {
    delta.source = base.source;
    delta.inputSemantics = base.inputSemantics;
  }
  if (base.costUsd != null) {
    delta.costEstimated = base.costEstimated ?? false;
    delta.costSource = base.costSource ?? "acp_reported";
  }
  if (reset.length) delta.reason = "snapshot_reset_or_missing:" + reset.join(",");
  return delta;
}

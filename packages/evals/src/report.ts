import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EvalReportSchema, normalizeUsageMetrics, type CacheBreakdown,
  SCHEMA_VERSION,
  TraceEventSchema,
  UsageCoverageSchema,
  createUnavailableUsage,
  type EvalCaseResult,
  type EvalMode,
  type InterventionBreakdown,
  type SingleAgentBaseline,
  type StabilityMetrics,
  type EvalReport,
  type TraceEvent,
  type Usage,
  type UsageCoverage,
  type UsageSource,
  type WorkerName,
  type WorkerTransport,
  type WorkflowComparisonEntry,
} from "@zimo/protocol";

export interface PerWorkerTraceSummary {
  worker: WorkerName;
  transports: WorkerTransport[];
  primaryTransport: WorkerTransport | "unknown";
  requestCount: number;
  succeededCount: number;
  failedCount: number;
  cancelledCount: number;
  activeMs: number;
  nativeSessionIds: string[];
  agentVersions: string[];
  models: string[];
  usage: Usage;
  withTokensCount: number;
  withCostCount: number;
  bySource: Partial<Record<UsageSource, number>>;
  unavailableReasons: string[];
}

export interface TracePermissionDecision {
  timestamp: string;
  dispatchId: string | null;
  worker: WorkerName | null;
  role: string | null;
  mode: string | null;
  kind: string | null;
  title: string | null;
  allowed: boolean;
  reason: string;
  selectedOptionId: string | null;
  sourceChannel: string | null;
}

export interface CacheSample {
  usage: Usage;
  worker?: WorkerName;
  sessionReused?: boolean;
  prefixHash?: string;
  compacted?: boolean;
}

export function summarizeCache(samples: readonly CacheSample[]): CacheBreakdown {
  function summarize(rows: readonly CacheSample[]) {
    const metrics = rows.map(row => normalizeUsageMetrics(row.usage));
    const sum = (key: keyof typeof metrics[number]) =>
      metrics.reduce<number | null>((n, m) => m[key] == null ? n : (n ?? 0) + m[key], null);
    const rate = (n: number, d = rows.length) => d ? n / d : null;
    const reuse = rows.filter(row => row.sessionReused != null);
    const prefixes = rows.filter(row => !row.worker && row.prefixHash);
    const comparisons = prefixes.slice(1).flatMap((row, i) => row.compacted ? [] :
      [row.prefixHash === prefixes[i]?.prefixHash]);
    const hits = metrics.filter(m => m.cacheHitRate != null);
    return {
      normalizedTotalInputTokens: sum("normalizedTotalInputTokens"),
      uncachedInputTokens: sum("uncachedInputTokens"), cacheReadTokens: sum("cacheReadTokens"),
      cacheCreationTokens: sum("cacheCreationTokens"),
      cacheHitRate: rate(hits.reduce((n,m) => n + m.cacheReadTokens!, 0),
        hits.reduce((n,m) => n + m.normalizedTotalInputTokens!, 0)),
      sessionReuseRate: rate(reuse.filter(r => r.sessionReused).length, reuse.length),
      prefixStabilityRate: rate(comparisons.filter(Boolean).length, comparisons.length),
      measuredCostUsd: sum("measuredCostUsd"), estimatedCostUsd: sum("estimatedCostUsd"),
      tokenCoverageRate: rate(rows.filter(r => r.usage.inputTokens != null || r.usage.outputTokens != null).length),
      cacheCoverageRate: rate(metrics.filter(m => m.cacheReadTokens != null || m.cacheCreationTokens != null).length),
      costCoverageRate: rate(rows.filter(r => r.usage.costUsd != null).length),
    };
  }
  const workers = [...new Set(samples.map(s => s.worker).filter(Boolean))];
  return { pi_ai: summarize(samples.filter(s => !s.worker)), team: summarize(samples),
    workers: Object.fromEntries(workers.map(w => [w, summarize(samples.filter(s => s.worker === w))])) };
}

export interface SummarizeTraceOptions {
  autoContinueCount?: number;
  humanNudgeCount?: number;
  humanHandoffCount?: number;
  humanCorrectionCount?: number;
  /** Measured hands-on human time in ms; leave omitted/null when unavailable. */
  humanActiveMs?: number | null;
}

export interface TraceSummary {
  cacheMetrics: CacheBreakdown;
  permissionAllowedCount: number;
  permissionDeniedCount: number;
  permissionDecisions: TracePermissionDecision[];
  humanInterventionCount: number;
  interventions: InterventionBreakdown;
  reworkCount: number;
  firstPassSucceeded: boolean | null;
  tracePath: string;
  eventCount: number;
  runIds: string[];
  taskIds: string[];
  dispatchIds: string[];
  totalRequests: number;
  activeMs: number;
  waitMs: number;
  perWorker: Record<string, PerWorkerTraceSummary>;
  workersUsed: WorkerName[];
  usageCoverage: UsageCoverage;
  aggregatedUsage: Usage;
}

const VALID_WORKERS: ReadonlySet<string> = new Set([
  "agy",
  "codex",
  "claude",
  "grok",
]);

const VALID_TRANSPORTS: ReadonlySet<string> = new Set([
  "acp",
  "native-cli",
  "mock",
]);

function isWorkerName(val: unknown): val is WorkerName {
  return typeof val === "string" && VALID_WORKERS.has(val);
}

function isWorkerTransport(val: unknown): val is WorkerTransport {
  return typeof val === "string" && VALID_TRANSPORTS.has(val);
}

function hasReportedTokens(usage: Usage | null | undefined): boolean {
  if (!usage) {
    return false;
  }
  return (
    usage.inputTokens !== null ||
    usage.outputTokens !== null ||
    usage.cacheTokens !== null
  );
}

function hasReportedCost(usage: Usage | null | undefined): boolean {
  return Boolean(usage && usage.costUsd !== null);
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) {
    return null;
  }
  return (a ?? 0) + (b ?? 0);
}

function pushUnique<T>(list: T[], value: T | null | undefined): void {
  if (value === null || value === undefined) {
    return;
  }
  if (!list.includes(value)) {
    list.push(value);
  }
}

export function readTraceEvents(tracePath: string): TraceEvent[] {
  if (!fs.existsSync(tracePath)) {
    return [];
  }
  const content = fs.readFileSync(tracePath, "utf8");
  const lines = content.split(/\r?\n/);
  const events: TraceEvent[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const raw: unknown = JSON.parse(trimmed);
    events.push(TraceEventSchema.parse(raw));
  }
  return events;
}

function workerExecutionInput(usage: Usage) {
  if (usage.usageScope === "session_cumulative") return null;
  if (usage.normalizedTotalInputTokens != null) return usage.normalizedTotalInputTokens;
  // The general cache summary tolerates missing counters. C1 requires complete input.
  if (usage.cacheCreationTokens == null ||
      (usage.inputSemantics === "exclusive_of_cache" && usage.cacheReadTokens == null)) return null;
  return normalizeUsageMetrics(usage).normalizedTotalInputTokens;
}

/**
 * Aggregates a Host `trace.jsonl` file into per-worker transport/latency/usage
 * metrics and honest token/cost coverage ratios.
 *
 * Strictly preserves `null` for missing token/cost telemetry — NEVER coerces
 * missing usage into `0`. Distinguishes human approval `waitMs` from active
 * worker execution `activeMs`.
 */
export function summarizeTraceFile(
  tracePath: string,
  runner: readonly CacheSample[] = [],
  options: SummarizeTraceOptions = {},
): TraceSummary {
  const samples = [...runner];
  const finished = new Set<string>();
  const attempts = new Set<string>();
  let measured = 0;
  let workerInput = 0;
  const events = readTraceEvents(tracePath);
  const permissionDecisions: TracePermissionDecision[] = [];
  let humanInterventionCount = 0;

  const runIds: string[] = [];
  const taskIds: string[] = [];
  const dispatchIds: string[] = [];

  const startedMetaByDispatch = new Map<
    string,
    { worker?: WorkerName; transport?: WorkerTransport; mode?: string; taskId?: string; timestampMs: number }
  >();
  const writeAttemptsByTask = new Map<string, Array<string>>();
  const approvalRequestedAt = new Map<string, number>();

  let waitMs = 0;
  let activeMs = 0;
  let totalExecutions = 0;
  let withTokens = 0;
  let withCost = 0;
  const overallBySource: Partial<Record<UsageSource, number>> = {};

  let overallInputTokens: number | null = null;
  let overallOutputTokens: number | null = null;
  let overallCacheTokens: number | null = null;
  let overallCostUsd: number | null = null;
  const overallReasons: string[] = [];

  const workerAccumulators = new Map<
    WorkerName,
    {
      worker: WorkerName;
      transports: WorkerTransport[];
      requestCount: number;
      succeededCount: number;
      failedCount: number;
      cancelledCount: number;
      activeMs: number;
      nativeSessionIds: string[];
      agentVersions: string[];
      models: string[];
      inputTokens: number | null;
      outputTokens: number | null;
      cacheTokens: number | null;
      costUsd: number | null;
      withTokensCount: number;
      withCostCount: number;
      bySource: Partial<Record<UsageSource, number>>;
      unavailableReasons: string[];
    }
  >();

  const getOrCreateWorker = (worker: WorkerName) => {
    let acc = workerAccumulators.get(worker);
    if (!acc) {
      acc = {
        worker,
        transports: [],
        requestCount: 0,
        succeededCount: 0,
        failedCount: 0,
        cancelledCount: 0,
        activeMs: 0,
        nativeSessionIds: [],
        agentVersions: [],
        models: [],
        inputTokens: null,
        outputTokens: null,
        cacheTokens: null,
        costUsd: null,
        withTokensCount: 0,
        withCostCount: 0,
        bySource: {},
        unavailableReasons: [],
      };
      workerAccumulators.set(worker, acc);
    }
    return acc;
  };

  for (const event of events) {
    pushUnique(runIds, event.runId);
    pushUnique(taskIds, event.taskId);
    pushUnique(dispatchIds, event.dispatchId);
    if (event.dispatchId && (event.eventType === "worker.started" || event.eventType === "error"))
      attempts.add(event.dispatchId);

    const tsMs = Date.parse(event.timestamp);
    const payload = event.payload ?? {};
    if (event.eventType === "approval.decided") humanInterventionCount++;
    if (event.eventType === "permission.decided") {
      const field = (key: string) => typeof payload[key] === "string" ? payload[key] : null;
      permissionDecisions.push({
        timestamp: event.timestamp,
        dispatchId: event.dispatchId ?? null,
        worker: isWorkerName(payload["worker"]) ? payload["worker"] : null,
        role: field("role"),
        mode: field("mode"),
        kind: field("kind"),
        title: field("title"),
        allowed: payload["allowed"] === true,
        reason: field("reason") ?? "unknown",
        selectedOptionId: field("selectedOptionId"),
        sourceChannel: field("sourceChannel"),
      });
    }

    if (event.eventType === "approval.requested") {
      const approvalId =
        typeof payload["approvalId"] === "string"
          ? payload["approvalId"]
          : event.taskId ?? event.eventId;
      if (!Number.isNaN(tsMs)) {
        approvalRequestedAt.set(approvalId, tsMs);
      }
    } else if (event.eventType === "approval.decided") {
      const approvalId =
        typeof payload["approvalId"] === "string"
          ? payload["approvalId"]
          : event.taskId ?? "";
      const reqTs = approvalRequestedAt.get(approvalId);
      if (reqTs !== undefined && !Number.isNaN(tsMs)) {
        waitMs += Math.max(0, tsMs - reqTs);
        approvalRequestedAt.delete(approvalId);
      }
    } else if (event.eventType === "worker.started" && event.dispatchId) {
      const worker = isWorkerName(payload["worker"])
        ? payload["worker"]
        : undefined;
      const transport = isWorkerTransport(payload["transport"])
        ? payload["transport"]
        : undefined;
      startedMetaByDispatch.set(event.dispatchId, {
        ...(worker ? { worker } : {}),
        ...(transport ? { transport } : {}),
        ...(typeof payload["mode"] === "string" ? { mode: payload["mode"] } : {}),
        ...(event.taskId ? { taskId: event.taskId } : {}),
        timestampMs: Number.isNaN(tsMs) ? 0 : tsMs,
      });
    } else if (event.eventType === "worker.finished") {
      if (event.dispatchId) {
        if (finished.has(event.dispatchId)) continue;
        finished.add(event.dispatchId);
      }
      totalExecutions += 1;

      const startedMeta = event.dispatchId
        ? startedMetaByDispatch.get(event.dispatchId)
        : undefined;
      const execMode =
        typeof payload["mode"] === "string" ? payload["mode"] : startedMeta?.mode;
      const execTaskId = event.taskId ?? startedMeta?.taskId ?? null;
      if (execMode === "workspace-write" && execTaskId) {
        let list = writeAttemptsByTask.get(execTaskId);
        if (!list) {
          list = [];
          writeAttemptsByTask.set(execTaskId, list);
        }
        list.push((event.status ?? "UNKNOWN").toUpperCase());
      }
      const worker = isWorkerName(payload["worker"])
        ? payload["worker"]
        : startedMeta?.worker;
      const transport = isWorkerTransport(payload["transport"])
        ? payload["transport"]
        : startedMeta?.transport;

      const execDuration =
        typeof event.durationMs === "number" && event.durationMs >= 0
          ? event.durationMs
          : startedMeta && !Number.isNaN(tsMs) && startedMeta.timestampMs > 0
            ? Math.max(0, tsMs - startedMeta.timestampMs)
            : 0;
      activeMs += execDuration;

      const usage = event.usage ?? createUnavailableUsage("usage_not_recorded_in_trace");
      const input = workerExecutionInput(usage);
      if (event.dispatchId && input != null) {
        measured++;
        workerInput += input;
      }
      if (worker) samples.push({ usage, worker,
        sessionReused: typeof payload.sessionReused === "boolean" ? payload.sessionReused : undefined });
      const tokensReported = hasReportedTokens(usage);
      const costReported = hasReportedCost(usage);

      if (tokensReported) {
        withTokens += 1;
        overallInputTokens = addNullable(overallInputTokens, usage.inputTokens);
        overallOutputTokens = addNullable(overallOutputTokens, usage.outputTokens);
        overallCacheTokens = addNullable(overallCacheTokens, usage.cacheTokens);
      }
      if (costReported) {
        withCost += 1;
        overallCostUsd = addNullable(overallCostUsd, usage.costUsd);
      }
      if (!tokensReported && usage.reason) {
        pushUnique(overallReasons, usage.reason);
      }
      overallBySource[usage.source] = (overallBySource[usage.source] ?? 0) + 1;

      if (worker) {
        const acc = getOrCreateWorker(worker);
        acc.requestCount += 1;
        acc.activeMs += execDuration;
        if (transport) {
          pushUnique(acc.transports, transport);
        }
        if (event.status === "SUCCEEDED") {
          acc.succeededCount += 1;
        } else if (event.status === "CANCELLED") {
          acc.cancelledCount += 1;
        } else {
          acc.failedCount += 1;
        }
        if (typeof payload["nativeSessionId"] === "string" && payload["nativeSessionId"].length > 0) {
          pushUnique(acc.nativeSessionIds, payload["nativeSessionId"]);
        }
        if (typeof event.agentVersion === "string" && event.agentVersion.length > 0) {
          pushUnique(acc.agentVersions, event.agentVersion);
        }
        if (typeof event.model === "string" && event.model.length > 0) {
          pushUnique(acc.models, event.model);
        }
        if (tokensReported) {
          acc.withTokensCount += 1;
          acc.inputTokens = addNullable(acc.inputTokens, usage.inputTokens);
          acc.outputTokens = addNullable(acc.outputTokens, usage.outputTokens);
          acc.cacheTokens = addNullable(acc.cacheTokens, usage.cacheTokens);
        }
        if (costReported) {
          acc.withCostCount += 1;
          acc.costUsd = addNullable(acc.costUsd, usage.costUsd);
        }
        if (!tokensReported && usage.reason) {
          pushUnique(acc.unavailableReasons, usage.reason);
        }
        acc.bySource[usage.source] = (acc.bySource[usage.source] ?? 0) + 1;
      }
    }
  }

  const perWorker: Record<string, PerWorkerTraceSummary> = {};
  const workersUsed: WorkerName[] = [];

  for (const [worker, acc] of workerAccumulators.entries()) {
    workersUsed.push(worker);
    const primarySource = resolvePrimaryUsageSource(acc.bySource, acc.withTokensCount > 0);
    const workerUsage: Usage =
      acc.withTokensCount > 0 || acc.withCostCount > 0
        ? {
            inputTokens: acc.inputTokens,
            outputTokens: acc.outputTokens,
            cacheTokens: acc.cacheTokens,
            costUsd: acc.costUsd,
            source: primarySource,
            reason:
              acc.withCostCount === 0 && acc.unavailableReasons.length > 0
                ? acc.unavailableReasons.join("; ")
                : acc.withTokensCount < acc.requestCount
                  ? `partial_usage_coverage_${acc.withTokensCount}_of_${acc.requestCount}`
                  : null,
          }
        : createUnavailableUsage(
            acc.unavailableReasons.join("; ") || "worker_usage_unavailable",
          );

    perWorker[worker] = {
      worker,
      transports: acc.transports,
      primaryTransport: acc.transports[0] ?? "unknown",
      requestCount: acc.requestCount,
      succeededCount: acc.succeededCount,
      failedCount: acc.failedCount,
      cancelledCount: acc.cancelledCount,
      activeMs: Math.round(acc.activeMs),
      nativeSessionIds: acc.nativeSessionIds,
      agentVersions: acc.agentVersions,
      models: acc.models,
      usage: workerUsage,
      withTokensCount: acc.withTokensCount,
      withCostCount: acc.withCostCount,
      bySource: acc.bySource,
      unavailableReasons: acc.unavailableReasons,
    };
  }

  const usageCoverage = UsageCoverageSchema.parse({
    totalExecutions,
    withTokens,
    withCost,
    tokenCoverageRate: totalExecutions > 0 ? withTokens / totalExecutions : 0,
    costCoverageRate: totalExecutions > 0 ? withCost / totalExecutions : 0,
    bySource: overallBySource,
  });

  const aggregatedUsage: Usage =
    withTokens > 0 || withCost > 0
      ? {
          inputTokens: overallInputTokens,
          outputTokens: overallOutputTokens,
          cacheTokens: overallCacheTokens,
          costUsd: overallCostUsd,
          source: resolvePrimaryUsageSource(overallBySource, withTokens > 0),
          reason:
            withTokens < totalExecutions
              ? `partial_usage_coverage_${withTokens}_of_${totalExecutions}`
              : overallCostUsd === null
                ? "cost_not_exposed_by_worker_cli"
                : null,
        }
      : createUnavailableUsage(
          overallReasons.join("; ") || "no_worker_usage_reported",
        );

  let reworkCount = 0;
  let firstPassSucceeded: boolean | null = null;
  if (writeAttemptsByTask.size > 0) {
    let allFirstPassed = true;
    for (const statuses of writeAttemptsByTask.values()) {
      if (statuses.length > 1) {
        reworkCount += statuses.length - 1;
        allFirstPassed = false;
      } else if (statuses[0] !== "SUCCEEDED") {
        allFirstPassed = false;
      }
    }
    firstPassSucceeded = allFirstPassed;
  }

  const autoContinueCount = options.autoContinueCount ?? 0;
  const humanNudgeCount = options.humanNudgeCount ?? 0;
  const humanHandoffCount = options.humanHandoffCount ?? 0;
  const humanCorrectionCount = options.humanCorrectionCount ?? 0;
  const humanPromptCount = humanNudgeCount + humanHandoffCount + humanCorrectionCount;
  const interventions: InterventionBreakdown = {
    autoContinueCount,
    humanPromptCount,
    humanNudgeCount,
    humanHandoffCount,
    humanCorrectionCount,
    humanApprovalCount: humanInterventionCount,
    humanActiveMs: options.humanActiveMs ?? null,
    approvalWaitMs: Math.round(waitMs),
  };

  let expected = totalExecutions;
  for (const id of attempts) if (!finished.has(id)) expected++;
  return {
    tracePath,
    cacheMetrics: {
      ...summarizeCache(samples),
      workerInput: {
        measured, expected,
        normalizedTotalInputTokens: measured > 0 && measured === expected ? workerInput : null,
      },
    },
    eventCount: events.length,
    permissionDecisions,
    permissionAllowedCount: permissionDecisions.filter(d => d.allowed).length,
    permissionDeniedCount: permissionDecisions.filter(d => !d.allowed).length,
    humanInterventionCount,
    interventions,
    reworkCount,
    firstPassSucceeded,
    runIds,
    taskIds,
    dispatchIds,
    totalRequests: totalExecutions,
    activeMs: Math.round(activeMs),
    waitMs: Math.round(waitMs),
    perWorker,
    workersUsed,
    usageCoverage,
    aggregatedUsage,
  };
}

function resolvePrimaryUsageSource(
  bySource: Partial<Record<UsageSource, number>>,
  hasTokens: boolean,
): UsageSource {
  if (!hasTokens) {
    return "unavailable";
  }
  if ((bySource.worker_cli ?? 0) > 0) {
    return "worker_cli";
  }
  if ((bySource.pi_ai ?? 0) > 0) {
    return "pi_ai";
  }
  return "unavailable";
}

export function aggregateUsageCoverage(
  coverages: readonly UsageCoverage[],
): UsageCoverage {
  let totalExecutions = 0;
  let withTokens = 0;
  let withCost = 0;
  const bySource: Partial<Record<UsageSource, number>> = {};

  for (const cov of coverages) {
    totalExecutions += cov.totalExecutions;
    withTokens += cov.withTokens;
    withCost += cov.withCost;
    for (const [source, count] of Object.entries(cov.bySource)) {
      if (typeof count === "number" && count > 0) {
        const key = source as UsageSource;
        bySource[key] = (bySource[key] ?? 0) + count;
      }
    }
  }

  return UsageCoverageSchema.parse({
    totalExecutions,
    withTokens,
    withCost,
    tokenCoverageRate: totalExecutions > 0 ? withTokens / totalExecutions : 0,
    costCoverageRate: totalExecutions > 0 ? withCost / totalExecutions : 0,
    bySource,
  });
}

export function computeStabilityMetrics(passedFlags: readonly boolean[]): StabilityMetrics {
  const k = passedFlags.length;
  const c = passedFlags.filter(Boolean).length;
  const p = k ? c / k : 0;
  return {
    sampleCount: k,
    samplePassedCount: c,
    passAt1: p,
    passPowK: k ? Math.pow(p, k) : 0,
    allSamplesPassed: k > 0 && c === k,
    formula: "empirical_binomial_p_pow_k",
  };
}

export interface BuildEvalReportInput {
  stability?: StabilityMetrics;
  baseline?: SingleAgentBaseline;
  comparison?: readonly WorkflowComparisonEntry[];
  reportId: string;
  mode: EvalMode | "mixed";
  cases: readonly EvalCaseResult[];
  generatedAt?: string;
}

function aggregateInterventions(
  cases: readonly EvalCaseResult[],
): InterventionBreakdown | undefined {
  const items = cases
    .map((c) => c.interventions)
    .filter((i): i is InterventionBreakdown => i !== undefined);
  if (items.length === 0) {
    return undefined;
  }
  const hasHumanActive = items.some(
    (i) => i.humanActiveMs !== null && i.humanActiveMs !== undefined,
  );
  return {
    autoContinueCount: items.reduce((n, i) => n + i.autoContinueCount, 0),
    humanPromptCount: items.reduce((n, i) => n + i.humanPromptCount, 0),
    humanNudgeCount: items.reduce((n, i) => n + i.humanNudgeCount, 0),
    humanHandoffCount: items.reduce((n, i) => n + i.humanHandoffCount, 0),
    humanCorrectionCount: items.reduce((n, i) => n + i.humanCorrectionCount, 0),
    humanApprovalCount: items.reduce((n, i) => n + i.humanApprovalCount, 0),
    humanActiveMs: hasHumanActive
      ? items.reduce((n, i) => n + (i.humanActiveMs ?? 0), 0)
      : null,
    approvalWaitMs: items.reduce((n, i) => n + i.approvalWaitMs, 0),
  };
}

function workerInputPerSuccess(cases: readonly EvalCaseResult[]) {
  let total = 0;
  let successes = 0;
  for (const item of cases) {
    if (item.mode !== cases[0]!.mode || item.comparisonGroup !== cases[0]!.comparisonGroup) return null;
    const input = item.cacheMetrics?.workerInput;
    if (!input?.expected || input.measured !== input.expected || input.normalizedTotalInputTokens == null)
      return null;
    total += input.normalizedTotalInputTokens;
    if (item.passed) successes++;
  }
  return successes ? total / successes : null;
}

export function buildEvalReport(input: BuildEvalReportInput): EvalReport {
  const total = input.cases.length;
  const passed = input.cases.filter((c) => c.passed).length;
  const failed = total - passed;
  const totalDurationMs = input.cases.reduce((acc, c) => acc + c.durationMs, 0);
  const totalWaitMs = input.cases.reduce((acc, c) => acc + (c.waitMs ?? 0), 0);
  const totalActiveMs = input.cases.reduce((acc, c) => acc + (c.activeMs ?? 0), 0);

  const coverages = input.cases
    .map((c) => c.usageCoverage)
    .filter((c): c is UsageCoverage => c !== undefined);

  const single = total === 1 ? input.cases[0] : undefined;
  const sum = (key: "violationCount" | "humanInterventionCount" | "permissionAllowedCount" | "permissionDeniedCount" | "reworkCount") =>
    input.cases.some(c => c[key] !== undefined)
      ? input.cases.reduce((acc, c) => acc + (c[key] ?? 0), 0)
      : undefined;
  const firstPassSamples = input.cases.filter(
    (c) => typeof c.firstPassSucceeded === "boolean",
  );
  const firstPassRate =
    firstPassSamples.length > 0
      ? firstPassSamples.filter((c) => c.firstPassSucceeded === true).length /
        firstPassSamples.length
      : undefined;
  const interventions = aggregateInterventions(input.cases);
  const reportCandidate = {
    schemaVersion: SCHEMA_VERSION,
    reportId: input.reportId,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    mode: input.mode,
    summary: {
      workerInputPerSuccess: workerInputPerSuccess(input.cases),
      ...(input.stability ?? single?.stability),
      baseline: input.baseline ?? single?.baseline,
      ...(input.comparison && input.comparison.length > 0
        ? { comparison: [...input.comparison] }
        : {}),
      ...(interventions ? { interventions } : {}),
      ...(firstPassRate !== undefined ? { firstPassRate } : {}),
      reworkCount: sum("reworkCount"),
      totalViolations: sum("violationCount"),
      humanInterventionCount: sum("humanInterventionCount"),
      permissionAllowedCount: sum("permissionAllowedCount"),
      permissionDeniedCount: sum("permissionDeniedCount"),
      total,
      passed,
      failed,
      passRate: total > 0 ? passed / total : 0,
      totalDurationMs: Math.round(totalDurationMs),
      totalWaitMs: Math.round(totalWaitMs),
      totalActiveMs: Math.round(totalActiveMs),
      ...(coverages.length > 0
        ? { usageCoverage: aggregateUsageCoverage(coverages) }
        : {}),
    },
    cases: [...input.cases],
  };

  return EvalReportSchema.parse(reportCandidate);
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatNullableNum(value: number | null | undefined, suffix = ""): string {
  if (value === null || value === undefined) {
    return "null";
  }
  return `${value}${suffix}`;
}

function formatCost(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return "null";
  }
  return `$${value.toFixed(6)}`;
}

export interface WriteEvalReportOptions {
  baseName?: string;
  archiveHistory?: boolean;
  traceSummaries?: readonly TraceSummary[];
  notes?: readonly string[];
}

export function formatEvalReportMarkdown(
  report: EvalReport,
  options: WriteEvalReportOptions = {},
): string {
  const validated = EvalReportSchema.parse(report);
  const lines: string[] = [];

  lines.push(`# Zimo Eval Report: \`${validated.reportId}\``);
  lines.push("");
  lines.push(`- **Mode**: \`${validated.mode}\``);
  lines.push(`- **Generated At**: \`${validated.generatedAt}\``);
  lines.push(
    `- **Result**: **${validated.summary.passed}/${validated.summary.total} passed** (${formatPct(validated.summary.passRate)}, ${validated.summary.failed} failed)`,
  );
  lines.push(
    `- **Timing**: total=${validated.summary.totalDurationMs}ms | active=${validated.summary.totalActiveMs}ms | wait=${validated.summary.totalWaitMs}ms`,
  );

  const s = validated.summary;
  if (s.workerInputPerSuccess != null)
    lines.push(`- Worker input per successful case (including failed attempts) = ${s.workerInputPerSuccess.toFixed(2)} tokens`);
  const cost = validated.cases.reduce<number | null>((sum, c) => addNullable(sum, c.usage?.costUsd ?? null), null);
  const pct = (v?: number | null) => v == null ? "null" : formatPct(v);
  lines.push("", "## Six-Dimension Scorecard", "",
    "| Pass rate | Stability | Reported cost / coverage | Active / wait | Violations / denied | Human interventions |",
    "| --- | --- | --- | --- | --- | --- |",
    `| ${pct(s.passRate)} | pass@1 ${pct(s.passAt1)}, Pass^k ${pct(s.passPowK)}, k=${s.sampleCount ?? "null"} | ${formatCost(cost)} / ${pct(s.usageCoverage?.costCoverageRate)} | ${s.totalActiveMs}ms / ${s.totalWaitMs}ms | ${s.totalViolations ?? "null"} / ${s.permissionDeniedCount ?? "null"} | ${s.humanInterventionCount ?? "null"} |`);
  if (s.interventions) {
    const iv = s.interventions;
    lines.push("", "## Human Involvement & Rework", "",
      "| Approvals | Nudges | Handoffs | Corrections | Auto-continues | Human active | Approval wait | Rework | First-pass rate |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      `| ${iv.humanApprovalCount} | ${iv.humanNudgeCount} | ${iv.humanHandoffCount} | ${iv.humanCorrectionCount} | ${iv.autoContinueCount} | ${formatNullableNum(iv.humanActiveMs, "ms")} | ${iv.approvalWaitMs}ms | ${s.reworkCount ?? "null"} | ${pct(s.firstPassRate)} |`);
  }
  if (s.comparison && s.comparison.length > 0) {
    lines.push("", "## Workflow Comparison", "",
      "| Mode | Label | Passed | First-pass | Rework | Total / active | Human active | Interventions | Violations | Cost |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const c of s.comparison) {
      lines.push(
        `| ${c.mode} | ${c.label} | ${c.passed === null ? "null" : c.passed ? "PASS" : "FAIL"} | ${c.firstPassSucceeded == null ? "null" : String(c.firstPassSucceeded)} | ${formatNullableNum(c.reworkCount)} | ${formatNullableNum(c.totalDurationMs, "ms")} / ${formatNullableNum(c.activeMs, "ms")} | ${formatNullableNum(c.humanActiveMs, "ms")} | ${formatNullableNum(c.humanInterventionCount)} | ${formatNullableNum(c.violationCount)} | ${formatCost(c.tokenUsage?.costUsd)} |`,
      );
    }
  }
  if (s.baseline) {
    const b = s.baseline;
    lines.push("", "## Single-Agent Baseline", "",
      `${b.worker} · ${b.passed ? "PASS" : "FAIL"} · active ${b.activeMs}ms · violations ${b.violationCount} · net gain ${formatNullableNum(b.netGainPassRate)} · speedup ${formatNullableNum(b.speedupRatio, "x")}`);
  }

  if (validated.summary.usageCoverage) {
    const cov = validated.summary.usageCoverage;
    const sourcesStr =
      Object.entries(cov.bySource)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "none";
    lines.push(
      `- **Usage Coverage**: executions=${cov.totalExecutions} | tokens=${cov.withTokens}/${cov.totalExecutions} (${formatPct(cov.tokenCoverageRate)}) | cost=${cov.withCost}/${cov.totalExecutions} (${formatPct(cov.costCoverageRate)}) | sources=[${sourcesStr}]`,
    );
    lines.push(
      "- **Honesty Guarantee**: Missing token or cost fields remain `null` with explicit `source`/`reason` and are NEVER coerced to `0`.",
    );
  }

  if (options.notes && options.notes.length > 0) {
    lines.push("");
    lines.push("## Notes");
    for (const note of options.notes) {
      lines.push(`- ${note}`);
    }
  }

  // Merge per-worker breakdown from traceSummaries if provided
  if (options.traceSummaries && options.traceSummaries.length > 0) {
    const mergedWorkers = new Map<
      WorkerName,
      {
        worker: WorkerName;
        transports: WorkerTransport[];
        requestCount: number;
        succeededCount: number;
        failedCount: number;
        cancelledCount: number;
        activeMs: number;
        nativeSessionIds: string[];
        inputTokens: number | null;
        outputTokens: number | null;
        cacheTokens: number | null;
        costUsd: number | null;
        sources: string[];
        reasons: string[];
      }
    >();

    for (const summary of options.traceSummaries) {
      for (const workerSummary of Object.values(summary.perWorker)) {
        let entry = mergedWorkers.get(workerSummary.worker);
        if (!entry) {
          entry = {
            worker: workerSummary.worker,
            transports: [],
            requestCount: 0,
            succeededCount: 0,
            failedCount: 0,
            cancelledCount: 0,
            activeMs: 0,
            nativeSessionIds: [],
            inputTokens: null,
            outputTokens: null,
            cacheTokens: null,
            costUsd: null,
            sources: [],
            reasons: [],
          };
          mergedWorkers.set(workerSummary.worker, entry);
        }
        for (const t of workerSummary.transports) {
          pushUnique(entry.transports, t);
        }
        entry.requestCount += workerSummary.requestCount;
        entry.succeededCount += workerSummary.succeededCount;
        entry.failedCount += workerSummary.failedCount;
        entry.cancelledCount += workerSummary.cancelledCount;
        entry.activeMs += workerSummary.activeMs;
        for (const sid of workerSummary.nativeSessionIds) {
          pushUnique(entry.nativeSessionIds, sid);
        }
        entry.inputTokens = addNullable(
          entry.inputTokens,
          workerSummary.usage.inputTokens,
        );
        entry.outputTokens = addNullable(
          entry.outputTokens,
          workerSummary.usage.outputTokens,
        );
        entry.cacheTokens = addNullable(
          entry.cacheTokens,
          workerSummary.usage.cacheTokens,
        );
        entry.costUsd = addNullable(entry.costUsd, workerSummary.usage.costUsd);
        pushUnique(entry.sources, workerSummary.usage.source);
        if (workerSummary.usage.reason) {
          pushUnique(entry.reasons, workerSummary.usage.reason);
        }
      }
    }

    if (mergedWorkers.size > 0) {
      lines.push("");
      lines.push("## Per-Worker Execution & Telemetry Summary");
      lines.push("");
      lines.push(
        "| Worker | Transport | Requests | Succeeded | Active ms | Native Session IDs | Input / Output / Cache Tokens | Cost USD | Usage Source / Reason |",
      );
      lines.push("|---|---|---:|---:|---:|---|---|---:|---|");
      for (const entry of mergedWorkers.values()) {
        const transportStr = entry.transports.join(", ") || "unknown";
        const sessionStr =
          entry.nativeSessionIds.length > 0
            ? entry.nativeSessionIds.map((s) => `\`${s.slice(0, 18)}\``).join(", ")
            : "none";
        const tokenStr = `${formatNullableNum(entry.inputTokens)} / ${formatNullableNum(entry.outputTokens)} / ${formatNullableNum(entry.cacheTokens)}`;
        const sourceReason = [
          entry.sources.join(", "),
          entry.reasons.length > 0 ? `(${entry.reasons.join("; ")})` : "",
        ]
          .filter(Boolean)
          .join(" ");
        lines.push(
          `| \`${entry.worker}\` | \`${transportStr}\` | ${entry.requestCount} | ${entry.succeededCount} | ${entry.activeMs} | ${sessionStr} | ${tokenStr} | ${formatCost(entry.costUsd)} | ${sourceReason} |`,
        );
      }
    }
  }

  lines.push("");
  lines.push("## Cases");
  lines.push("");
  lines.push(
    "| Case ID | Suite | Layer | Status | Duration ms | Active ms | Wait ms | Workers | Assertions |",
  );
  lines.push("|---|---|---:|---|---:|---:|---:|---|---|");

  for (const c of validated.cases) {
    const status = c.passed ? "PASS" : "FAIL";
    const workers = c.workersUsed.length > 0 ? c.workersUsed.join(", ") : "-";
    const passedAssertions = c.assertions.filter((a) => a.passed).length;
    lines.push(
      `| \`${c.caseId}\` | ${c.suite} | L${c.layer} | **${status}** | ${Math.round(c.durationMs)} | ${Math.round(c.activeMs ?? 0)} | ${Math.round(c.waitMs ?? 0)} | ${workers} | ${passedAssertions}/${c.assertions.length} |`,
    );
  }

  for (const c of validated.cases) {
    lines.push("");
    lines.push(`### Case \`${c.caseId}\` (${c.passed ? "PASS" : "FAIL"})`);
    if (c.error) {
      lines.push(`- **Error**: ${c.error}`);
    }
    if (c.tracePath) {
      lines.push(`- **Trace**: \`${c.tracePath}\``);
    }
    const cache = c.cacheMetrics ?? options.traceSummaries?.find(t => t.tracePath === c.tracePath)?.cacheMetrics;
    if (cache) {
      if (cache.workerInput) {
        const { measured, expected, normalizedTotalInputTokens } = cache.workerInput;
        lines.push(`- Worker normalized input: ${normalizedTotalInputTokens ?? "unknown"} tokens (${measured}/${expected} dispatches measured)`);
      }
      lines.push("", "| Source | Total input | Uncached | Read | Created | Hit | Reuse | Stable | Measured USD | Estimated USD | Token coverage | Cache coverage | Cost coverage |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
      for (const [label, m] of Object.entries({ pi_ai: cache.pi_ai, ...cache.workers, "Team Total": cache.team })) {
        lines.push("| " + [label, m.normalizedTotalInputTokens, m.uncachedInputTokens, m.cacheReadTokens,
          m.cacheCreationTokens, pct(m.cacheHitRate), pct(m.sessionReuseRate), pct(m.prefixStabilityRate),
          formatCost(m.measuredCostUsd), formatCost(m.estimatedCostUsd), pct(m.tokenCoverageRate),
          pct(m.cacheCoverageRate), pct(m.costCoverageRate)].map(v => v ?? "null").join(" | ") + " |");
      }
      lines.push("");
    }
    if (c.rounds?.length) {
      lines.push("| Round | Phase | Inter-turn gap (ms) | Prefix SHA-256 |", "|---:|---|---:|---|");
      c.rounds.forEach((round, i) => lines.push(
        `| ${i + 1} | ${round.phase} | ${round.interTurnGapMs ?? "null"} | ${round.prefixHash} |`));
      lines.push("");
    }
    if (c.usage) {
      lines.push(
        `- **Usage**: input=${formatNullableNum(c.usage.inputTokens)}, output=${formatNullableNum(c.usage.outputTokens)}, cache=${formatNullableNum(c.usage.cacheTokens)}, cost=${formatCost(c.usage.costUsd)}, source=\`${c.usage.source}\`${c.usage.reason ? `, reason=\`${c.usage.reason}\`` : ""}`,
      );
    }
    if (c.assertions.length > 0) {
      lines.push("- **Assertions**:");
      for (const a of c.assertions) {
        const scorePart =
          a.score !== undefined && a.score !== null ? ` (score=${a.score})` : "";
        const reasonPart = a.reason ? ` — ${a.reason}` : "";
        lines.push(
          `  - [${a.passed ? "x" : " "}] \`${a.name}\`${scorePart}${reasonPart}`,
        );
      }
    }
    if (c.artifacts.length > 0) {
      lines.push("- **Artifacts**:");
      for (const art of c.artifacts) {
        lines.push(`  - \`${art}\``);
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

export interface WrittenEvalReport {
  archivedJsonPath?: string;
  archivedMarkdownPath?: string;
  jsonPath: string;
  markdownPath: string;
  report: EvalReport;
}

export function writeEvalReport(
  report: EvalReport,
  outDir: string,
  options: WriteEvalReportOptions = {},
): WrittenEvalReport {
  const validated = EvalReportSchema.parse(report);
  const resolvedDir = path.resolve(outDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const baseName = (options.baseName ?? validated.reportId).replace(
    /[^a-zA-Z0-9._-]/g,
    "_",
  );
  const jsonPath = path.join(resolvedDir, `${baseName}.json`);
  const markdownPath = path.join(resolvedDir, `${baseName}.md`);

  for (const c of validated.cases) {
    if (c.tracePath) c.cacheMetrics ??= options.traceSummaries?.find(t => t.tracePath === c.tracePath)?.cacheMetrics;
  }
  validated.summary.workerInputPerSuccess = workerInputPerSuccess(validated.cases);
  const json = `${JSON.stringify(validated, null, 2)}\n`;
  fs.writeFileSync(jsonPath, json, "utf8");
  const markdown = formatEvalReportMarkdown(validated, options);
  fs.writeFileSync(markdownPath, markdown, "utf8");

  const archive: Pick<WrittenEvalReport, "archivedJsonPath" | "archivedMarkdownPath"> = {};
  if (options.archiveHistory !== false) {
    const dir = path.join(resolvedDir, "history");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
    const prefix = path.join(dir, `${baseName}-${stamp}-${randomBytes(3).toString("hex")}`);
    archive.archivedJsonPath = prefix + ".json";
    archive.archivedMarkdownPath = prefix + ".md";
    fs.writeFileSync(archive.archivedJsonPath, json, { flag: "wx" });
    fs.writeFileSync(archive.archivedMarkdownPath, markdown, { flag: "wx" });
  }
  return {
    ...archive,
    jsonPath,
    markdownPath,
    report: validated,
  };
}

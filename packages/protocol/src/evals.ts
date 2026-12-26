import { z } from "zod";
import { SchemaVersionSchema } from "./constants.js";
import { UsageSourceSchema, WorkerNameSchema } from "./enums.js";
import { UsageSchema } from "./usage.js";

export const EvalLayerSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);
export type EvalLayer = z.infer<typeof EvalLayerSchema>;

export const EvalModeSchema = z.enum(["offline", "live"]);
export type EvalMode = z.infer<typeof EvalModeSchema>;

export const EvalAssertionResultSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  score: z.number().min(0).max(1).nullable().optional(),
  reason: z.string().optional(),
});
export type EvalAssertionResult = z.infer<typeof EvalAssertionResultSchema>;

export const UsageCoverageSchema = z.object({
  totalExecutions: z.number().int().nonnegative(),
  withTokens: z.number().int().nonnegative(),
  withCost: z.number().int().nonnegative(),
  tokenCoverageRate: z.number().min(0).max(1),
  costCoverageRate: z.number().min(0).max(1),
  bySource: z.partialRecord(UsageSourceSchema, z.number().int().nonnegative()),
});
export type UsageCoverage = z.infer<typeof UsageCoverageSchema>;

export const StabilityMetricsSchema = z.object({
  sampleCount: z.number().int().min(1),
  samplePassedCount: z.number().int().nonnegative(),
  passAt1: z.number().min(0).max(1),
  passPowK: z.number().min(0).max(1),
  allSamplesPassed: z.boolean(),
  formula: z.literal("empirical_binomial_p_pow_k").default("empirical_binomial_p_pow_k"),
});
export type StabilityMetrics = z.infer<typeof StabilityMetricsSchema>;

export const SingleAgentBaselineSchema = z.object({
  worker: WorkerNameSchema,
  passed: z.boolean(),
  score: z.number().min(0).max(1).nullable().optional(),
  durationMs: z.number().nonnegative(),
  activeMs: z.number().nonnegative().default(0),
  violationCount: z.number().int().nonnegative().default(0),
  netGainPassRate: z.number().nullable().optional(),
  speedupRatio: z.number().nullable().optional(),
});
export type SingleAgentBaseline = z.infer<typeof SingleAgentBaselineSchema>;

export const InterventionBreakdownSchema = z.object({
  autoContinueCount: z.number().int().nonnegative().default(0),
  humanPromptCount: z.number().int().nonnegative().default(0),
  humanNudgeCount: z.number().int().nonnegative().default(0),
  humanHandoffCount: z.number().int().nonnegative().default(0),
  humanCorrectionCount: z.number().int().nonnegative().default(0),
  humanApprovalCount: z.number().int().nonnegative().default(0),
  /** Measured hands-on human time in ms; null when unmeasured (never substitute approvalWaitMs). */
  humanActiveMs: z.number().nonnegative().nullable().optional(),
  approvalWaitMs: z.number().nonnegative().default(0),
});
export type InterventionBreakdown = z.infer<typeof InterventionBreakdownSchema>;

export const WorkflowComparisonEntrySchema = z.object({
  mode: z.enum(["single-agent", "manual-coordinated", "zimo"]),
  label: z.string().min(1),
  passed: z.boolean().nullable(),
  firstPassSucceeded: z.boolean().nullable().optional(),
  reworkCount: z.number().int().nonnegative().nullable().optional(),
  totalDurationMs: z.number().nonnegative().nullable().optional(),
  activeMs: z.number().nonnegative().nullable().optional(),
  humanActiveMs: z.number().nonnegative().nullable().optional(),
  humanInterventionCount: z.number().int().nonnegative().nullable().optional(),
  interventions: InterventionBreakdownSchema.optional(),
  tokenUsage: UsageSchema.nullable().optional(),
  violationCount: z.number().int().nonnegative().nullable().optional(),
});
export type WorkflowComparisonEntry = z.infer<typeof WorkflowComparisonEntrySchema>;

const evalCounters = {
  humanInterventionCount: z.number().int().nonnegative().optional(),
  interventions: InterventionBreakdownSchema.optional(),
  reworkCount: z.number().int().nonnegative().optional(),
  firstPassSucceeded: z.boolean().nullable().optional(),
  permissionAllowedCount: z.number().int().nonnegative().optional(),
  permissionDeniedCount: z.number().int().nonnegative().optional(),
  baseline: SingleAgentBaselineSchema.optional(),
};

const metric = z.number().nonnegative().nullable();
export const CacheMetricsSchema = z.object({
  normalizedTotalInputTokens: metric, uncachedInputTokens: metric,
  cacheReadTokens: metric, cacheCreationTokens: metric, cacheHitRate: metric,
  sessionReuseRate: metric, prefixStabilityRate: metric,
  measuredCostUsd: metric, estimatedCostUsd: metric,
  tokenCoverageRate: metric, cacheCoverageRate: metric, costCoverageRate: metric,
});
export const CacheBreakdownSchema = z.object({
  workerInput: z.object({
    measured: z.number().int().nonnegative(),
    expected: z.number().int().nonnegative(),
    normalizedTotalInputTokens: metric,
  }).optional(),
  pi_ai: CacheMetricsSchema, workers: z.record(z.string(), CacheMetricsSchema), team: CacheMetricsSchema,
});
export type CacheBreakdown = z.infer<typeof CacheBreakdownSchema>;

export const EvalCaseResultSchema = z.object({
  cacheMetrics: CacheBreakdownSchema.optional(),
  rounds: z.array(z.object({ phase: z.enum(["cold", "warm"]), interTurnGapMs: metric,
    usage: UsageSchema, prefixHash: z.string() })).optional(),
  ...evalCounters,
  violationCount: z.number().int().nonnegative().optional(),
  violations: z.array(z.string()).optional(),
  stability: StabilityMetricsSchema.optional(),
  caseId: z.string().min(1),
  suite: z.string().min(1),
  comparisonGroup: z.string().min(1).optional(),
  layer: EvalLayerSchema,
  mode: EvalModeSchema,
  passed: z.boolean(),
  score: z.number().min(0).max(1).nullable().optional(),
  durationMs: z.number().nonnegative(),
  waitMs: z.number().nonnegative().optional(),
  activeMs: z.number().nonnegative().optional(),
  workersUsed: z.array(WorkerNameSchema).default([]),
  assertions: z.array(EvalAssertionResultSchema).default([]),
  usage: UsageSchema.nullable().optional(),
  usageCoverage: UsageCoverageSchema.optional(),
  tracePath: z.string().min(1).optional(),
  artifacts: z.array(z.string().min(1)).default([]),
  error: z.string().nullable().optional(),
});
export type EvalCaseResult = z.infer<typeof EvalCaseResultSchema>;

export const EvalReportSummarySchema = z.object({
  workerInputPerSuccess: metric.optional(),
  ...evalCounters,
  firstPassRate: z.number().min(0).max(1).nullable().optional(),
  comparison: z.array(WorkflowComparisonEntrySchema).optional(),
  totalViolations: z.number().int().nonnegative().optional(),
  ...StabilityMetricsSchema.partial().shape,
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(1),
  totalDurationMs: z.number().nonnegative(),
  totalWaitMs: z.number().nonnegative().default(0),
  totalActiveMs: z.number().nonnegative().default(0),
  usageCoverage: UsageCoverageSchema.optional(),
});
export type EvalReportSummary = z.infer<typeof EvalReportSummarySchema>;

export const EvalReportSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  reportId: z.string().min(1),
  generatedAt: z.iso.datetime({ offset: true }),
  mode: z.enum(["offline", "live", "mixed"]),
  summary: EvalReportSummarySchema,
  cases: z.array(EvalCaseResultSchema),
});
export type EvalReport = z.infer<typeof EvalReportSchema>;

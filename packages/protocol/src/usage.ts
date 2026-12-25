import { z } from "zod";
import { UsageSourceSchema } from "./enums.js";

export const QualityGradeSchema = z.enum(["S", "A", "B", "C", "D", "F"]);
export type QualityGrade = z.infer<typeof QualityGradeSchema>;

export const UsageSchema = z.object({
  uncachedInputTokens: z.number().int().nonnegative().nullable().optional(),
  normalizedTotalInputTokens: z.number().int().nonnegative().nullable().optional(),
  inputSemantics: z.enum(["exclusive_of_cache", "inclusive_of_cache_read", "unknown"]).optional(),
  usageScope: z.enum(["execution_delta", "session_cumulative"]).optional(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cacheTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  measuredCostUsd: z.number().nonnegative().nullable().optional(),
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  source: UsageSourceSchema,
  reason: z.string().nullable(),
  cacheReadTokens: z.number().int().nonnegative().nullable().optional(),
  cacheCreationTokens: z.number().int().nonnegative().nullable().optional(),
  reasoningTokens: z.number().int().nonnegative().nullable().optional(),
  costSource: z.string().nullable().optional(),
  costEstimated: z.boolean().optional(),
  model: z.string().nullable().optional(),
  contextFillPct: z.number().min(0).max(1000).nullable().optional(),
  contextWindowTokens: z.number().int().positive().nullable().optional(),
  qualityScore: z.number().min(0).max(100).nullable().optional(),
  qualityGrade: QualityGradeSchema.nullable().optional(),
  enrichedBy: z.enum(["acp", "token_optimizer"]).optional(),
});

export type Usage = z.infer<typeof UsageSchema>;

export function createUnavailableUsage(reason: string): Usage {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
    costUsd: null,
    source: "unavailable",
    reason,
  };
}

export function normalizeUsageMetrics(usage: Usage) {
  const { inputTokens: input, cacheReadTokens: read, cacheCreationTokens: write } = usage;
  let normalizedTotalInputTokens = usage.normalizedTotalInputTokens ?? null;
  let uncachedInputTokens = usage.uncachedInputTokens ?? null;
  if (input != null && usage.inputSemantics === "exclusive_of_cache") {
    normalizedTotalInputTokens = input + (read ?? 0) + (write ?? 0);
    uncachedInputTokens = input;
  } else if (input != null && usage.inputSemantics === "inclusive_of_cache_read") {
    normalizedTotalInputTokens = input + (write ?? 0);
    uncachedInputTokens = Math.max(0, input - (read ?? 0));
  }
  return {
    normalizedTotalInputTokens, uncachedInputTokens,
    cacheReadTokens: read ?? null, cacheCreationTokens: write ?? null,
    cacheHitRate: read != null && normalizedTotalInputTokens != null && normalizedTotalInputTokens > 0
      ? read / normalizedTotalInputTokens : null,
    measuredCostUsd: usage.measuredCostUsd !== undefined
      ? usage.measuredCostUsd : usage.costEstimated ? null : usage.costUsd,
    estimatedCostUsd: usage.estimatedCostUsd !== undefined
      ? usage.estimatedCostUsd : usage.costEstimated ? usage.costUsd : null,
  };
}

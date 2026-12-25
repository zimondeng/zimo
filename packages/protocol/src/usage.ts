import { z } from "zod";
import { UsageSourceSchema } from "./enums.js";

export const QualityGradeSchema = z.enum(["S", "A", "B", "C", "D", "F"]);
export type QualityGrade = z.infer<typeof QualityGradeSchema>;

export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cacheTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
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

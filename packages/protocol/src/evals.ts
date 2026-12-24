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

export const EvalCaseResultSchema = z.object({
  caseId: z.string().min(1),
  suite: z.string().min(1),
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

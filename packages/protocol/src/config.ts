import { z } from "zod";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  SCHEMA_VERSION,
  SchemaVersionSchema,
} from "./constants.js";
import { ExecutionModeSchema, WorkerNameSchema } from "./enums.js";

export const RunnerLlmApiSchema = z.enum([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
]);

export type RunnerLlmApi = z.infer<typeof RunnerLlmApiSchema>;

export const RunnerLlmConfigSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    api: RunnerLlmApiSchema.optional(),
    cacheRetention: z.enum(["short", "long", "none"]).optional(),
    promptCacheKeyMode: z.enum(["auto", "enabled", "disabled"]).optional(),
    softCompactRatio: z.number().positive().max(0.95).optional(),
    baseUrl: z.url().optional(),
    apiKeyEnv: z.string().min(1),
    contextWindow: z.number().int().positive().optional(),
    maxTurns: z.number().int().positive().optional(),
  })
  .strict();

export type RunnerLlmConfig = z.infer<typeof RunnerLlmConfigSchema>;

export const ModelProfileConfigSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1).optional(),
    provider: z.string().min(1),
    model: z.string().min(1),
    api: RunnerLlmApiSchema.optional(),
    baseUrl: z.url().optional(),
    apiKeyEnv: z.string().min(1),
    contextWindow: z.number().int().positive().optional(),
  })
  .strict();

export type ModelProfileConfig = z.infer<typeof ModelProfileConfigSchema>;

export const WorkerEffortSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);

export const WorkerConfigOverrideSchema = z
  .object({
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().optional(),
    preferAcp: z.boolean().default(true),
    binaryPath: z.string().min(1).optional(),
    defaultModel: z.string().trim().min(1).regex(/^[^-\s\x00-\x1f\x7f][^\x00-\x1f\x7f]*$/).optional(),
    effort: WorkerEffortSchema.optional(),
    maxMode: ExecutionModeSchema.optional(),
  })
  .strict();

export type WorkerConfigOverride = z.infer<typeof WorkerConfigOverrideSchema>;

export const ZimoDefaultsConfigSchema = z
  .object({
    timeoutMs: z.number().int().positive().default(DEFAULT_DISPATCH_TIMEOUT_MS),
    cancelGracePeriodMs: z
      .number()
      .int()
      .nonnegative()
      .default(DEFAULT_CANCEL_GRACE_PERIOD_MS),
    approvalExpiryMs: z.number().int().positive().optional(),
  })
  .strict();

export type ZimoDefaultsConfig = z.infer<typeof ZimoDefaultsConfigSchema>;

export const TokenOptimizerConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    repoDir: z.string().min(1).optional(),
    pythonPath: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().default(12_000),
    enrichOnFinish: z.boolean().default(true),
  })
  .strict();

export type TokenOptimizerConfig = z.infer<typeof TokenOptimizerConfigSchema>;

export const ZimoConfigSchema = z
  .object({
    schemaVersion: SchemaVersionSchema.default(SCHEMA_VERSION),
    allowedWorkspaces: z.array(z.string().min(1)).default([]),
    runner: RunnerLlmConfigSchema.optional(),
    modelProfiles: z.array(ModelProfileConfigSchema).optional(),
    skillsDirs: z.array(z.string().min(1)).optional(),
    extensions: z.array(z.string().min(1)).optional(),
    systemPromptPath: z.string().min(1).optional(),
    mcpConfigPath: z.string().min(1).optional(),
    pluginsConfigPath: z.string().min(1).optional(),
    workers: z
      .partialRecord(WorkerNameSchema, WorkerConfigOverrideSchema)
      .optional(),
    defaults: ZimoDefaultsConfigSchema.optional(),
    tokenOptimizer: TokenOptimizerConfigSchema.optional(),
  })
  .strict();

export type ZimoConfig = z.infer<typeof ZimoConfigSchema>;

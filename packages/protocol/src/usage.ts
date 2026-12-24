import { z } from "zod";
import { UsageSourceSchema } from "./enums.js";

export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cacheTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  source: UsageSourceSchema,
  reason: z.string().nullable(),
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

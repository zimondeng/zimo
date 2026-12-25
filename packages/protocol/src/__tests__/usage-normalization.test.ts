import { expect, it } from "vitest";
import { createUnavailableUsage, normalizeUsageMetrics } from "../usage.js";

const missing = createUnavailableUsage("missing");
it.each(["Anthropic", "OpenAI/Codex", "Grok"])("%s counts reads and writes once", (name) => {
  const exclusive = name === "Anthropic";
  expect(normalizeUsageMetrics({ ...missing,
    inputTokens: exclusive ? 30 : 90, cacheReadTokens: 60, cacheCreationTokens: 10,
    inputSemantics: exclusive ? "exclusive_of_cache" : "inclusive_of_cache_read",
    costEstimated: true, costUsd: 1,
  })).toMatchObject({ normalizedTotalInputTokens: 100, uncachedInputTokens: 30,
    cacheHitRate: 0.6, measuredCostUsd: null, estimatedCostUsd: 1 });
});
it("keeps missing and ambiguous counters unknown", () => {
  expect(Object.values(normalizeUsageMetrics(missing)).every(x => x === null)).toBe(true);
  expect(normalizeUsageMetrics({ ...missing, cacheTokens: 42 }).cacheReadTokens).toBeNull();
});

import { expect, it } from "vitest";
import { loadZimoConfig, resolvePiProvider } from "@zimo/runner";
import { cacheWorkflow } from "../harness/cache-workflow.js";
import { resolveEvalReportsDir } from "../harness/fixture-workspace.js";
import { buildEvalReport, writeEvalReport } from "../report.js";

it.skipIf(process.env.ZIMO_LIVE_CACHE_EVAL !== "1")("live Runner cache A/B/C with controlled mock workers", async () => {
  const remaining = Number(process.env.ZIMO_LIVE_MAX_BUDGET_USD ?? "2.0");
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("Invalid ZIMO_LIVE_MAX_BUDGET_USD");
  const config = loadZimoConfig();
  if (!config.runner) throw new Error("Configure a priced Runner model first");
  const budget = { remaining, runtime: resolvePiProvider(config.runner) };
  const cases = [];
  for (const group of ["A", "B", "C"] as const) cases.push(await cacheWorkflow(group, budget));
  writeEvalReport(buildEvalReport({ reportId: "live-cache-ab", mode: "live", cases }),
    resolveEvalReportsDir(), { notes: ["Paid Runner only. Fixture workers are deterministic mocks."] });
  expect(cases.every(c => c.passed)).toBe(true);
});

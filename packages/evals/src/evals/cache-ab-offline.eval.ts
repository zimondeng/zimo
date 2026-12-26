import { expect, it } from "vitest";
import { cacheWorkflow } from "../harness/cache-workflow.js";
import { resolveEvalReportsDir } from "../harness/fixture-workspace.js";
import { buildEvalReport, writeEvalReport } from "../report.js";

it("A fresh vs B affinity vs C affinity and stable prefix", async () => {
  const cases = [];
  for (const group of ["A", "B", "C"] as const) cases.push(await cacheWorkflow(group));
  const report = buildEvalReport({ reportId: "cache-ab-offline", mode: "offline", cases });
  expect(report.summary.workerInputPerSuccess).toBeNull();
  for (const row of cases) expect(row.cacheMetrics?.workerInput?.normalizedTotalInputTokens).toBeGreaterThan(0);
  writeEvalReport(report,
    resolveEvalReportsDir(), { notes: ["Simulated tokens and USD. Per million tokens input $1, read $0.10, output $3."] });
  console.table(cases.map(c => ({ group: c.caseId, passed: c.passed, violations: c.violationCount, ...c.cacheMetrics!.team })));
  for (const c of cases) expect(c, c.violations?.join(", ")).toMatchObject({ passed: true, violationCount: 0 });
  const [a, b, c] = cases.map(x => x.cacheMetrics!.team);
  expect(b!.sessionReuseRate).toBeGreaterThan(a!.sessionReuseRate!);
  expect(c!.prefixStabilityRate).toBe(1);
  expect(c!.uncachedInputTokens).toBeLessThan(0.8 * a!.uncachedInputTokens!);
  expect(c!.estimatedCostUsd).toBeLessThan(0.8 * a!.estimatedCostUsd!);
});

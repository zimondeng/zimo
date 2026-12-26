import type { CacheBreakdown } from "@zimo/protocol";
import { expect, it } from "vitest";
import { cacheWorkflow } from "../harness/cache-workflow.js";
import { resolveEvalReportsDir } from "../harness/fixture-workspace.js";
import { buildEvalReport, writeEvalReport } from "../report.js";

it("isolates prefix placement at equal input and session affinity", async () => {
  const groups = ["early", "late"] as const;
  const metrics = new Map<string, CacheBreakdown>();
  for (const group of process.env.ZIMO_PREFIX_REVERSE === "1" ? [...groups].reverse() : groups) {
    const row = await cacheWorkflow(group);
    const report = buildEvalReport({ reportId: "prefix-" + group, mode: "offline", cases: [row] });
    writeEvalReport(report, resolveEvalReportsDir(), { notes: [
      "Offline simulation. Move the round marker before or after the system block. Only identical leading blocks are cached.",
      "USD per million tokens: input 1, read 0.10, output 3.",
    ] });
    expect(report.summary).toMatchObject({ passRate: 1, firstPassRate: 0, reworkCount: 1, humanInterventionCount: 2 });
    expect(report.summary.workerInputPerSuccess).toBeGreaterThan(0);
    expect(row.rounds).toHaveLength(5);
    expect(row.rounds![0]!.usage.cacheReadTokens).toBe(0);
    for (const round of row.rounds!.slice(1)) {
      if (group === "late") expect(round.usage.cacheReadTokens).toBeGreaterThan(0);
      else expect(round.usage.cacheReadTokens).toBe(0);
    }
    expect(row.cacheMetrics).toMatchObject({ workerInput: { measured: 5, expected: 5 },
      team: { sessionReuseRate: 0.4, tokenCoverageRate: 1, cacheCoverageRate: 1, costCoverageRate: 1 },
      pi_ai: { prefixStabilityRate: group === "early" ? 0 : 1, cacheCreationTokens: 0 } });
    metrics.set(group, row.cacheMetrics!);
  }
  const early = metrics.get("early")!, late = metrics.get("late")!;
  expect(late.workers).toEqual(early.workers);
  expect(late.pi_ai.normalizedTotalInputTokens).toBe(early.pi_ai.normalizedTotalInputTokens);
  expect(late.pi_ai.uncachedInputTokens).toBeLessThan(early.pi_ai.uncachedInputTokens!);
  expect(late.pi_ai.estimatedCostUsd).toBeLessThan(early.pi_ai.estimatedCostUsd!);
});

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

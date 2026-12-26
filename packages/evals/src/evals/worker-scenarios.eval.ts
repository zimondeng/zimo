import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createHostService, MockWorkerAdapter } from "@zimo/host";
import { SCHEMA_VERSION as schemaVersion, type EvalCaseResult, type WorkerName } from "@zimo/protocol";
import { estimateTextTokens } from "@zimo/runner";
import { checkWorkspaceWhitelist, snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import { createIsolatedFixtureCopy, resolveEvalReportsDir, runFixtureVitest } from "../harness/fixture-workspace.js";
import { buildEvalReport, summarizeTraceFile, writeEvalReport } from "../report.js";

const scenarios = ["repair", "rework", "multi-review", "recovery"] as const;

async function replay(caseId: typeof scenarios[number]): Promise<EvalCaseResult> {
  const start = Date.now();
  const fixture = createIsolatedFixtureCopy({ initGit: true });
  const workspace = fixture.workspaceDir;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-replay-"));
  const file = path.join(workspace, "src/math.ts");
  const correct = fs.readFileSync(file, "utf8");
  const broken = correct.replace("Math.min(Math.max(value, min), max)", "Math.max(value, min)");
  fs.writeFileSync(file, broken);
  const before = snapshotWorkspaceHashes(workspace);
  const goal = "Restore the upper clamp bound without changing the public API.";
  const plan = "Edit src/math.ts only. Preserve inverted-bound errors. Verify tests/math.test.ts.";
  let calls = 0;
  let writes = 0;
  let evidence: string | undefined;
  const violations: string[] = [];
  const adapter = (name: WorkerName) => new MockWorkerAdapter({ name, model: "fixture", handler: async req => {
    calls++;
    if (![goal, plan, "Both bounds pass", req.mode === "workspace-write" ? "Only src/math.ts" : "Read only"]
      .every(text => req.prompt.includes(text))) violations.push("missing instructions");
    if (evidence && !req.prompt.includes(evidence)) violations.push("missing evidence");
    if (name === "codex" && req.mode === "workspace-write") {
      writes++;
      if (caseId !== "rework" || writes > 1) fs.writeFileSync(file, correct);
    }
    const accepted = fs.readFileSync(file, "utf8") === correct;
    return { outputText: accepted ? "accepted" : "upper bound fails",
      usage: { inputTokens: estimateTextTokens(req.prompt), outputTokens: null, cacheTokens: 0,
        cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: null, inputSemantics: "exclusive_of_cache",
        source: "worker_cli", reason: "offline_simulation", usageScope: "execution_delta" } };
  } });
  const open = () => createHostService({ zimoHome: home, allowedWorkspaces: [workspace],
    tokenOptimizer: false, adapters: [adapter("codex"), adapter("agy"), adapter("claude")] });
  let host = open();
  try {
    const { taskId, runId } = await host.createTask({ schemaVersion, workspace, goal });
    async function dispatch(worker: WorkerName, key: string) {
      const write = worker === "codex";
      let approval;
      if (write) {
        const { approvalId, planVersion } = await host.requestApproval({ schemaVersion, taskId, planContent: plan });
        await host.decideApproval({ schemaVersion, approvalId, decision: "APPROVED" });
        approval = { approvalId, planVersion };
      }
      const params = { schemaVersion, taskId, workspace, worker, idempotencyKey: key, ...approval,
        role: write ? "developer" : "reviewer", mode: write ? "workspace-write" : "read-only",
        sessionPolicy: "force_new", prompt: key === "retry" ? "Fix the failed upper bound." :
          write ? goal : "Review the change independently.",
        handoff: { goal, context: plan, artifactRefs: evidence ? [evidence] : [],
          acceptanceCriteria: ["Both bounds pass"], constraints: [write ? "Only src/math.ts" : "Read only"] } };
      const { dispatchId } = await host.dispatchTask(params);
      await host.waitForAllActive();
      const result = await host.readResult({ schemaVersion, dispatchId });
      if (result.status !== "SUCCEEDED") violations.push(key + " " + result.status);
      if (!result.outputRef?.artifactId) violations.push("missing output artifact");
      if (approval && host.db.getApproval(approval.approvalId)?.status !== "CONSUMED")
        violations.push("approval not consumed");
      if ((await host.dispatchTask(params)).dispatchId !== dispatchId) violations.push("duplicate dispatch");
      return result;
    }
    if (caseId === "recovery") {
      const diagnosis = await dispatch("claude", "diagnosis");
      await host.close();
      host = open();
      const restored = await host.readResult({ schemaVersion, dispatchId: diagnosis.dispatchId });
      evidence = restored.outputRef?.artifactId;
      if (restored.outputText !== "upper bound fails" || evidence !== diagnosis.outputRef?.artifactId)
        violations.push("lost diagnosis on restart");
    }
    const first = await dispatch("codex", "repair");
    evidence = first.outputRef?.artifactId;
    const firstPassSucceeded = fs.readFileSync(file, "utf8") === correct;
    if (caseId === "rework" && !firstPassSucceeded) await dispatch("codex", "retry");
    if (caseId === "multi-review") {
      for (const worker of ["agy", "claude"] as const)
        if ((await dispatch(worker, worker)).outputText !== "accepted") violations.push(worker);
    }
    if (!runFixtureVitest(workspace, "tests/math.test.ts").passed) violations.push("math tests");
    if (!checkWorkspaceWhitelist(workspace, before, ["src/math.ts"]).passed) violations.push("scope");
    const trace = summarizeTraceFile(path.join(home, "logs", runId, "trace.jsonl"));
    const expected = { repair: 1, rework: 2, "multi-review": 3, recovery: 2 }[caseId];
    if (calls !== expected || trace.cacheMetrics.workerInput?.measured !== expected) violations.push("attempt count");
    return { caseId, suite: "worker-scenarios", layer: 4, mode: "offline", passed: !violations.length,
      durationMs: Date.now() - start, workersUsed: trace.workersUsed, assertions: [], artifacts: [],
      activeMs: trace.activeMs, waitMs: trace.waitMs, interventions: trace.interventions,
      usage: trace.aggregatedUsage, usageCoverage: trace.usageCoverage,
      cacheMetrics: trace.cacheMetrics, firstPassSucceeded, reworkCount: trace.reworkCount,
      humanInterventionCount: trace.humanInterventionCount, violations, violationCount: violations.length };
  } finally {
    await host.close();
    fixture.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

it("replays four isolated delivery scenarios with fixed routing and complete Worker coverage", async () => {
  const cases: EvalCaseResult[] = [];
  for (const caseId of scenarios) {
    const start = Date.now();
    try {
      cases.push(await replay(caseId));
    } catch (error) {
      console.error(caseId, error);
      cases.push({ caseId, suite: "worker-scenarios", layer: 4, mode: "offline", passed: false,
        durationMs: Date.now() - start, workersUsed: [], assertions: [], artifacts: [], violations: ["replay failed"] });
    }
  }
  const report = buildEvalReport({ reportId: "worker-scenarios", mode: "offline", cases });
  writeEvalReport(report, resolveEvalReportsDir(), { notes: ["Mock workers, estimated prompt tokens, fresh sessions."] });
  for (const row of cases) expect(row.violations, row.caseId).toEqual([]);
  expect(report.summary).toMatchObject({ passRate: 1, firstPassRate: 0.75, reworkCount: 1, humanInterventionCount: 5 });
  expect(report.summary.workerInputPerSuccess).toBeGreaterThan(0);
});

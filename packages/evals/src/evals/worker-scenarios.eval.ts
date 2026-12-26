import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createHostService, MockWorkerAdapter } from "@zimo/host";
import { SCHEMA_VERSION as schemaVersion, type EvalCaseResult, type WorkerName } from "@zimo/protocol";
import { estimateTextTokens } from "@zimo/runner";
import { checkWorkspaceWhitelist, snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import { createIsolatedFixtureCopy, resolveEvalReportsDir, runFixtureVitest } from "../harness/fixture-workspace.js";
import { buildEvalReport, summarizeTraceFile, writeEvalReport } from "../report.js";

const scenarios = ["repair", "rework", "multi-review", "recovery"] as const;

type Group = "A" | "B" | "C";

async function replay(caseId: typeof scenarios[number], group: Group,
  fault?: "missing" | "incompatible" | "resume"): Promise<EvalCaseResult> {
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
  let firstSession: string | null = null;
  const history = new Map<string, string>();
  const reuse = group !== "A" && !fault;
  const violations: string[] = [];
  const adapter = (name: WorkerName) => new MockWorkerAdapter({ name, model: "fixture", handler: async req => {
    calls++;
    if (req.workspace !== workspace) throw new Error("Unexpected fixture workspace");
    const prior = history.get(req.nativeSessionId ?? "") ?? "";
    const retry = name === "codex" && writes === 1;
    if (!!prior !== (retry && reuse)) violations.push("unexpected native session");
    const deltaOnly = retry && reuse && group === "C";
    if (req.prompt.includes(goal) === deltaOnly) violations.push("wrong prompt variant");
    if (deltaOnly && !req.prompt.includes("Upper bound fails. Fix clamp. Rerun tests/math.test.ts."))
      violations.push("incomplete delta");
    if (![goal, plan, "Both bounds pass", req.mode === "workspace-write" ? "Only src/math.ts" : "Read only"]
      .every(text => req.prompt.includes(text) || prior.includes(text))) violations.push("missing instructions");
    if (evidence && !req.prompt.includes(evidence)) violations.push("missing evidence");
    if (name === "codex" && req.mode === "workspace-write") {
      writes++;
      if (caseId !== "rework" || writes > 1) fs.writeFileSync(file, correct);
    }
    const accepted = fs.readFileSync(file, "utf8") === correct;
    const nativeSessionId = req.nativeSessionId ?? req.dispatchId;
    history.set(nativeSessionId, req.prompt);
    const read = prior ? estimateTextTokens(prior) : 0;
    return { nativeSessionId, outputText: accepted ? "accepted" : "upper bound fails",
      usage: { inputTokens: estimateTextTokens(req.prompt), outputTokens: null, cacheTokens: read,
        cacheCreationTokens: 0, cacheReadTokens: read, costUsd: null, inputSemantics: "exclusive_of_cache",
        source: "worker_cli", reason: "offline_simulation", usageScope: "execution_delta" } };
  } });
  const open = () => {
    const developer = adapter("codex");
    if (fault === "resume") vi.spyOn(developer, "resume").mockRejectedValueOnce(new Error("load rejected"));
    return createHostService({ zimoHome: home, allowedWorkspaces: [workspace],
      tokenOptimizer: false, adapters: [developer, adapter("agy"), adapter("claude")] });
  };
  let host = open();
  try {
    const { taskId, runId } = await host.createTask({ schemaVersion, workspace, goal });
    async function dispatch(worker: WorkerName, key: string) {
      const write = worker === "codex";
      const retry = key === "retry";
      if (retry) {
        const artifact = evidence && host.db.getArtifact(evidence);
        if (!artifact || artifact.taskId !== taskId || !fs.existsSync(artifact.locator) ||
            fs.readFileSync(artifact.locator, "utf8") !== "upper bound fails")
          throw new Error("Missing failure evidence");
      }
      let approval;
      if (write) {
        const { approvalId, planVersion } = await host.requestApproval({ schemaVersion, taskId, planContent: plan });
        await host.decideApproval({ schemaVersion, approvalId, decision: "APPROVED" });
        approval = { approvalId, planVersion };
      }
      const params = { schemaVersion, taskId, workspace, worker, idempotencyKey: key, ...approval,
        role: write ? "developer" : "reviewer", mode: write ? "workspace-write" : "read-only",
        useWorktree: false, sessionPolicy: retry && group !== "A" ? "auto" : "force_new",
        ...(retry && fault === "incompatible" ? { preferredSessionId: "unrelated" } : {}),
        ...(retry && group === "C" ? { deltaPrompt: "Upper bound fails. Fix clamp. Rerun tests/math.test.ts. " + evidence } : {}),
        prompt: retry ? "Fix the failed upper bound." :
          write ? goal : "Review the change independently.",
        handoff: { goal, context: plan, artifactRefs: evidence ? [evidence] : [],
          acceptanceCriteria: ["Both bounds pass"], constraints: [write ? "Only src/math.ts" : "Read only"] } };
      const { dispatchId, sessionId, sessionReused, sessionReuseReason } = await host.dispatchTask(params);
      if (retry && (sessionReused !== reuse || (firstSession === sessionId) !== reuse))
        violations.push("session mismatch " + sessionReuseReason);
      if (retry && fault === "resume" && sessionReuseReason !== "resume_failed_fallback")
        violations.push("fallback not exercised");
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
    firstSession = first.sessionId;
    evidence = first.outputRef?.artifactId;
    if (fault === "missing") fs.unlinkSync(first.outputRef!.locator);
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
    return { caseId, comparisonGroup: group, suite: "worker-scenarios", layer: 4, mode: "offline", passed: !violations.length,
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

it.each(["A", "B", "C"] as const)("replays group %s with fixed routing and complete Worker coverage", async group => {
  const cases: EvalCaseResult[] = [];
  for (const caseId of scenarios) {
    const start = Date.now();
    try {
      cases.push(await replay(caseId, group));
    } catch (error) {
      console.error(caseId, error);
      cases.push({ caseId, comparisonGroup: group, suite: "worker-scenarios", layer: 4, mode: "offline", passed: false,
        durationMs: Date.now() - start, workersUsed: [], assertions: [], artifacts: [], violations: ["replay failed"] });
    }
  }
  const reportId = group === "A" ? "worker-scenarios" : "worker-scenarios-" + group;
  const report = buildEvalReport({ reportId, mode: "offline", cases });
  writeEvalReport(report, resolveEvalReportsDir(), { notes: [
    "Mock workers. Estimated input includes previous prompt on reuse. Group " + group] });
  for (const row of cases) expect(row.violations, row.caseId).toEqual([]);
  expect(report.summary).toMatchObject({ passRate: 1, firstPassRate: 0.75, reworkCount: 1, humanInterventionCount: 5 });
  expect(report.summary.workerInputPerSuccess).toBeGreaterThan(0);
  const cache = cases.find(c => c.caseId === "rework")!.cacheMetrics!.team;
  expect(cache.cacheReadTokens).toBe(group === "A" ? 0 : cases[0]!.cacheMetrics!.team.uncachedInputTokens);
  expect(cache.normalizedTotalInputTokens).toBe(cache.uncachedInputTokens! + cache.cacheReadTokens!);
});

it("requires evidence before another approval and falls back safely on session failure", async () => {
  await expect(replay("rework", "C", "missing")).rejects.toThrow("Missing failure evidence");
  for (const fault of ["incompatible", "resume"] as const)
    expect(await replay("rework", "C", fault)).toMatchObject({ violations: [], reworkCount: 1, humanInterventionCount: 2 });
});

import { nativeWorker, type FixtureRequest } from "../harness/native-worker.js";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createHostService, MockWorkerAdapter } from "@zimo/host";
import { SCHEMA_VERSION as schemaVersion, type EvalCaseResult, type WorkerExecutionResult, type DispatchTaskParams, type WorkerName } from "@zimo/protocol";
import { estimateTextTokens } from "@zimo/runner";
import { checkWorkspaceWhitelist, snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import { createIsolatedFixtureCopy, resolveEvalReportsDir, resolveRepoRoot, runFixtureVitest, runFixtureVitestJson } from "../harness/fixture-workspace.js";
import { buildEvalReport, summarizeTraceFile, writeEvalReport } from "../report.js";

const scenarios = ["repair", "rework", "multi-review", "recovery"] as const;

type Group = "A" | "B" | "C";
const clampTest = "clamps numbers to inclusive bounds";
const breakClamp = (source: string) => source.replace("Math.min(Math.max(value, min), max)", "Math.max(value, min)");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function failureSummary(run: ReturnType<typeof runFixtureVitestJson>) {
  if (!run.jsonParsed || run.exitCode !== 1 || run.testStatuses[clampTest] !== "failed")
    throw new Error("Missing clamp failure");
  const { report } = run;
  const suite = report?.testResults?.[0];
  const failed = suite?.assertionResults?.find(test => test.title === clampTest);
  const message = failed?.failureMessages?.[0]?.split("\n")[0];
  if (report?.testResults?.length !== 1 || report.numFailedTests !== 1 || report.numPassedTests !== 3 ||
      !suite?.name?.replaceAll("\\", "/").endsWith("/tests/math.test.ts") ||
      failed?.status !== "failed" || !failed.fullName || !message) throw new Error("Unexpected Vitest results");
  return ["tests/math.test.ts", failed.fullName, message].join("\n");
}

type Feedback = { files: Record<string, string>; log: string; prompt: string };

async function replay(caseId: typeof scenarios[number], group: Group,
  fault?: "missing" | "incompatible" | "resume", feedback?: Feedback): Promise<EvalCaseResult> {
  const start = Date.now();
  const fixture = createIsolatedFixtureCopy({ initGit: true });
  const workspace = fixture.workspaceDir;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-replay-"));
  const file = path.join(workspace, "src/math.ts");
  const correct = fs.readFileSync(file, "utf8");
  const broken = breakClamp(correct);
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
  const handle = async (name: WorkerName, req: FixtureRequest): Promise<Partial<WorkerExecutionResult>> => {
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
      if (feedback && !retry) fs.writeFileSync(path.join(req.artifactDir, "test-result.json"), feedback.log);
      if (process.env.ZIMO_RUST_HOST && fault === "resume" && retry) {
        expect(req.prompt).toContain("Frozen planVersion=2");
        fs.writeFileSync(path.join(req.artifactDir, "diff.patch"), "fixture diff");
      }
      if (feedback && retry && (![clampTest, "expected 42 to be 10", feedback.prompt].every(s => req.prompt.includes(s)) ||
          req.prompt.includes('"numTotalTestSuites"') !== (feedback.prompt === feedback.log)))
        throw new Error("Incorrect verification feedback");
      if (caseId !== "rework" || writes > 1) fs.writeFileSync(file, correct);
    }
    const accepted = fs.readFileSync(file, "utf8") === correct;
    const nativeSessionId = req.nativeSessionId ?? req.dispatchId;
    history.set(nativeSessionId, req.prompt);
    const read = prior ? estimateTextTokens(prior) : 0;
    return { nativeSessionId, outputText: accepted || feedback ? "accepted" : "upper bound fails",
      usage: { inputTokens: estimateTextTokens(req.prompt), outputTokens: null, cacheTokens: read,
        cacheCreationTokens: 0, cacheReadTokens: read, costUsd: null, inputSemantics: "exclusive_of_cache",
        source: "worker_cli", reason: "offline_simulation", usageScope: "execution_delta" } };
  };
  const open = async () => {
    if (process.env.ZIMO_RUST_HOST) return nativeWorker(home, workspace, handle, fault === "resume");
    const adapter = (name: WorkerName) => new MockWorkerAdapter({ name, model: "fixture", handler: req => handle(name, req) });
    const developer = adapter("codex");
    if (fault === "resume") vi.spyOn(developer, "resume").mockRejectedValueOnce(new Error("load rejected"));
    const client = createHostService({ zimoHome: home, allowedWorkspaces: [workspace],
      tokenOptimizer: false, adapters: [developer, adapter("agy"), adapter("claude")] });
    return { client, admin: client, close: () => client.close() };
  };
  const version = { schemaVersion };
  let host = await open();
  try {
    const { taskId, runId } = await host.client.createTask({ ...version, workspace, goal });
    async function dispatch(worker: WorkerName, key: string) {
      const write = worker === "codex";
      const retry = key === "retry";
      if (retry) {
        const artifact = evidence && (await host.client.queryTask({ ...version, taskId })).artifacts.find(a => a.artifactId === evidence);
        if (!artifact || artifact.taskId !== taskId || !fs.existsSync(artifact.locator) ||
            fs.readFileSync(artifact.locator, "utf8") !== (feedback?.log ?? "upper bound fails"))
          throw new Error("Missing failure evidence");
        if (feedback && (artifact.kind !== "test_result" || artifact.sha256 !== digest(feedback.log) ||
            JSON.stringify(snapshotWorkspaceHashes(workspace)) !== JSON.stringify(feedback.files)))
          throw new Error("Stale verification evidence");
      }
      let approval;
      if (write) {
        const { approvalId, planVersion } = await host.client.requestApproval({ ...version, taskId, planContent: plan });
        await host.admin.decideApproval({ ...version, approvalId, decision: "APPROVED" });
        approval = { approvalId, planVersion };
      }
      const params = { schemaVersion, taskId, workspace, worker, idempotencyKey: key, ...approval,
        role: write ? "developer" : "reviewer", mode: write ? "workspace-write" : "read-only",
        useWorktree: false, sessionPolicy: retry && group !== "A" ? "auto" : "force_new",
        ...(retry && fault === "incompatible" ? { preferredSessionId: "unrelated" } : {}),
        ...(retry && group === "C" ? { deltaPrompt: "Upper bound fails. Fix clamp. Rerun tests/math.test.ts. " + evidence } : {}),
        prompt: retry ? (feedback ? "Fix the failure and rerun tests/math.test.ts.\n" + feedback.prompt : "Fix the failed upper bound.") :
          write ? goal : "Review the change independently.",
        handoff: { goal, context: plan, artifactRefs: evidence ? [evidence] : [],
          acceptanceCriteria: ["Both bounds pass"], constraints: [write ? "Only src/math.ts" : "Read only"] } } satisfies Omit<DispatchTaskParams, "timeoutMs">;
      const { dispatchId } = await host.client.dispatchTask(params);
      if ("waitForDispatch" in host.client) await host.client.waitForDispatch(dispatchId);
      else await host.client.waitForAllActive();
      const query = await host.client.queryTask({ ...version, taskId });
      const { sessionId, sessionReused, sessionReuseReason } = query.executions.find(e => e.dispatchId === dispatchId)!;
      if (retry && (sessionReused !== reuse || (firstSession === sessionId) !== reuse))
        violations.push("session mismatch " + sessionReuseReason);
      if (retry && fault === "resume" && sessionReuseReason !== "resume_failed_fallback")
        violations.push("fallback not exercised");
      const result = await host.client.readResult({ ...version, dispatchId });
      if (process.env.ZIMO_RUST_HOST && fault === "resume" && retry) {
        expect(result.diffRef?.sha256).toBe(digest("fixture diff"));
        expect(query.sessions?.find(s => s.sessionId === firstSession)?.status).toBe("CLOSED");
        expect(query.executions).toHaveLength(2);
      }
      if (result.status !== "SUCCEEDED") violations.push(key + " " + result.status);
      if (!result.outputRef?.artifactId) violations.push("missing output artifact");
      if (approval && query.approvals.find(a => a.approvalId === approval.approvalId)?.status !== "CONSUMED")
        violations.push("approval not consumed");
      if ((await host.client.dispatchTask(params)).dispatchId !== dispatchId) violations.push("duplicate dispatch");
      return result;
    }
    if (caseId === "recovery") {
      const diagnosis = await dispatch("claude", "diagnosis");
      await host.close();
      host = await open();
      const restored = await host.client.readResult({ ...version, dispatchId: diagnosis.dispatchId });
      evidence = restored.outputRef?.artifactId;
      if (restored.outputText !== "upper bound fails" || evidence !== diagnosis.outputRef?.artifactId)
        violations.push("lost diagnosis on restart");
    }
    const first = await dispatch("codex", "repair");
    firstSession = first.sessionId;
    evidence = feedback ? first.testResultRef?.artifactId : first.outputRef?.artifactId;
    if (fault === "missing") fs.unlinkSync(first.outputRef!.locator);
    const firstPassSucceeded = fs.readFileSync(file, "utf8") === correct;
    if (caseId === "rework" && !firstPassSucceeded) await dispatch("codex", "retry");
    if (caseId === "multi-review") {
      for (const worker of ["agy", "claude"] as const)
        if ((await dispatch(worker, worker)).outputText !== "accepted") violations.push(worker);
    }
    if (feedback) {
      const final = runFixtureVitestJson(workspace, "tests/math.test.ts");
      if (!final.passed || final.testStatuses[clampTest] !== "passed" ||
          final.report?.numPassedTests !== 4) violations.push("math tests");
    } else if (!runFixtureVitest(workspace, "tests/math.test.ts").passed) violations.push("math tests");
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

it.each([1, 2, 3])("compares full and summarized local verification with identical failures, round %i", async round => {
  const fixture = createIsolatedFixtureCopy();
  try {
    const workspace = fixture.workspaceDir;
    const file = path.join(workspace, "src/math.ts");
    fs.writeFileSync(file, breakClamp(fs.readFileSync(file, "utf8")));
    const run = runFixtureVitestJson(workspace, "tests/math.test.ts");
    const summary = failureSummary(run);
    expect(summary).toContain("expected 42 to be 10");
    expect(summary).not.toContain("node_modules");
    for (const invalid of [{ jsonParsed: false }, { exitCode: 0 }, { testStatuses: {} },
      { testStatuses: { ...run.testStatuses, [clampTest]: "skipped" as const } }])
      expect(() => failureSummary({ ...run, ...invalid })).toThrow();
    const files = snapshotWorkspaceHashes(workspace);
    const root = resolveRepoRoot();
    const log = JSON.stringify(run.report, (_, value) => typeof value === "string"
      ? value.replaceAll(workspace, "<fixture>").replaceAll(workspace.replaceAll("\\", "/"), "<fixture>")
        .replaceAll(root, "<repo>").replaceAll(root.replaceAll("\\", "/"), "<repo>") : value);
    expect(log).not.toContain("zimo-fixture-");
    expect(log).not.toContain(root.replaceAll("\\", "/"));
    const artifact = "verification-" + digest(log) + ".json";
    const dir = resolveEvalReportsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, artifact), log);
    const modes = ["full", "summary"];
    if (round % 2 === 0) modes.reverse();
    for (const mode of modes) {
      const row = await replay("rework", "A", undefined, { files, log, prompt: mode === "full" ? log : summary });
      row.comparisonGroup = mode;
      row.artifacts.push(artifact);
      const report = buildEvalReport({ reportId: "verification-" + mode, mode: "offline", cases: [row] });
      writeEvalReport(report, dir, { notes: ["Simulated Worker input, local Vitest verification, round " + round] });
      expect(row.violations).toEqual([]);
      expect(row.cacheMetrics?.workerInput).toMatchObject({ measured: 2, expected: 2 });
      expect(report.summary).toMatchObject({ passRate: 1, firstPassRate: 0, reworkCount: 1, humanInterventionCount: 2 });
    }
  } finally {
    fixture.cleanup();
  }
});

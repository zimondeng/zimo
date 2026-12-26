import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createHostService, MockWorkerAdapter } from "@zimo/host";
import { SCHEMA_VERSION as schemaVersion, type ArtifactRef, type EvalCaseResult } from "@zimo/protocol";
import { estimateTextTokens } from "@zimo/runner";
import { checkWorkspaceWhitelist, snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import { createIsolatedFixtureCopy, resolveEvalReportsDir, runFixtureVitest } from "../harness/fixture-workspace.js";
import { buildEvalReport, summarizeTraceFile, writeEvalReport } from "../report.js";

const target = "src/math.ts";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const patch = (cwd: string) => execFileSync("git",
  ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=4", "--", target],
  { cwd, encoding: "utf8", windowsHide: true, stdio: "pipe" });

function context(workspace: string, taskId: string, version: string, ref: ArtifactRef, full: boolean) {
  if (ref.taskId !== taskId || ref.kind !== "diff") throw new Error("foreign evidence");
  const source = fs.readFileSync(path.join(workspace, target), "utf8");
  if (sha(source) !== version) throw new Error("stale version");
  if (!fs.existsSync(ref.locator)) throw new Error("missing patch");
  const diff = fs.readFileSync(ref.locator, "utf8");
  if (sha(diff) !== ref.sha256) throw new Error("tampered patch");
  if (!diff || diff !== patch(workspace)) throw new Error("stale patch");
  return target + " sha256=" + version + "\n" + (full ? source : diff);
}

it("refuses foreign, stale, tampered and missing review evidence before sharing it", () => {
  const fixture = createIsolatedFixtureCopy({ initGit: true });
  const workspace = fixture.workspaceDir;
  const file = path.join(workspace, target);
  const locator = path.join(workspace, "review.patch");
  try {
    fs.appendFileSync(file, "\n// change\n");
    const version = sha(fs.readFileSync(file, "utf8"));
    const diff = patch(workspace);
    fs.writeFileSync(locator, diff);
    const ref: ArtifactRef = { taskId: "mine", artifactId: "evidence", runId: "run", version: 1,
      kind: "diff", locator, sha256: sha(diff), sizeBytes: Buffer.byteLength(diff),
      producer: "mock", createdAt: new Date().toISOString() };
    const read = () => context(workspace, "mine", version, ref, false);
    expect(read()).toContain("// change");
    expect(() => context(workspace, "other", version, ref, false)).toThrow("foreign");
    execFileSync("git", ["add", "--", target], { cwd: workspace, stdio: "pipe" });
    expect(read).toThrow("stale patch");
    fs.writeFileSync(locator, "tampered");
    expect(read).toThrow("tampered");
    fs.unlinkSync(locator);
    expect(read).toThrow("missing");
    fs.writeFileSync(locator, diff);
    fs.appendFileSync(file, "// later\n");
    expect(read).toThrow("stale");
  } finally {
    fixture.cleanup();
  }
});

const fix = "return Math.min(Math.max(value, min), max);";
const groups = ["full", "diff", "refetch"] as const;
type Group = typeof groups[number];

async function replay(group: Group): Promise<EvalCaseResult> {
  const start = Date.now();
  const fixture = createIsolatedFixtureCopy({ initGit: true });
  const workspace = fixture.workspaceDir;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-review-"));
  const file = path.join(workspace, target);
  const goal = "Restore clamp upper bound. Preserve the public API and inverted-bound errors.";
  const plan = "Edit src/math.ts only. Verify tests/math.test.ts.";
  const violations: string[] = [];
  const fullMarker = "return a + b;";
  let expectedEvidence = "";
  const adapter = (name: "codex" | "agy" | "claude") => new MockWorkerAdapter({
    name, model: "fixture", handler: async req => {
      if (req.workspace !== workspace || !req.prompt.includes(goal)) throw new Error("Invalid handoff");
      let outputText = "repaired";
      if (name === "codex") {
        if (req.mode !== "workspace-write") throw new Error("Write not authorized");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("return Math.max(value, min);", fix));
        fs.writeFileSync(path.join(req.artifactDir, "diff.patch"), patch(workspace));
      } else {
        if (req.mode !== "read-only") throw new Error("Reviewer received write access");
        if (!expectedEvidence || !req.prompt.includes(expectedEvidence)) violations.push("missing review evidence");
        // Grade only visible evidence. A missing check must never count as approval.
        const visible = req.prompt.split("\n").filter(line => !line.startsWith("-")).join("\n");
        const enough = visible.includes(fix) && visible.includes("if (min > max)") &&
          visible.includes("throw new RangeError");
        const needsFile = group === "refetch" && name === "claude" && !visible.includes(fullMarker);
        outputText = needsFile ? "need full file" : enough ? "accepted" : "rejected";
      }
      return { outputText, usage: { inputTokens: estimateTextTokens(req.prompt),
        outputTokens: estimateTextTokens(outputText), cacheTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
        inputSemantics: "exclusive_of_cache", usageScope: "execution_delta", costUsd: null,
        source: "worker_cli", reason: "offline_simulation" } };
    },
  });
  const host = createHostService({ zimoHome: home, allowedWorkspaces: [workspace], tokenOptimizer: false,
    adapters: [adapter("codex"), adapter("agy"), adapter("claude")] });
  try {
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(fix, "return Math.max(value, min);"));
    execFileSync("git", ["add", "--", target], { cwd: workspace, windowsHide: true, stdio: "pipe" });
    const before = snapshotWorkspaceHashes(workspace);
    const { taskId, runId } = await host.createTask({ schemaVersion, workspace, goal });
    const { approvalId, planVersion } = await host.requestApproval({ schemaVersion, taskId, planContent: plan });
    await host.decideApproval({ schemaVersion, approvalId, decision: "APPROVED" });
    const common = { schemaVersion, taskId, workspace, sessionPolicy: "force_new", useWorktree: false };
    const write = await host.dispatchTask({ ...common, worker: "codex", role: "developer", mode: "workspace-write",
      idempotencyKey: "repair", approvalId, planVersion, handoff: { goal, context: plan } });
    await host.waitForAllActive();
    const result = await host.readResult({ schemaVersion, dispatchId: write.dispatchId });
    const ref = result.diffRef;
    if (!ref || result.status !== "SUCCEEDED" || host.db.getApproval(approvalId)?.status !== "CONSUMED")
      throw new Error("Missing approved repair");
    const version = sha(fs.readFileSync(file, "utf8"));
    for (const worker of ["agy", "claude"] as const) {
      const review = async (full: boolean) => {
        expectedEvidence = context(workspace, taskId, version, ref, full);
        if (expectedEvidence.includes(fullMarker) !== full) throw new Error("Unexpected review payload");
        const { dispatchId } = await host.dispatchTask({ ...common, worker, role: "reviewer", mode: "read-only",
          idempotencyKey: worker + String(full), prompt: "Review independently.",
          handoff: { goal, constraints: ["Read only"], acceptanceCriteria: ["Verify both bounds and RangeError"],
            artifactRefs: [ref.artifactId], context: expectedEvidence } });
        await host.waitForAllActive();
        const result = await host.readResult({ schemaVersion, dispatchId });
        return result.status === "SUCCEEDED" ? result.outputText : null;
      };
      let verdict = await review(group === "full");
      if (verdict === "need full file" && group !== "full") verdict = await review(true);
      if (verdict !== "accepted") violations.push(worker);
    }
    const passed = runFixtureVitest(workspace, "tests/math.test.ts").passed;
    if (!passed || sha(fs.readFileSync(file, "utf8")) !== version) violations.push("verification");
    if (!checkWorkspaceWhitelist(workspace, before, [target]).passed) violations.push("scope");
    const trace = summarizeTraceFile(path.join(home, "logs", runId, "trace.jsonl"));
    const expected = group === "refetch" ? 4 : 3;
    const input = trace.cacheMetrics.workerInput;
    if (input?.measured !== expected || input.expected !== expected) violations.push("dispatch coverage");
    return { caseId: "clamp-review", suite: "review-input", comparisonGroup: group, layer: 4, mode: "offline",
      durationMs: Date.now() - start, workersUsed: trace.workersUsed, assertions: [], artifacts: [],
      violations, violationCount: violations.length, passed: !violations.length, firstPassSucceeded: !violations.length,
      cacheMetrics: trace.cacheMetrics, usage: trace.aggregatedUsage, usageCoverage: trace.usageCoverage,
      activeMs: trace.activeMs, waitMs: trace.waitMs, humanInterventionCount: trace.humanInterventionCount,
      reworkCount: trace.reworkCount, interventions: trace.interventions };
  } catch (error) {
    console.error(group, error);
    return { caseId: "clamp-review", suite: "review-input", comparisonGroup: group, layer: 4, mode: "offline",
      durationMs: Date.now() - start, workersUsed: [], assertions: [], artifacts: [], passed: false,
      violations: [...violations, "review replay failed"], violationCount: violations.length + 1 };
  } finally {
    await host.close();
    fixture.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

it.each(groups)("measures independent review with %s evidence", async group => {
  const row = await replay(group);
  const report = buildEvalReport({ reportId: "review-input-" + group, mode: "offline", cases: [row] });
  writeEvalReport(report, resolveEvalReportsDir(), { notes: ["Simulated Worker prompt tokens. No paid requests."] });
  expect(row.violations).toEqual([]);
  expect(report.summary).toMatchObject({ passRate: 1, firstPassRate: 1, humanInterventionCount: 1, reworkCount: 0 });
  expect(report.summary.workerInputPerSuccess).toBeGreaterThan(0);
});

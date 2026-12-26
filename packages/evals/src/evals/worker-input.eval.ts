import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createHostService, MockWorkerAdapter } from "@zimo/host";
import { SCHEMA_VERSION as schemaVersion, type EvalCaseResult } from "@zimo/protocol";
import { estimateTextTokens, HostClient, runDirectTask } from "@zimo/runner";
import { buildEvalReport, summarizeCache, summarizeTraceFile } from "../report.js";

it("keeps the CLI preview but sends the complete approved plan only once", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-plan-"));
  const client = new HostClient({ zimoHome: workspace, allowedWorkspaces: [workspace],
    mockWorkers: true, privilegedCli: true });
  try {
    const { taskId } = await client.createTask({ workspace, goal: "Verify bounds" });
    const planContent = "Preserve exports.\nCheck both bounds.\nRun tests.\nRecord results.\nReport gaps.";
    const { approvalId } = await client.requestApproval({ taskId, planContent });
    await client.decideApproval({ approvalId, decision: "APPROVED" });
    const dispatch = vi.spyOn(client, "dispatchTask");
    const result = await runDirectTask(client, { workspace, continueTaskId: taskId, approvalId });
    expect(result.status).toBe("SUCCEEDED");
    expect(result.planSummary).toContain("Preserve exports.");
    const handoff = dispatch.mock.calls[0]![0].handoff!;
    expect(handoff.context).toBe(planContent);
    expect(handoff.artifactRefs).toHaveLength(1);
    expect(handoff.planSummary).toBeUndefined();
  } finally {
    await client.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

it("charges failed cases to successful deliveries only with complete coverage", () => {
  const sample = (caseId: string, passed: boolean, tokens: number | null) => ({
    caseId, passed, suite: "worker-input", mode: "offline" as const, layer: 4 as const,
    durationMs: 1, workersUsed: [], assertions: [], artifacts: [],
    cacheMetrics: { ...summarizeCache([]), workerInput: {
      measured: tokens == null ? 0 : 1, expected: 1, normalizedTotalInputTokens: tokens,
    } },
  });
  const failed = sample("failed", false, 30);
  const passed = sample("passed", true, 100);
  const input = (...cases: EvalCaseResult[]) =>
    buildEvalReport({ reportId: "input", mode: "offline", cases }).summary.workerInputPerSuccess;
  expect(input(failed, passed)).toBe(130);
  expect(input(failed)).toBeNull();
  expect(input(passed, sample("unknown", false, null))).toBeNull();
  expect(input(passed, sample("second", true, 0))).toBe(50);
  expect(input(passed, { ...failed, mode: "live" })).toBeNull();
  expect(input(passed, { ...failed, comparisonGroup: "B" })).toBeNull();
});

it("counts failed attempts once and withholds incomplete Worker totals", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-trace-"));
  const file = path.join(dir, "trace.jsonl");
  const event = { schemaVersion, eventType: "worker.finished", eventId: "a", dispatchId: "1",
    timestamp: new Date().toISOString(), source: "host", payload: { worker: "codex" }, status: "FAILED",
    usage: { inputTokens: 80, outputTokens: 3, cacheTokens: 20, cacheReadTokens: 20, cacheCreationTokens: 0,
      inputSemantics: "inclusive_of_cache_read", costUsd: null, source: "worker_cli", reason: null } };
  const retry = { ...event, eventId: "b", dispatchId: "2", status: "SUCCEEDED",
    usage: { ...event.usage, inputTokens: 30, inputSemantics: "exclusive_of_cache" } };
  try {
    const summary = (...last: object[]) => {
      fs.writeFileSync(file, [event, event, ...last].map(e => JSON.stringify(e)).join("\n"));
      return summarizeTraceFile(file, [{ usage: { ...event.usage, source: "pi_ai",
        inputSemantics: "exclusive_of_cache", inputTokens: 900 } }]);
    };
    const full = summary(retry);
    expect(full.totalRequests).toBe(2);
    expect(full.cacheMetrics.workerInput).toEqual({ measured: 2, expected: 2, normalizedTotalInputTokens: 130 });
    const error = { ...retry, eventType: "error", status: "FAILED", usage: null };
    expect(summary(error, retry).cacheMetrics.workerInput).toEqual(full.cacheMetrics.workerInput);
    expect(summary({ ...retry, usage: { ...retry.usage, cacheReadTokens: null,
      normalizedTotalInputTokens: 60 } }).cacheMetrics.workerInput?.normalizedTotalInputTokens).toBe(140);
    expect(summary({ ...retry, usage: { ...retry.usage, cacheReadTokens: null,
      inputSemantics: "inclusive_of_cache_read" } }).cacheMetrics.workerInput?.normalizedTotalInputTokens).toBe(110);
    for (const last of [
      error,
      { ...retry, dispatchId: null },
      { ...retry, usage: { ...retry.usage, cacheReadTokens: null } },
      { ...retry, usage: { ...retry.usage, cacheCreationTokens: null } },
      { ...retry, usage: { ...retry.usage, inputSemantics: "unknown" } },
      { ...retry, usage: { ...retry.usage, usageScope: "session_cumulative" } },
      { ...retry, usage: { ...retry.usage, inputTokens: null } },
      { ...retry, eventType: "worker.started", usage: null },
    ]) {
      expect(summary(last).cacheMetrics.workerInput).toEqual({
        measured: 1, expected: 2, normalizedTotalInputTokens: null,
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps one copy of identical handoff data and preserves distinct instructions", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-input-"));
  const prompts: string[] = [];
  const host = createHostService({ zimoHome: workspace, allowedWorkspaces: [workspace],
    adapters: [new MockWorkerAdapter({ name: "codex", model: "fixture", handler: async req => {
      prompts.push(req.prompt);
      return { usage: { inputTokens: estimateTextTokens(req.prompt), outputTokens: 1,
        cacheReadTokens: 0, cacheCreationTokens: 0, cacheTokens: 0, costUsd: null,
        source: "worker_cli", reason: "offline_simulation", inputSemantics: "exclusive_of_cache",
        usageScope: "execution_delta" } };
    } })] });
  try {
    const goal = "Review the clamp implementation in src/math.ts for both inclusive bounds.";
    const plan = "Preserve the public API. Check inverted bounds and confirm that the existing tests still pass.";
    const { taskId, runId } = await host.createTask({ schemaVersion, workspace, goal });
    const args = { schemaVersion, workspace, taskId, worker: "codex", role: "developer",
      mode: "read-only", sessionPolicy: "force_new" };
    await host.dispatchTask({ ...args, idempotencyKey: "first", prompt: goal, handoff: {
      goal, planSummary: plan, context: plan, artifactRefs: ["ref-A", "ref-A", "ref-B"],
      constraints: ["Read only"], acceptanceCriteria: ["Cite evidence"],
    } });
    await host.waitForAllActive();
    const trace = summarizeTraceFile(path.join(workspace, "logs", runId, "trace.jsonl"));
    const first = prompts[0]!;
    expect(trace.cacheMetrics.workerInput?.normalizedTotalInputTokens).toBe(estimateTextTokens(first));
    for (const value of [goal, plan, "ref-A", "ref-B", "Read only", "Cite evidence"]) {
      expect(first.split(value), value).toHaveLength(2);
    }
    await host.dispatchTask({ ...args, idempotencyKey: "second", prompt: "Inspect the latest diff.",
      handoff: { goal: "Check the regression", planSummary: "New summary", context: plan } });
    await host.waitForAllActive();
    for (const value of [goal, "Inspect the latest diff.", "Check the regression", "New summary", plan]) {
      expect(prompts[1]).toContain(value);
    }
  } finally {
    await host.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

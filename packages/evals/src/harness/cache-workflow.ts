import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostService, MockWorkerAdapter } from "@zimo/host";
import { SCHEMA_VERSION as schemaVersion, MemoryGetBriefParamsSchema,
  type EvalCaseResult, type Usage, type WorkerName } from "@zimo/protocol";
import { createScriptedRunnerStreamFn, estimateTextTokens, HostClient, SuperagentRunner,
  type ResolvedPiRuntime, type ScriptedRunnerStep } from "@zimo/runner";
import { createIsolatedFixtureCopy, runFixtureVitest } from "./fixture-workspace.js";
import { summarizeTraceFile, type CacheSample } from "../report.js";

// Offline sensitivity model, not provider pricing. No simulated amounts enter live results.
function simulated(total: number, read: number, output: number, source: Usage["source"]): Usage {
  return { inputTokens: total - read, outputTokens: output, cacheReadTokens: read,
    cacheCreationTokens: 0, cacheTokens: read, source, reason: "offline_simulation",
    inputSemantics: "exclusive_of_cache", usageScope: "execution_delta",
    costEstimated: true, costSource: "offline_simulation",
    costUsd: (total - read + 0.1 * read + 3 * output) / 1e6 };
}

export interface LiveBudget {
  runtime: ResolvedPiRuntime;
  remaining: number;
}

export async function cacheWorkflow(group: "A" | "B" | "C" | "early" | "late", live?: LiveBudget): Promise<EvalCaseResult> {
  const placement = group === "early" || group === "late";
  if (placement && live) throw new Error("Prefix placement is simulated offline only");
  const volatile = group === "A" || group === "B";
  const fixture = createIsolatedFixtureCopy();
  const workspace = fixture.workspaceDir;
  const zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-cache-"));
  const started = Date.now();
  const math = path.join(workspace, "src", "math.ts");
  const correct = fs.readFileSync(math, "utf8");
  const broken = correct.replace("Math.min(Math.max(value, min), max)", "Math.max(value, min)");
  const goal = "Restore inclusive clamp bounds and verify RangeError for inverted bounds.";
  const plan = "Edit src/math.ts only. Preserve exports. Run tests/math.test.ts and check both bounds.";
  const violations: string[] = [];
  const samples: CacheSample[] = [];
  const rounds: NonNullable<EvalCaseResult["rounds"]> = [];
  const previous = new Map<string, number>();
  let edits = 0;
  const adapter = (name: WorkerName) => new MockWorkerAdapter({ name, handler: async req => {
    let outputText = plan;
    if (name === "codex") {
      if (req.mode !== "workspace-write") throw new Error("Unexpected write mode");
      fs.writeFileSync(math, edits++ === 0 ? broken : correct);
      outputText = "Updated src/math.ts";
    } else if (name === "claude") {
      const check = runFixtureVitest(workspace, "tests/math.test.ts");
      if (!check.passed && !(check.stdout + check.stderr).includes("clamps numbers"))
        throw new Error(check.stdout + check.stderr);
      outputText = check.passed ? "accepted" : "rejected: upper bound fails";
    }
    const read = previous.get(req.nativeSessionId ?? "") ?? 0;
    const total = read + estimateTextTokens(req.prompt);
    const nativeSessionId = req.nativeSessionId ?? req.dispatchId;
    previous.set(nativeSessionId, total);
    return { outputText, nativeSessionId, ...(live ? {} :
      { usage: simulated(total, read, estimateTextTokens(outputText), "worker_cli") }) };
  } });
  const host = createHostService({ zimoHome, allowedWorkspaces: [workspace],
    adapters: [adapter("agy"), adapter("codex"), adapter("claude")], tokenOptimizer: false });
  const client = new HostClient({ zimoHome, allowedWorkspaces: [workspace], mockWorkers: true });
  // Only controls A/B replay the former volatile L0.
  client.memoryGetBrief = async p => host.memoryStore.getBrief(MemoryGetBriefParamsSchema.parse({
    ...p, schemaVersion, includeRecentEntries: volatile,
  }));
  let priorHash: string | undefined;
  let previousPrefix = 0;
  const step: ScriptedRunnerStep = ctx => {
    const system = ctx.messages[0];
    if (system?.role !== "system") throw new Error("Expected leading system block");
    // Simulate one cache boundary after the system block, excluding conversation history.
    const marker = placement ? String(rounds.length) + " round\n" : "";
    const block = (group === "early" ? marker : "") + JSON.stringify(system);
    const prefix = estimateTextTokens(block);
    const hash = placement ? createHash("sha256").update(block).digest("hex") : runner.getPrefixHash();
    const read = priorHash === hash ? previousPrefix : 0;
    previousPrefix = prefix;
    priorHash = hash;
    const total = estimateTextTokens(block + (group === "late" ? marker : "")) +
      estimateTextTokens(JSON.stringify(ctx.messages.slice(1).map(m => m.content)));
    return { text: "Recorded.", usage: { input: total - read, output: 3, cacheRead: read } };
  };
  let requests = 0;
  const runner: SuperagentRunner = new SuperagentRunner({ workspace, zimoHome, hostClient: client, maxTurns: 1,
    ...(live ? { model: live.runtime.model, getApiKey: live.runtime.getApiKey,
      streamFn: (model, context, options) => {
        if (++requests > 1) throw new Error("Only one paid request allowed per fixture step");
        const { input, output, cacheWrite, cacheRead } = model.cost;
        const reserve = (model.contextWindow * Math.max(input, cacheWrite, cacheRead) + output * 128) / 1e6;
        if (!(input > 0 && output > 0 && reserve <= live.remaining))
          throw new Error("Live budget exhausted or model pricing unavailable");
        return live.runtime.streamFn(model, context, { ...options, maxTokens: 128 });
      } } : { streamFn: createScriptedRunnerStreamFn(Array(5).fill(step)) }) });
  try {
    await runner.init();
    const { taskId, runId } = await host.createTask({ schemaVersion, workspace, goal });
    let lastEnd: number | undefined;
    let evidence = "";
    async function run(worker: WorkerName, instruction: string, expected: string) {
      const write = worker === "codex";
      const role = write ? "developer" : worker === "agy" ? "planner" : "reviewer";
      let approval;
      if (write) {
        const { approvalId, planVersion } = await host.requestApproval({ schemaVersion, taskId, planContent: plan });
        await host.decideApproval({ schemaVersion, approvalId, decision: "APPROVED" });
        approval = { approvalId, planVersion };
      }
      const delta = instruction + " " + evidence;
      const dispatched = await host.dispatchTask({ schemaVersion, taskId, workspace, worker, role,
        idempotencyKey: group + rounds.length, mode: write ? "workspace-write" : "read-only",
        sessionPolicy: group === "A" ? "force_new" : "auto", ...approval,
        prompt: [goal, plan, fs.readFileSync(math, "utf8"), delta].join("\n"),
        ...(group !== "A" && rounds.length >= 3 ? { deltaPrompt: delta } : {}) });
      await host.waitForAllActive();
      const result = await host.readResult({ schemaVersion, dispatchId: dispatched.dispatchId });
      if (result.status !== "SUCCEEDED" || !result.outputText?.includes(expected))
        violations.push(instruction + " " + (result.errorMessage ?? result.outputText));
      if (write && host.db.getApproval(approval!.approvalId)?.status !== "CONSUMED")
        violations.push("unconsumed approval");
      evidence = result.outputRef?.artifactId ?? "";
      if (volatile) await runner.refreshMemoryBrief();
      const runnerPrefix = runner.getPrefixHash();
      const gap = lastEnd == null ? null : Date.now() - lastEnd;
      requests = 0;
      const turn = await runner.sendMessage("Summarize this completed fixture step in one sentence without tools. " +
        instruction + " " + result.outputText + " " + evidence);
      lastEnd = Date.now();
      if (turn.errorMessage || turn.toolCalls.length) throw new Error(turn.errorMessage ?? "Unexpected tool call");
      let usage = turn.usage;
      if (live) {
        if (usage.costUsd == null || (live.remaining -= usage.costUsd) < 0)
          throw new Error("Live budget exceeded or cost unavailable");
      } else {
        const read = usage.cacheReadTokens!;
        usage = simulated(usage.inputTokens! + read, read, usage.outputTokens!, "pi_ai");
      }
      const prefixHash = placement ? priorHash! : runnerPrefix;
      rounds.push({ phase: gap == null ? "cold" : "warm", interTurnGapMs: gap, usage, prefixHash });
      samples.push({ usage, prefixHash, compacted: turn.compaction.compacted });
    }
    await run("agy", "Plan", plan);
    await run("codex", "Implement clamp", "Updated");
    await run("claude", "Review", "rejected");
    await run("codex", "Fix upper bound", "Updated");
    await run("claude", "Verify fix", "accepted");
    const trace = summarizeTraceFile(path.join(zimoHome, "logs", runId, "trace.jsonl"), samples);
    return { caseId: group, comparisonGroup: group, suite: "cache-ab", layer: 4, mode: live ? "live" : "offline",
      passed: violations.length === 0, violations, violationCount: violations.length,
      workersUsed: trace.workersUsed, durationMs: Date.now() - started, assertions: [], artifacts: [],
      firstPassSucceeded: trace.firstPassSucceeded, reworkCount: trace.reworkCount,
      humanInterventionCount: trace.humanInterventionCount, interventions: trace.interventions,
      usageCoverage: trace.usageCoverage, cacheMetrics: trace.cacheMetrics, rounds };
  } finally {
    runner.close();
    await client.close();
    await host.close();
    fixture.cleanup();
    fs.rmSync(zimoHome, { recursive: true, force: true });
  }
}

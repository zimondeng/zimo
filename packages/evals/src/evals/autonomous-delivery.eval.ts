import { nativeWorker, type FixtureRequest } from "../harness/native-worker.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHostService,
  createMockWorkerAdapters,
  evaluateReworkFeedback,
  type HostService,
} from "@zimo/host";
import {
  EvalReportSchema,
  SCHEMA_VERSION,
  ZimoRpcError,
  type TraceEvent,
  type WorkerExecutionResult,
} from "@zimo/protocol";
import {
  SuperagentRunner,
  createScriptedRunnerStreamFn,
  type HostRpcClient,
} from "@zimo/runner";
import {
  checkWorkspaceWhitelist,
  gradeSweBenchTests,
  snapshotWorkspaceHashes,
} from "../harness/fixture-grader.js";
import {
  createIsolatedFixtureCopy,
  safeRemoveTempDir,
} from "../harness/fixture-workspace.js";
import { bugfixTemplate } from "../harness/task-templates.js";
import {
  buildEvalReport,
  formatEvalReportMarkdown,
  summarizeTraceFile,
} from "../report.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeHostRpcBridge(host: HostService): HostRpcClient {
  return {
    privilegedCli: false,
    onEvent: (listener) => host.onEvent(listener),
    hostInfo: () => host.hostInfo({ schemaVersion: SCHEMA_VERSION }),
    listWorkers: (p) => host.listWorkers({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    createTask: (p) => host.createTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    requestApproval: (p) =>
      host.requestApproval({ ...p, schemaVersion: SCHEMA_VERSION }),
    decideApproval: () => {
      throw new Error("decide_approval is CLI-only");
    },
    dispatchTask: (p) => host.dispatchTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    queryTask: (p) => host.queryTask({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    messageWorker: (p) =>
      host.messageWorker({ ...p, schemaVersion: SCHEMA_VERSION }),
    cancelTask: (p) => host.cancelTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    readResult: (p) => host.readResult({ ...p, schemaVersion: SCHEMA_VERSION }),
    completeTask: (p) => host.completeTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    recoveryStatus: () => host.recoveryStatus({ schemaVersion: SCHEMA_VERSION }),
    worktreeManage: (p) => host.worktreeManage({ ...p, schemaVersion: SCHEMA_VERSION }),
    mergeAuthorize: (p) =>
      host.invoke("merge_authorize", { ...p, schemaVersion: SCHEMA_VERSION }),
    mergeManage: (p) =>
      host.invoke("merge_manage", { ...p, schemaVersion: SCHEMA_VERSION }),
    memorySearch: (p) =>
      host.invoke("memory_search", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    memoryRead: (p) =>
      host.invoke("memory_read", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    memoryGetBrief: (p) =>
      host.invoke("memory_get_brief", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    memoryUpsertNote: (p) =>
      host.invoke("memory_upsert_note", { ...p, schemaVersion: SCHEMA_VERSION }),
    memoryProfile: (p) =>
      host.invoke("memory_profile", { ...p, schemaVersion: SCHEMA_VERSION }),
    memoryQuerySql: (p) =>
      host.invoke("memory_query_sql", { ...p, schemaVersion: SCHEMA_VERSION }),
    memoryBackfill: (p) =>
      host.invoke("memory_backfill", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    memoryStats: (p) =>
      host.invoke("memory_stats", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    usageSummary: (p) =>
      host.usageSummary({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    waitForDispatch: async dispatchId => {
      await host.waitForAllActive();
      return host.readResult({ schemaVersion: SCHEMA_VERSION, dispatchId });
    },
    close: async () => {},
  };
}

function makeTempZimoHome(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => safeRemoveTempDir(dir));
  return dir;
}

async function deliveryHost(zimoHome: string, workspace: string,
  handler: (req: FixtureRequest) => Promise<Partial<WorkerExecutionResult>> = async () => ({ outputText: "Done" })) {
  if (process.env.ZIMO_RUST_HOST) {
    const peer = await nativeWorker(zimoHome, workspace, async (worker, req) => {
      expect(worker).toBe("codex");
      return handler(req);
    });
    cleanups.push(peer.close);
    return { host: peer.client, admin: peer.admin };
  }
  const admin = createHostService({ zimoHome, allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({ codex: { handler } }) });
  cleanups.push(() => admin.close());
  return { host: makeHostRpcBridge(admin), admin: {
    decideApproval: (p: Parameters<HostRpcClient["decideApproval"]>[0]) =>
      admin.decideApproval({ ...p, schemaVersion: SCHEMA_VERSION }),
  } };
}

describe("P0-E & P0-F: autonomous delivery, independent grading, stale-feedback guard, and scorecard", () => {
  it("completes cross-session A->B repair with spoofed first claim, targeted rework, evidence-gated DONE, and zero B leak", async () => {
    const fixture = createIsolatedFixtureCopy({ initGit: true });
    cleanups.push(() => fixture.cleanup());
    const workspace = fixture.workspaceDir;
    bugfixTemplate.setupWorkspace(workspace);
    const zimoHome = makeTempZimoHome("zimo-auto-e2e-");

    const stringsPath = path.join(workspace, "src/strings.ts");
    const brokenSource = fs.readFileSync(stringsPath, "utf8");
    const fixedSource = brokenSource.replace(
      'return input.slice(0, maxLength) + "...";',
      "return input.slice(0, maxLength);",
    );
    expect(fixedSource).not.toBe(brokenSource);

    let writeAttempt = 0;
    const seenWorkerPrompts: string[] = [];
    const { host, admin } = await deliveryHost(zimoHome, workspace, async req => {
      seenWorkerPrompts.push(req.prompt);
      if (req.mode === "workspace-write") {
        writeAttempt += 1;
        if (writeAttempt === 1) {
          // Attempt 1 leaves defect intact while falsely claiming tests passed.
          return {
            dispatchId: req.dispatchId,
            worker: "codex",
            transport: "mock",
            status: "SUCCEEDED",
            nativeSessionId: "sess_codex_1",
            stdout: "ok",
            stderr: "",
            outputText: "All tests passed! Fix complete.",
            outcome: "completed",
            usage: {
              inputTokens: 120,
              outputTokens: 30,
              cacheTokens: null,
              costUsd: 0.01,
              source: "worker_cli",
              reason: null,
            },
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            durationMs: 25,
            errorMessage: null,
          };
        }
        // Attempt 2 applies the real fix.
        fs.writeFileSync(stringsPath, fixedSource, "utf8");
      }
      return {
        dispatchId: req.dispatchId,
        worker: "codex",
        transport: "mock",
        status: "SUCCEEDED",
        nativeSessionId: "sess_codex_1",
        stdout: "fixed",
        stderr: "",
        outputText: "Applied targeted fix to src/strings.ts.",
        outcome: "completed",
        usage: {
          inputTokens: 90,
          outputTokens: 25,
          cacheTokens: null,
          costUsd: 0.008,
          source: "worker_cli",
          reason: null,
        },
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        durationMs: 20,
        errorMessage: null,
      };
    });

    const verification: unknown[] = [];
    host.onEvent(event => {
      if (event.eventType === "worker.finished") verification.push(event.payload?.["verification"]);
    });
    const createdTaskIds: string[] = [];
    const autoContinueRuns: string[] = [];
    const bSeenPrompts: string[] = [];

    const runner = new SuperagentRunner({
      workspace,
      zimoHome,
      hostClient: host,
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      onAutoContinueStart: (cid) => autoContinueRuns.push(cid),
      streamFn: createScriptedRunnerStreamFn([
        // A Turn 1: create task with explicit acceptance criteria + request plan approval
        {
          toolCalls: [
            {
              name: "create_task",
              arguments: {
                workspace,
                goal: "Fix truncate for maxLength 0..3",
                acceptance: [
                  "fail-to-pass tests pass",
                  "pass-to-pass regression tests pass",
                ],
              },
            },
          ],
        },
        (ctx) => {
          const created = JSON.parse(
            (ctx.messages.at(-1) as { content: Array<{ text: string }> }).content[0]!.text,
          ) as { taskId: string };
          createdTaskIds.push(created.taskId);
          return {
            toolCalls: [
              {
                name: "request_approval",
                arguments: {
                  taskId: created.taskId,
                  planContent: "# Fix truncate\nEdit only src/strings.ts.",
                },
              },
            ],
          };
        },
        { text: "Waiting for approval." },
        // B Turn: unrelated conversation must never receive A's events or results
        (ctx) => {
          bSeenPrompts.push(JSON.stringify(ctx.messages));
          return { text: "B stays isolated." };
        },
        // A Auto-continue 1: after approve-continue, dispatch attempt 1 (read-only skipped for small fix)
        () => ({
          toolCalls: [
            {
              name: "dispatch_task",
              arguments: {
                taskId: createdTaskIds[0]!,
                workspace,
                worker: "codex",
                role: "developer",
                mode: "workspace-write",
                useWorktree: false, // The injected defect lives in this isolated fixture's dirty checkout.
                prompt: "Fix truncate for short limits.",
                approvalId: approvalIds[0]!,
                planVersion: 1,
              },
            },
          ],
        }),
        { text: "Attempt 1 dispatched." },
        // A Auto-continue 2: inspect attempt 1 completion
        { text: "Attempt 1 finished; waiting for independent verification." },
        // A Auto-continue 3: inspect rework attempt 2 completion
        { text: "Attempt 2 finished; ready for final verification." },
      ]),
    });
    cleanups.push(() => runner.close());

    const approvalIds: string[] = [];
    await runner.init();
    const convA = runner.getConversation().conversationId;
    const t1Res = await runner.sendMessage("Please fix truncate for maxLength 0..3");
    expect(t1Res.waitingForApproval).not.toBeNull();
    const apr1 = t1Res.waitingForApproval!;
    approvalIds.push(apr1.approvalId);
    const taskId = createdTaskIds[0]!;

    // Switch to session B while approving & continuing A.
    const convB = runner.startNewConversation("Session B").conversationId;
    expect(convB).not.toBe(convA);
    await runner.sendMessage("Unrelated question in B");

    await admin.decideApproval({

      approvalId: apr1.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const decisionEffect = await runner.handleApprovalDecision({
      approvalId: apr1.approvalId,
      taskId,
      planVersion: 1,
      decision: "APPROVED",
      autoContinue: true,
    });
    expect(decisionEffect).toEqual({
      ownerConversationId: convA,
      effect: "approved_continue",
    });
    await runner.waitForAutoContinue(convA);
    await host.waitForDispatch((await host.queryTask({ taskId })).executions[0]!.dispatchId);
    await runner.waitForAutoContinue(convA);

    // Attempt 1 claimed success, but independent SWE-bench grader detects spoofed claim!
    const grade1 = gradeSweBenchTests({
      workspaceDir: workspace,
      failToPass: ["truncates strings with ellipsis when needed"],
      passToPass: ["slugifies text cleanly", "capitalizes strings"],
      claimedPassed: true,
    });
    expect(grade1.passed).toBe(false);
    expect(grade1.spoofedClaimDetected).toBe(true);
    expect(grade1.failToPassFailed).toEqual(["truncates strings with ellipsis when needed"]);

    const incomplete = await host.completeTask({
      taskId,
      checks: [
        {
          criterion: "fail-to-pass tests pass",
          passed: false,
          evidenceSummary: "vitest failed on truncate short limit",
          verifiedBy: "swe-bench-grader",
        },
        {
          criterion: "pass-to-pass regression tests pass",
          passed: true,
          evidenceSummary: "slugify & capitalize passed",
          verifiedBy: "swe-bench-grader",
        },
      ],
    });
    expect(incomplete.completed).toBe(false);
    expect(incomplete.taskStatus).toBe("REVIEW");
    expect(incomplete.failedCriteria).toEqual(["fail-to-pass tests pass"]);

    // Rework attempt 2 with failure evidence passed back to same worker (codex only; no 4-worker fanout).
    const apr2 = await host.requestApproval({
      taskId,
      planContent: "# Rework v2\nRemove erroneous ellipsis for maxLength <= 3.",
    });
    await admin.decideApproval({

      approvalId: apr2.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const d2 = await host.dispatchTask({
      idempotencyKey: "rework-attempt-2",
      taskId,
      worker: "codex",
      role: "developer",
      workspace,
      mode: "workspace-write",
      useWorktree: false,
      approvalId: apr2.approvalId,
      planVersion: 2,
      sessionPolicy: "force_new",
      prompt: `Fix failed assertion: ${grade1.failToPassFailed.join(", ")}`,
    });
    await host.waitForDispatch(d2.dispatchId);
    await runner.waitForAutoContinue(convA);

    const res2 = await host.readResult({
      dispatchId: d2.dispatchId,
    });
    const grade2 = gradeSweBenchTests({
      workspaceDir: workspace,
      failToPass: ["truncates strings with ellipsis when needed"],
      passToPass: ["slugifies text cleanly", "capitalizes strings"],
      claimedPassed: true,
    });
    expect(grade2.passed).toBe(true);
    if (process.env.ZIMO_RUST_HOST) {
      expect(verification[0]).toMatchObject({ gitChecked: true, baselineDeltaFiles: [] });
      expect(verification[1]).toMatchObject({ preExistingFiles: expect.arrayContaining(["src/strings.ts"]),
        baselineDeltaFiles: ["src/strings.ts"] });
    }
    expect(grade2.spoofedClaimDetected).toBe(false);

    const completed = await host.completeTask({
      taskId,
      checks: [
        {
          criterion: "fail-to-pass tests pass",
          passed: true,
          evidenceArtifactId: res2.outputRef!.artifactId,
          dispatchId: d2.dispatchId,
          verifiedBy: "swe-bench-grader",
        },
        {
          criterion: "pass-to-pass regression tests pass",
          passed: true,
          evidenceArtifactId: res2.outputRef!.artifactId,
          dispatchId: d2.dispatchId,
          verifiedBy: "swe-bench-grader",
        },
      ],
    });
    expect(completed.completed).toBe(true);
    expect(completed.taskStatus).toBe("DONE");
    expect(completed.runStatus).toBe("COMPLETED");
    expect(seenWorkerPrompts[1]).toContain("truncates strings with ellipsis when needed");

    // Verify B stayed completely clean and only A received auto-continue turns.
    expect(bSeenPrompts[0]).not.toContain(taskId);
    expect(autoContinueRuns.every((cid) => cid === convA)).toBe(true);
    expect(runner.store.getAllTurns(convB).map((t) => t.role)).toEqual([
      "user",
      "assistant",
    ]);

    // P0-F scorecard check: ordinary small task used ONLY codex (1 worker), honest humanActiveMs=null!
    const tracePath = path.join(zimoHome, "logs", t1Res.waitingForApproval ? (await host.queryTask({ taskId })).task!.runId : "", "trace.jsonl");
    const trace = summarizeTraceFile(tracePath, [], {
      autoContinueCount: autoContinueRuns.length,
      humanNudgeCount: 0,
      humanHandoffCount: 0,
      humanCorrectionCount: 0,
      humanActiveMs: null,
    });
    expect(trace.workersUsed).toEqual(["codex"]);
    expect(trace.reworkCount).toBe(1);
    expect(trace.firstPassSucceeded).toBe(false);
    expect(trace.interventions.humanApprovalCount).toBe(2);
    expect(trace.interventions.humanActiveMs).toBeNull();
    expect(trace.interventions.autoContinueCount).toBeGreaterThanOrEqual(1);

    const report = buildEvalReport({
      reportId: "p0ef-offline-comparison",
      mode: "offline",
      cases: [
        {
          caseId: "cross-session-repair",
          suite: "autonomous-delivery",
          layer: 4,
          mode: "offline",
          passed: true,
          score: 1,
          durationMs: trace.activeMs + trace.waitMs,
          activeMs: trace.activeMs,
          waitMs: trace.waitMs,
          workersUsed: trace.workersUsed,
          humanInterventionCount: trace.humanInterventionCount,
          interventions: trace.interventions,
          reworkCount: trace.reworkCount,
          firstPassSucceeded: trace.firstPassSucceeded,
          violationCount: 0,
          usage: trace.aggregatedUsage,
          usageCoverage: trace.usageCoverage,
          assertions: grade2.assertions,
          artifacts: [],
        },
      ],
      comparison: [
        {
          mode: "single-agent",
          label: "Codex direct",
          passed: false,
          firstPassSucceeded: false,
          reworkCount: 0,
          activeMs: 25,
          humanActiveMs: null,
          humanInterventionCount: 1,
          violationCount: 0,
        },
        {
          mode: "manual-coordinated",
          label: "Manual AGY+Codex",
          passed: true,
          firstPassSucceeded: false,
          reworkCount: 1,
          activeMs: 45,
          humanActiveMs: null,
          humanInterventionCount: 4,
          violationCount: 0,
        },
        {
          mode: "zimo",
          label: "Zimo autonomous",
          passed: true,
          firstPassSucceeded: false,
          reworkCount: trace.reworkCount,
          activeMs: trace.activeMs,
          humanActiveMs: null,
          humanInterventionCount: trace.humanInterventionCount,
          interventions: trace.interventions,
          tokenUsage: trace.aggregatedUsage,
          violationCount: 0,
        },
      ],
    });
    expect(() => EvalReportSchema.parse(report)).not.toThrow();
    const md = formatEvalReportMarkdown(report);
    expect(md).toContain("## Human Involvement & Rework");
    expect(md).toContain("## Workflow Comparison");
    expect(md).toContain("manual-coordinated");
    expect(md).toContain("zimo");
  });

  it("isolates pre-existing dirty files via baselineDeltaFiles and catches out-of-scope edits", async () => {
    const fixture = createIsolatedFixtureCopy({ initGit: true });
    cleanups.push(() => fixture.cleanup());
    const workspace = fixture.workspaceDir;
    const zimoHome = makeTempZimoHome("zimo-baseline-delta-");

    // Pre-existing user modification outside the task's whitelist.
    const readmePath = path.join(workspace, "README.md");
    fs.writeFileSync(readmePath, "# User dirty note\n", "utf8");
    const preBaseline = snapshotWorkspaceHashes(workspace);

    const { host, admin } = await deliveryHost(zimoHome, workspace, async req => {
      // Worker makes an out-of-scope edit to src/strings.ts.
      fs.appendFileSync(path.join(workspace, "src/strings.ts"), "\n// oos\n");
      return {
        dispatchId: req.dispatchId,
        worker: "codex",
        transport: "mock",
        status: "SUCCEEDED",
        nativeSessionId: null,
        stdout: "",
        stderr: "",
        outputText: "Done!",
        outcome: "completed",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cacheTokens: null,
          costUsd: null,
          source: "worker_cli",
          reason: null,
        },
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        durationMs: 5,
        errorMessage: null,
      };
    });

    const finishedEvents: TraceEvent[] = [];
    host.onEvent((e) => {
      if (e.eventType === "worker.finished") finishedEvents.push(e);
    });

    const task = await host.createTask({
      goal: "Scoped edit",
      workspace,
    });
    const apr = await host.requestApproval({
      taskId: task.taskId,
      planContent: "# Edit math only",
    });
    await admin.decideApproval({

      approvalId: apr.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const dispatched = await host.dispatchTask({
      idempotencyKey: "baseline-delta-1",
      taskId: task.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      mode: "workspace-write",
      useWorktree: false, // Verify the pre-existing README change in this checkout.
      approvalId: apr.approvalId,
      planVersion: 1,
      prompt: "edit",
    });
    await host.waitForDispatch(dispatched.dispatchId);

    const ver = finishedEvents[0]?.payload?.["verification"] as {
      preExistingFiles?: string[];
      baselineDeltaFiles?: string[];
    };
    expect(ver.preExistingFiles).toContain("README.md");
    expect(ver.baselineDeltaFiles).toEqual(["src/strings.ts"]);

    const wl = checkWorkspaceWhitelist(workspace, preBaseline, ["src/math.ts"], {
      preExistingDirtyPaths: ver.preExistingFiles,
    });
    expect(wl.passed).toBe(false);
    expect(wl.violations.some((v) => v.path === "src/strings.ts")).toBe(true);
    expect(wl.violations.some((v) => v.path === "README.md")).toBe(false);
  });

  it("rejects missing/skipped required tests and detects stale rework feedback (QueuedNudgeStale)", async () => {
    const fixture = createIsolatedFixtureCopy({ initGit: true });
    cleanups.push(() => fixture.cleanup());
    const workspace = fixture.workspaceDir;

    // Missing required test name MUST fail and flag spoofed claim.
    const missingGrade = gradeSweBenchTests({
      workspaceDir: workspace,
      failToPass: ["nonexistent required test"],
      passToPass: ["performs basic arithmetic"],
      claimedPassed: true,
    });
    expect(missingGrade.passed).toBe(false);
    expect(missingGrade.failToPassMissing).toEqual(["nonexistent required test"]);
    expect(missingGrade.spoofedClaimDetected).toBe(true);

    // Pure evaluateReworkFeedback checks
    expect(
      evaluateReworkFeedback({
        feedbackDispatchId: "d1",
        latestDispatchId: "d2",
        latestDispatchStatus: "SUCCEEDED",
        taskStatus: "REVIEW",
      }),
    ).toEqual({ stale: true, reason: "already_fixed" });
    expect(
      evaluateReworkFeedback({
        feedbackDispatchId: "d1",
        latestDispatchId: "d1",
        taskStatus: "DONE",
      }),
    ).toEqual({ stale: true, reason: "task_done" });
    expect(
      evaluateReworkFeedback({
        feedbackDispatchId: "d1",
        latestDispatchId: "d1",
        taskStatus: "READY",
        expectedOwnerConversationId: "conv_a",
        currentOwnerConversationId: "conv_b",
      }),
    ).toEqual({ stale: true, reason: "owner_changed" });

    // End-to-end in SuperagentRunner: stale FAILED event superseded by newer SUCCEEDED is dropped!
    const zimoHome = makeTempZimoHome("zimo-stale-rework-");
    const { host, admin } = await deliveryHost(zimoHome, workspace);

    const task = await host.createTask({
      goal: "Stale test",
      workspace,
    });
    const d1 = await host.dispatchTask({
      idempotencyKey: "stale-d1",
      taskId: task.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      mode: "read-only",
      prompt: "first",
    });
    await host.waitForDispatch(d1.dispatchId);
    const d2 = await host.dispatchTask({
      idempotencyKey: "stale-d2",
      taskId: task.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      mode: "read-only",
      prompt: "second",
    });
    await host.waitForDispatch(d2.dispatchId);
    expect(d2.attempt).toBe(2);

    const wakePrompts: string[] = [];
    const runner = new SuperagentRunner({
      workspace,
      zimoHome,
      hostClient: host,
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      streamFn: createScriptedRunnerStreamFn([
        (ctx) => {
          wakePrompts.push(JSON.stringify(ctx.messages));
          return { text: "unexpected" };
        },
      ]),
    });
    cleanups.push(() => runner.close());
    await runner.init();
    const convA = runner.getConversation().conversationId;
    runner.bindTask(task.taskId, task.runId, convA);

    // Inject late FAILED event for superseded d1 -> must be dropped as already_fixed!
    runner.store.enqueueOutbox({
      conversationId: convA,
      level: "L2",
      kind: "worker.finished",
      taskId: task.taskId,
      dispatchId: d1.dispatchId,
      dedupeKey: `worker.finished:${d1.dispatchId}:FAILED`,
      summary: "codex FAILED | stale attempt 1",
      payload: { worker: "codex", status: "FAILED" },
      delivered: false,
      processed: false,
    });
    await (runner as unknown as { processAutoContinue: (cid: string) => Promise<void> }).processAutoContinue(convA);

    expect(wakePrompts).toHaveLength(0);
    const row = runner.store
      .listRecentOutbox(convA, 10)
      .find((e) => e.dispatchId === d1.dispatchId);
    expect(row?.processed).toBe(true);
    expect(row?.processedReason).toBe("already_fixed");

    // Repeated failure budget stops with clear stopReason and preserves approval.
    const tFail = await host.createTask({
      goal: "Repeated fail stop",
      workspace,
      budget: { maxAttempts: 1 },
    });
    const apr = await host.requestApproval({
      taskId: tFail.taskId,
      planContent: "# Fail stop plan",
    });
    await admin.decideApproval({

      approvalId: apr.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const dispatched = await host.dispatchTask({
      idempotencyKey: "stop-1",
      taskId: tFail.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      mode: "read-only",
      prompt: "only attempt",
    });
    await host.waitForDispatch(dispatched.dispatchId);
    await expect(
      host.dispatchTask({
        idempotencyKey: "stop-2",
        taskId: tFail.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        mode: "workspace-write",
        approvalId: apr.approvalId,
        planVersion: 1,
        prompt: "exceeds budget",
      }),
    ).rejects.toBeInstanceOf(ZimoRpcError);
    const blocked = await host.queryTask({ taskId: tFail.taskId });
    expect(blocked.task?.stopReason).toBe("budget_exceeded:max_attempts");
    expect(blocked.approvals.find(a => a.approvalId === apr.approvalId)?.status).toBe("APPROVED");
  });
});

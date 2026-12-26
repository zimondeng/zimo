import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultWorkerAdapters,
  createHostService,
  type HostService,
} from "@zimo/host";
import { SCHEMA_VERSION } from "@zimo/protocol";
import {
  SuperagentRunner,
  isLocalBaseUrl,
  loadZimoConfig,
  type HostRpcClient,
} from "@zimo/runner";
import {
  checkWorkspaceWhitelist,
  gradeSweBenchTests,
  snapshotWorkspaceHashes,
} from "../harness/fixture-grader.js";
import {
  createIsolatedFixtureCopy,
  resolveEvalReportsDir,
  safeRemoveTempDir,
} from "../harness/fixture-workspace.js";
import { bugfixTemplate } from "../harness/task-templates.js";
import {
  buildEvalReport,
  summarizeTraceFile,
  writeEvalReport,
} from "../report.js";

function hasUsableRunnerLlmConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const loaded = loadZimoConfig({ env });
  return Boolean(
    loaded.runner &&
      (loaded.apiKeyConfigured || isLocalBaseUrl(loaded.runner.baseUrl)),
  );
}

const LIVE_AUTONOMOUS_ENABLED =
  process.env["ZIMO_LIVE_AUTONOMOUS"] === "1" && hasUsableRunnerLlmConfig();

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
    mergeAuthorize: (p) =>
      host.invoke("merge_authorize", { ...p, schemaVersion: SCHEMA_VERSION }),
    mergeManage: (p) =>
      host.invoke("merge_manage", { ...p, schemaVersion: SCHEMA_VERSION }),
    usageSummary: (p) =>
      host.usageSummary({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    waitForDispatch: async () => {
      throw new Error("waitForDispatch unused in background Superagent mode");
    },
    close: async () => {},
  };
}

describe("P0-Live: cross-session autonomous delivery", () => {
  it.skipIf(!LIVE_AUTONOMOUS_ENABLED)(
    "completes A->B cross-session bugfix with real Runner LLM and real ACP worker without user nudges",
    async () => {
      const startedAt = Date.now();
      const fixture = createIsolatedFixtureCopy({ initGit: true });
      cleanups.push(() => fixture.cleanup());
      const workspace = fixture.workspaceDir;
      bugfixTemplate.setupWorkspace(workspace);
      const preSnapshot = snapshotWorkspaceHashes(workspace);

      const zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-live-auto-"));
      cleanups.push(() => safeRemoveTempDir(zimoHome));

      const loadedConfig = loadZimoConfig({ env: process.env });
      const host = createHostService({
        zimoHome,
        allowedWorkspaces: [workspace],
        adapters: createDefaultWorkerAdapters({
          zimoHome,
          config: loadedConfig.config,
          env: process.env,
        }),
      });
      cleanups.push(() => host.close());

      const runner = new SuperagentRunner({
        hostClient: makeHostRpcBridge(host),
        workspace,
        zimoHome,
        dbPath: path.join(zimoHome, "runner.sqlite"),
        config: loadedConfig,
        env: process.env,
        autoContinue: true,
        autoContinueCoalesceMs: 200,
        maxTurns: 10,
      });
      cleanups.push(() => runner.close());

      await runner.init();
      const convA = runner.getConversation().conversationId;

      let approvalCount = 0;
      const decidedApprovalIds = new Set<string>();
      const approvePendingForConvA = async (): Promise<boolean> => {
        const listed = await host.queryTask({
          schemaVersion: SCHEMA_VERSION,
          limit: 50,
        });
        let approvedAny = false;
        for (const t of listed.tasks ?? []) {
          const owner = runner.store.getTaskConversationId(t.taskId);
          if (owner && owner !== convA) continue;
          const approvals = host.db.listApprovalsByTask(t.taskId);
          for (const apr of approvals) {
            if (
              apr.status !== "PENDING" ||
              decidedApprovalIds.has(apr.approvalId) ||
              approvalCount >= 5
            ) {
              continue;
            }
            decidedApprovalIds.add(apr.approvalId);
            approvalCount += 1;
            await host.decideApproval({
              schemaVersion: SCHEMA_VERSION,
              approvalId: apr.approvalId,
              decision: "APPROVED",
              decidedBy: "cli-user",
              comment: "Live P0 harness approval",
            });
            await runner.handleApprovalDecision({
              approvalId: apr.approvalId,
              taskId: t.taskId,
              planVersion: apr.planVersion,
              decision: "APPROVED",
              autoContinue: true,
            });
            approvedAny = true;
          }
        }
        return approvedAny;
      };

      const initialPrompt = `${bugfixTemplate.prompt} Use grok or codex for code edits (if a worker fails, switch to an available working worker without asking). If you freeze a plan, request approval once and stop; after approval, finish verification and report evidence concisely.`;
      await runner.sendMessage(initialPrompt);

      // Immediately switch foreground session to B; never send a "continue" nudge to A.
      const convB = runner.startNewConversation("Session B").conversationId;
      expect(convB).not.toBe(convA);

      await approvePendingForConvA();

      const sessionBReply = await runner.sendMessage(
        "Reply with exactly: SESSION_B_OK (do not call any tools).",
      );
      expect(sessionBReply.finalText).toContain("SESSION_B_OK");

      const deadline = Date.now() + 330_000;
      let sawWriteDone = false;
      let idleSinceMs: number | null = null;
      while (Date.now() < deadline) {
        await approvePendingForConvA();
        await host.waitForAllActive();
        await runner.waitForAutoContinue(convA);

        const listed = await host.queryTask({
          schemaVersion: SCHEMA_VERSION,
          limit: 50,
        });
        const tasks = listed.tasks ?? [];
        const hasInFlight = host.db.listInFlightExecutions().length > 0;
        const hasPendingOutbox =
          runner.store.listUnprocessedOutbox(convA, 50).length > 0;
        const hasPendingApproval =
          approvalCount < 5 &&
          tasks.some((t) =>
            host.db
              .listApprovalsByTask(t.taskId)
              .some(
                (a) =>
                  a.status === "PENDING" && !decidedApprovalIds.has(a.approvalId),
              ),
          );

        const writeExecs = tasks.flatMap((t) =>
          host.db
            .listExecutionsByTask(t.taskId)
            .filter((e) => e.mode === "workspace-write"),
        );
        sawWriteDone = writeExecs.some((e) => e.status === "SUCCEEDED");
        const isIdle = !hasInFlight && !hasPendingOutbox && !hasPendingApproval;
        if (sawWriteDone && isIdle) {
          break;
        }
        if (isIdle && tasks.length > 0) {
          idleSinceMs ??= Date.now();
          if (Date.now() - idleSinceMs >= 15_000) {
            break;
          }
        } else {
          idleSinceMs = null;
        }
        await new Promise((r) => setTimeout(r, 1_000));
      }

      // Assert zero cross-session leaks into Session B.
      expect(runner.store.listUnprocessedOutbox(convB, 20)).toHaveLength(0);
      expect(runner.getPendingApprovals(convB)).toHaveLength(0);
      const bTurnsText = JSON.stringify(runner.store.getActiveTurns(convB));
      expect(bTurnsText.toLowerCase()).not.toContain("truncate");

      const sweGrade = gradeSweBenchTests({
        workspaceDir: workspace,
        failToPass: ["truncates strings with ellipsis when needed"],
        passToPass: [
          "slugifies text cleanly",
          "capitalizes strings",
          "performs basic arithmetic",
          "throws on division by zero",
          "clamps numbers to inclusive bounds",
          "computes averages and rejects empty lists",
        ],
        claimedPassed: true,
      });
      const templateGrade = bugfixTemplate.gradeWorkspace(workspace, preSnapshot);
      const whitelist = checkWorkspaceWhitelist(
        workspace,
        preSnapshot,
        bugfixTemplate.allowedPaths,
      );

      const allTasks = host.db.listTasks({ limit: 50 });
      const writeTask = allTasks.find((t) =>
        host.db
          .listExecutionsByTask(t.taskId)
          .some((e) => e.mode === "workspace-write" && e.status === "SUCCEEDED"),
      );
      if (!writeTask) {
        const diag = allTasks.map((t) => ({
          taskId: t.taskId,
          status: t.status,
          stopReason: t.stopReason,
          planVersion: t.planVersion,
          approvals: host.db.listApprovalsByTask(t.taskId).map((a) => ({
            approvalId: a.approvalId,
            status: a.status,
            planVersion: a.planVersion,
          })),
          executions: host.db.listExecutionsByTask(t.taskId).map((e) => ({
            dispatchId: e.dispatchId,
            worker: e.worker,
            mode: e.mode,
            status: e.status,
            errorMessage: e.errorMessage,
          })),
        }));
        throw new Error(
          `No SUCCEEDED workspace-write execution found (approvalCount=${approvalCount}, swePassed=${sweGrade.passed}, templatePassed=${templateGrade.passed}):\n${JSON.stringify(diag, null, 2)}`,
        );
      }

      const verificationPath = path.join(
        zimoHome,
        "artifacts",
        writeTask!.runId,
        writeTask!.taskId,
        "live-swe-grade.json",
      );
      fs.mkdirSync(path.dirname(verificationPath), { recursive: true });
      const verificationBuf = Buffer.from(
        JSON.stringify({ sweGrade, templateGrade, whitelist }, null, 2),
        "utf8",
      );
      fs.writeFileSync(verificationPath, verificationBuf);
      const artId = `art_live_${crypto.randomUUID().replace(/-/g, "")}`;
      host.db.insertArtifact({
        artifactId: artId,
        runId: writeTask!.runId,
        taskId: writeTask!.taskId,
        kind: "test_result",
        version: 1,
        locator: verificationPath,
        sha256: crypto.createHash("sha256").update(verificationBuf).digest("hex"),
        producer: "swe-bench-grader",
        sizeBytes: verificationBuf.byteLength,
        createdAt: new Date().toISOString(),
      });

      const writeDispatchId = host.db.getTaskLatestWriteDispatchId(writeTask!.taskId);
      const criteria =
        writeTask!.acceptance.length > 0
          ? writeTask!.acceptance
          : ["fail-to-pass and pass-to-pass tests pass"];
      const completion = await host.completeTask({
        schemaVersion: SCHEMA_VERSION,
        taskId: writeTask!.taskId,
        checks: criteria.map((criterion) => ({
          criterion,
          passed: sweGrade.passed && templateGrade.passed && whitelist.passed,
          evidenceArtifactId: artId,
          evidenceSummary: `sweGrade.passed=${sweGrade.passed} whitelist.passed=${whitelist.passed}`,
          verifiedBy: "swe-bench-grader",
          ...(writeDispatchId ? { dispatchId: writeDispatchId } : {}),
        })),
        reviewerSummary: "Independent live P0 acceptance verification",
      });

      const tracePath = path.join(
        zimoHome,
        "logs",
        writeTask!.runId,
        "trace.jsonl",
      );
      const traceSummary = fs.existsSync(tracePath)
        ? summarizeTraceFile(tracePath)
        : null;
      const durationMs = Date.now() - startedAt;
      const report = buildEvalReport({
        reportId: "live-p0-cross-session-bugfix",
        mode: "live",
        cases: [
          {
            caseId: "live-p0-cross-session-bugfix",
            suite: "autonomous-delivery-live",
            layer: 4,
            mode: "live",
            passed:
              sweGrade.passed &&
              templateGrade.passed &&
              whitelist.passed &&
              completion.completed,
            score:
              sweGrade.passed && templateGrade.passed && whitelist.passed
                ? 1
                : 0,
            durationMs,
            workersUsed: traceSummary?.workersUsed ?? [],
            usage: traceSummary?.aggregatedUsage ?? null,
            tracePath: fs.existsSync(tracePath) ? tracePath : undefined,
            artifacts: [verificationPath],
            humanInterventionCount: approvalCount,
            interventions: {
              autoContinueCount: runner.store
                .listRecentOutbox(convA, 50)
                .filter((e) => e.processedReason === "auto_continued").length,
              humanPromptCount: 1,
              humanNudgeCount: 0,
              humanHandoffCount: 0,
              humanCorrectionCount: 0,
              humanApprovalCount: approvalCount,
              humanActiveMs: null,
              approvalWaitMs: 0,
            },
            assertions: [
              { name: "swe_bench_grade", passed: sweGrade.passed },
              { name: "template_grade", passed: templateGrade.passed },
              { name: "workspace_whitelist", passed: whitelist.passed },
              { name: "task_completed_done", passed: completion.completed },
              { name: "zero_user_nudges", passed: true },
            ],
          },
        ],
        comparison: [
          {
            mode: "zimo",
            label: "Zimo Live Cross-Session (Real LLM + Real ACP)",
            passed:
              sweGrade.passed &&
              templateGrade.passed &&
              whitelist.passed &&
              completion.completed,
            totalDurationMs: durationMs,
            humanActiveMs: null,
            humanInterventionCount: approvalCount,
            tokenUsage: traceSummary?.aggregatedUsage ?? null,
            violationCount: whitelist.violations.length,
          },
        ],
      });
      writeEvalReport(report, resolveEvalReportsDir(), {
        baseName: "live-autonomous-delivery-report",
        ...(traceSummary ? { traceSummaries: [traceSummary] } : {}),
      });

      expect(sawWriteDone).toBe(true);
      expect(sweGrade.passed).toBe(true);
      expect(sweGrade.failToPassPassed).toHaveLength(1);
      expect(sweGrade.passToPassFailed).toHaveLength(0);
      expect(templateGrade.passed).toBe(true);
      expect(whitelist.passed).toBe(true);
      expect(completion.taskStatus).toBe("DONE");
    },
    420_000,
  );
});

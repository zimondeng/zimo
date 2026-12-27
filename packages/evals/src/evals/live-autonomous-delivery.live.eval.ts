import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SuperagentRunner,
  HostClient,
  isLocalBaseUrl,
  loadZimoConfig,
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

import { DatabaseSync } from "node:sqlite";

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
      const host = new HostClient({ zimoHome, allowedWorkspaces: [workspace], env: process.env });
      const admin = new HostClient({ zimoHome, allowedWorkspaces: [workspace], env: process.env, privilegedCli: true });
      cleanups.push(() => host.close(), () => admin.close());

      const runner = new SuperagentRunner({
        hostClient: host,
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
        const listed = await host.queryTask({ limit: 50 });
        let approvedAny = false;
        for (const t of listed.tasks ?? []) {
          const owner = runner.store.getTaskConversationId(t.taskId);
          if (owner && owner !== convA) continue;
          const q = await host.queryTask({ taskId: t.taskId });
          for (const apr of q.approvals) {
            if (
              apr.status !== "PENDING" ||
              decidedApprovalIds.has(apr.approvalId) ||
              approvalCount >= 5
            ) {
              continue;
            }
            decidedApprovalIds.add(apr.approvalId);
            approvalCount += 1;
            await admin.decideApproval({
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
        await runner.waitForAutoContinue(convA);

        const listed = await host.queryTask({ limit: 50 });
        const tasks = listed.tasks ?? [];
        const details = await Promise.all(tasks.map((t) => host.queryTask({ taskId: t.taskId })));
        const hasInFlight = details.some((d) =>
          d.executions.some((e) => e.status === "RUNNING" || e.status === "QUEUED"),
        );
        const hasPendingOutbox =
          runner.store.listUnprocessedOutbox(convA, 50).length > 0;
        const hasPendingApproval =
          approvalCount < 5 &&
          details.some((d) =>
            d.approvals.some(
              (a) => a.status === "PENDING" && !decidedApprovalIds.has(a.approvalId),
            ),
          );

        const writeExecs = details.flatMap((d) =>
          d.executions.filter((e) => e.mode === "workspace-write"),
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

      const allListed = (await host.queryTask({ limit: 50 })).tasks ?? [];
      const allDetails = await Promise.all(allListed.map((t) => host.queryTask({ taskId: t.taskId })));
      const writeDetail = allDetails.find((d) =>
        d.executions.some((e) => e.mode === "workspace-write" && e.status === "SUCCEEDED"),
      );
      const writeTask = writeDetail?.task ?? null;
      if (!writeTask || !writeDetail) {
        const diag = allDetails.map((d) => ({
          taskId: d.task?.taskId,
          status: d.task?.status,
          stopReason: d.task?.stopReason,
          planVersion: d.task?.planVersion,
          approvals: d.approvals.map((a) => ({
            approvalId: a.approvalId,
            status: a.status,
            planVersion: a.planVersion,
          })),
          executions: d.executions.map((e) => ({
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
        writeTask.runId,
        writeTask.taskId,
        "live-swe-grade.json",
      );
      fs.mkdirSync(path.dirname(verificationPath), { recursive: true });
      const verificationBuf = Buffer.from(
        JSON.stringify({ sweGrade, templateGrade, whitelist }, null, 2),
        "utf8",
      );
      fs.writeFileSync(verificationPath, verificationBuf);
      const artId = `art_live_${crypto.randomUUID().replace(/-/g, "")}`;
      const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
      try {
        db.prepare(
          "INSERT INTO artifacts(artifact_id,run_id,task_id,kind,version,locator,sha256,producer,size_bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).run(
          artId,
          writeTask.runId,
          writeTask.taskId,
          "test_result",
          1,
          verificationPath,
          crypto.createHash("sha256").update(verificationBuf).digest("hex"),
          "swe-bench-grader",
          verificationBuf.byteLength,
          new Date().toISOString(),
        );
      } finally {
        db.close();
      }

      const writeDispatchId = writeDetail.executions
        .filter((e) => e.mode === "workspace-write")
        .sort((a, b) => b.attempt - a.attempt)[0]?.dispatchId;
      const criteria =
        writeTask.acceptance.length > 0
          ? writeTask.acceptance
          : ["fail-to-pass and pass-to-pass tests pass"];
      const completion = await host.completeTask({
        taskId: writeTask.taskId,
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

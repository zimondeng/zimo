import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type WorkflowComparisonEntry } from "@zimo/protocol";
import { HostClient, SuperagentRunner, isLocalBaseUrl, loadZimoConfig } from "@zimo/runner";
import { checkWorkspaceWhitelist, snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import {
  createIsolatedFixtureCopy,
  resolveEvalReportsDir,
  safeRemoveTempDir,
} from "../harness/fixture-workspace.js";
import { runSingleAgentBaseline } from "../harness/single-agent-baseline.js";
import { bugfixTemplate } from "../harness/task-templates.js";
import { buildEvalReport, summarizeTraceFile, writeEvalReport } from "../report.js";

function hasUsableRunnerLlmConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const loaded = loadZimoConfig({ env });
  return Boolean(
    loaded.runner &&
      (loaded.apiKeyConfigured || isLocalBaseUrl(loaded.runner.baseUrl)),
  );
}

const LIVE_BENCHMARK_ENABLED =
  process.env["ZIMO_LIVE_BENCHMARK"] === "1" && hasUsableRunnerLlmConfig();

describe("P0-F Live: single-agent baseline vs Zimo benchmark", () => {
  it.skipIf(!LIVE_BENCHMARK_ENABLED)(
    "compares real single-agent grok baseline against Zimo on bugfixTemplate",
    async () => {
      const baseline = await runSingleAgentBaseline({
        worker: "grok",
        template: bugfixTemplate,
        prompt: bugfixTemplate.prompt,
        env: process.env,
      });

      const fixture = createIsolatedFixtureCopy({ initGit: true });
      const zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-bench-"));
      const loadedConfig = loadZimoConfig({ env: process.env });
      const host = new HostClient({
        zimoHome,
        allowedWorkspaces: [fixture.workspaceDir],
        env: process.env,
      });
      const admin = new HostClient({
        zimoHome,
        allowedWorkspaces: [fixture.workspaceDir],
        env: process.env,
        privilegedCli: true,
      });
      const runner = new SuperagentRunner({
        hostClient: host,
        workspace: fixture.workspaceDir,
        zimoHome,
        dbPath: path.join(zimoHome, "runner.sqlite"),
        config: loadedConfig,
        env: process.env,
        autoContinue: true,
        autoContinueCoalesceMs: 200,
        maxTurns: 10,
      });
      try {
        bugfixTemplate.setupWorkspace(fixture.workspaceDir);
        const before = snapshotWorkspaceHashes(fixture.workspaceDir);
        const startedAt = Date.now();
        await runner.init();
        const convA = runner.getConversation().conversationId;
        await runner.sendMessage(
          `${bugfixTemplate.prompt} Use grok or codex for edits. Request approval once if needed, then verify and stop.`,
        );

        let approvalCount = 0;
        const decided = new Set<string>();
        const deadline = Date.now() + 300_000;
        while (Date.now() < deadline) {
          const tasks = (await host.queryTask({ limit: 50 })).tasks ?? [];
          const details = await Promise.all(tasks.map((t) => host.queryTask({ taskId: t.taskId })));
          for (const d of details) {
            for (const apr of d.approvals) {
              if (apr.status === "PENDING" && !decided.has(apr.approvalId) && approvalCount < 3) {
                decided.add(apr.approvalId);
                approvalCount += 1;
                await admin.decideApproval({
                  approvalId: apr.approvalId,
                  decision: "APPROVED",
                  decidedBy: "cli-user",
                });
                await runner.handleApprovalDecision({
                  approvalId: apr.approvalId,
                  taskId: d.task!.taskId,
                  planVersion: apr.planVersion,
                  decision: "APPROVED",
                  autoContinue: true,
                });
              }
            }
          }
          await runner.waitForAutoContinue(convA);
          const done = details.some((d) =>
            d.executions.some((e) => e.mode === "workspace-write" && e.status === "SUCCEEDED"),
          );
          const inFlight = details.some((d) =>
            d.executions.some((e) => e.status === "RUNNING" || e.status === "QUEUED"),
          );
          if (done && !inFlight) break;
          await new Promise((r) => setTimeout(r, 1_000));
        }

        const zimoDurationMs = Date.now() - startedAt;
        const grade = bugfixTemplate.gradeWorkspace(fixture.workspaceDir, before);
        const whitelist = checkWorkspaceWhitelist(
          fixture.workspaceDir,
          before,
          bugfixTemplate.allowedPaths,
        );
        const listed = (await host.queryTask({ limit: 50 })).tasks ?? [];
        const allDetails = await Promise.all(listed.map((t) => host.queryTask({ taskId: t.taskId })));
        const writeTask = allDetails.find((d) =>
          d.executions.some((e) => e.mode === "workspace-write"),
        )?.task;
        const tracePath = writeTask
          ? path.join(zimoHome, "logs", writeTask.runId, "trace.jsonl")
          : null;
        const traceSummary =
          tracePath && fs.existsSync(tracePath) ? summarizeTraceFile(tracePath) : null;

        const comparison: WorkflowComparisonEntry[] = [
          {
            mode: "single-agent",
            label: "Single-Agent Grok Baseline",
            passed: baseline.passed,
            totalDurationMs: baseline.durationMs,
            activeMs: baseline.activeMs,
            humanActiveMs: null,
            humanInterventionCount: 0,
            tokenUsage: null,
            violationCount: baseline.violationCount,
          },
          {
            mode: "zimo",
            label: "Zimo Coordinated (Real LLM + Real ACP)",
            passed: grade.passed && whitelist.passed,
            totalDurationMs: zimoDurationMs,
            activeMs: traceSummary?.activeMs ?? null,
            humanActiveMs: null,
            humanInterventionCount: approvalCount,
            tokenUsage: traceSummary?.aggregatedUsage ?? null,
            violationCount: whitelist.violations.length,
          },
        ];

        const report = buildEvalReport({
          reportId: "live-workflow-comparison",
          mode: "live",
          comparison,
          cases: [
            {
              caseId: "live-bugfix-single-vs-zimo",
              suite: "workflow-comparison-live",
              layer: 4,
              mode: "live",
              passed: grade.passed && whitelist.passed,
              score: grade.passed && whitelist.passed ? 1 : 0,
              durationMs: zimoDurationMs,
              workersUsed: traceSummary?.workersUsed ?? [],
              cacheMetrics: traceSummary?.cacheMetrics,
              baseline,
              assertions: [
                { name: "zimo_grade", passed: grade.passed },
                { name: "zimo_whitelist", passed: whitelist.passed },
              ],
              artifacts: [],
            },
          ],
        });
        writeEvalReport(report, resolveEvalReportsDir(), {
          baseName: "live-workflow-comparison-report",
          ...(traceSummary ? { traceSummaries: [traceSummary] } : {}),
        });
        expect(grade.passed && whitelist.passed).toBe(true);
      } finally {
        runner.close();
        await Promise.all([host.close(), admin.close()]);
        fixture.cleanup();
        safeRemoveTempDir(zimoHome);
      }
    },
    480_000,
  );
});

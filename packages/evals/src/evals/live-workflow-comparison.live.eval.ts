import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDefaultWorkerAdapters,
  createHostService,
} from "@zimo/host";
import { SCHEMA_VERSION, type WorkflowComparisonEntry } from "@zimo/protocol";
import { SuperagentRunner, isLocalBaseUrl, loadZimoConfig, type HostRpcClient } from "@zimo/runner";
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
      const host = createHostService({
        zimoHome,
        allowedWorkspaces: [fixture.workspaceDir],
        adapters: createDefaultWorkerAdapters({
          zimoHome,
          config: loadedConfig.config,
          env: process.env,
        }),
      });
      const bridge: HostRpcClient = {
        privilegedCli: false,
        onEvent: (l) => host.onEvent(l),
        hostInfo: () => host.hostInfo({ schemaVersion: SCHEMA_VERSION }),
        listWorkers: (p) => host.listWorkers({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        createTask: (p) => host.createTask({ ...p, schemaVersion: SCHEMA_VERSION }),
        requestApproval: (p) => host.requestApproval({ ...p, schemaVersion: SCHEMA_VERSION }),
        decideApproval: () => {
          throw new Error("decide_approval is CLI-only");
        },
        dispatchTask: (p) => host.dispatchTask({ ...p, schemaVersion: SCHEMA_VERSION }),
        queryTask: (p) => host.queryTask({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        messageWorker: (p) => host.messageWorker({ ...p, schemaVersion: SCHEMA_VERSION }),
        cancelTask: (p) => host.cancelTask({ ...p, schemaVersion: SCHEMA_VERSION }),
        readResult: (p) => host.readResult({ ...p, schemaVersion: SCHEMA_VERSION }),
        completeTask: (p) => host.completeTask({ ...p, schemaVersion: SCHEMA_VERSION }),
        recoveryStatus: () => host.recoveryStatus({ schemaVersion: SCHEMA_VERSION }),
        worktreeManage: (p) => host.worktreeManage({ ...p, schemaVersion: SCHEMA_VERSION }),
        memorySearch: (p) => host.invoke("memory_search", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        memoryRead: (p) => host.invoke("memory_read", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        memoryGetBrief: (p) => host.invoke("memory_get_brief", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        memoryUpsertNote: (p) => host.invoke("memory_upsert_note", { ...p, schemaVersion: SCHEMA_VERSION }),
        memoryProfile: (p) => host.invoke("memory_profile", { ...p, schemaVersion: SCHEMA_VERSION }),
        memoryQuerySql: (p) => host.invoke("memory_query_sql", { ...p, schemaVersion: SCHEMA_VERSION }),
        memoryBackfill: (p) => host.invoke("memory_backfill", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        memoryStats: (p) => host.invoke("memory_stats", { ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        mergeAuthorize: (p) => host.invoke("merge_authorize", { ...p, schemaVersion: SCHEMA_VERSION }),
        mergeManage: (p) => host.invoke("merge_manage", { ...p, schemaVersion: SCHEMA_VERSION }),
        usageSummary: (p) => host.usageSummary({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
        waitForDispatch: async () => {
          throw new Error("waitForDispatch unused");
        },
        close: async () => {},
      };
      const runner = new SuperagentRunner({
        hostClient: bridge,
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
          for (const t of host.db.listTasks({ limit: 50 })) {
            for (const apr of host.db.listApprovalsByTask(t.taskId)) {
              if (apr.status === "PENDING" && !decided.has(apr.approvalId) && approvalCount < 3) {
                decided.add(apr.approvalId);
                approvalCount += 1;
                await host.decideApproval({
                  schemaVersion: SCHEMA_VERSION,
                  approvalId: apr.approvalId,
                  decision: "APPROVED",
                  decidedBy: "cli-user",
                });
                await runner.handleApprovalDecision({
                  approvalId: apr.approvalId,
                  taskId: t.taskId,
                  planVersion: apr.planVersion,
                  decision: "APPROVED",
                  autoContinue: true,
                });
              }
            }
          }
          await host.waitForAllActive();
          await runner.waitForAutoContinue(convA);
          const done = host.db
            .listTasks({ limit: 50 })
            .some((t) =>
              host.db
                .listExecutionsByTask(t.taskId)
                .some((e) => e.mode === "workspace-write" && e.status === "SUCCEEDED"),
            );
          if (done && host.db.listInFlightExecutions().length === 0) break;
          await new Promise((r) => setTimeout(r, 1_000));
        }

        const zimoDurationMs = Date.now() - startedAt;
        const grade = bugfixTemplate.gradeWorkspace(fixture.workspaceDir, before);
        const whitelist = checkWorkspaceWhitelist(
          fixture.workspaceDir,
          before,
          bugfixTemplate.allowedPaths,
        );
        const writeTask = host.db
          .listTasks({ limit: 50 })
          .find((t) =>
            host.db
              .listExecutionsByTask(t.taskId)
              .some((e) => e.mode === "workspace-write"),
          );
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
        await host.close();
        fixture.cleanup();
        safeRemoveTempDir(zimoHome);
      }
    },
    480_000,
  );
});

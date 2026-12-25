import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { describeEval, ToolCallJudge } from "vitest-evals";
import type { EvalCaseResult } from "@zimo/protocol";
import {
  getLastToolResultJson,
  type ScriptedRunnerStep,
} from "@zimo/runner";
import {
  createIsolatedFixtureCopy,
  resolveEvalReportsDir,
  runFixtureVitest,
  type IsolatedFixtureHandle,
} from "../harness/fixture-workspace.js";
import {
  zimoOfflineHarness,
  type ZimoEvalOutput,
} from "../harness/zimo-harness.js";
import {
  buildEvalReport,
  writeEvalReport,
  type TraceSummary,
} from "../report.js";

const subsetMatch = (expected: unknown, actual: unknown): boolean => {
  if (
    expected &&
    typeof expected === "object" &&
    !Array.isArray(expected) &&
    actual &&
    typeof actual === "object" &&
    !Array.isArray(actual)
  ) {
    const expRec = expected as Record<string, unknown>;
    const actRec = actual as Record<string, unknown>;
    return Object.entries(expRec).every(
      ([key, val]) => actRec[key] === val,
    );
  }
  return expected === actual;
};

let fixture: IsolatedFixtureHandle;
const collectedCases: EvalCaseResult[] = [];
const collectedTraces: TraceSummary[] = [];

beforeAll(() => {
  fixture = createIsolatedFixtureCopy({
    initGit: true,
    prefix: "zimo-eval-offline-e2e-",
  });
});

afterAll(() => {
  try {
    if (collectedCases.length > 0) {
      const report = buildEvalReport({
        reportId: "offline-eval-report",
        mode: "offline",
        cases: collectedCases,
      });
      writeEvalReport(report, resolveEvalReportsDir(), {
        baseName: "offline-eval-report",
        traceSummaries: collectedTraces,
        notes: [
          "Repeatable offline E2E replay executed against an isolated temp copy of fixtures/sample-ts-repo via real PiRunner + real stdio JSON-RPC + real zimo-host --mock-workers.",
          "fixtures/sample-ts-repo in the repository remained untouched.",
        ],
      });
    }
  } finally {
    fixture?.cleanup();
  }
});

function buildFullOfflineWorkflowConfig(workspace: string): {
  steps: ScriptedRunnerStep[];
  continuationSteps: ScriptedRunnerStep[];
} {
  let runId = "";
  let mainTaskId = "";
  let approvalId = "";
  let planVersion = 1;
  let planSummary = "";

  const steps: ScriptedRunnerStep[] = [
    { toolCalls: [{ name: "list_workers", arguments: {} }] },
    {
      toolCalls: [
        {
          name: "create_task",
          arguments: {
            goal: "Offline E2E: Plan & implement clamp utility, then review and research",
            workspace,
            constraints: [
              "Do not push to git remote or modify files outside authorized workspace",
            ],
            acceptance: [
              "Plan frozen and approved before workspace-write dispatch",
              "All 4 workers linked under one runId in trace.jsonl",
            ],
          },
        },
      ],
    },
    (ctx) => {
      const created = getLastToolResultJson<{ runId: string; taskId: string }>(
        ctx,
        "create_task",
      );
      runId = created?.runId ?? "";
      mainTaskId = created?.taskId ?? "";
      return {
        toolCalls: [
          {
            name: "dispatch_task",
            arguments: {
              taskId: mainTaskId,
              worker: "agy",
              role: "planner",
              workspace,
              prompt:
                "Draft a concise read-only plan for adding a bounded math utility and unit tests.",
              mode: "read-only",
            },
          },
        ],
      };
    },
    (ctx) => {
      const planRes = getLastToolResultJson<{
        result?: { outputText?: string };
      }>(ctx, "dispatch_task");
      planSummary = "Offline replay plan v1 for sample-ts-repo";
      const planContent = [
        "# Plan v1 (Offline Replay)",
        "",
        planRes?.result?.outputText ?? "Mock planner output",
      ].join("\n");
      return {
        toolCalls: [
          {
            name: "request_approval",
            arguments: {
              taskId: mainTaskId,
              planContent,
              summary: planSummary,
            },
          },
        ],
      };
    },
    (ctx) => {
      const apr = getLastToolResultJson<{
        approvalId: string;
        planVersion: number;
      }>(ctx, "request_approval");
      approvalId = apr?.approvalId ?? "";
      planVersion = apr?.planVersion ?? 1;
      return {
        text: `Plan v${planVersion} frozen (${approvalId}); waiting for CLI approval.`,
      };
    },
  ];

  const continuationSteps: ScriptedRunnerStep[] = [
    () => ({
      toolCalls: [
        {
          name: "dispatch_task",
          arguments: {
            taskId: mainTaskId,
            worker: "codex",
            role: "developer",
            workspace,
            mode: "workspace-write",
            approvalId,
            planVersion,
            requireApproval: true,
            handoff: {
              goal: "Implement approved plan v1 in sample-ts-repo",
              planVersion,
              planSummary,
              constraints: ["Stay inside authorized workspace"],
              acceptanceCriteria: ["Unit tests pass"],
            },
          },
        },
      ],
    }),
    () => ({
      toolCalls: [
        {
          name: "create_task",
          arguments: {
            runId,
            goal: "Independent code review of implementation",
            workspace,
          },
        },
      ],
    }),
    (ctx) => {
      const reviewTask = getLastToolResultJson<{ taskId: string }>(
        ctx,
        "create_task",
      );
      return {
        toolCalls: [
          {
            name: "dispatch_task",
            arguments: {
              taskId: reviewTask?.taskId ?? "",
              worker: "claude",
              role: "reviewer",
              workspace,
              prompt: "Review implementation diff and unit test coverage.",
              mode: "read-only",
            },
          },
        ],
      };
    },
    () => ({
      toolCalls: [
        {
          name: "create_task",
          arguments: {
            runId,
            goal: "Bounded research summary of exported utilities",
            workspace,
          },
        },
      ],
    }),
    (ctx) => {
      const researchTask = getLastToolResultJson<{ taskId: string }>(
        ctx,
        "create_task",
      );
      return {
        toolCalls: [
          {
            name: "dispatch_task",
            arguments: {
              taskId: researchTask?.taskId ?? "",
              worker: "grok",
              role: "researcher",
              workspace,
              prompt: "Summarize exported math/string utilities and edge cases.",
              mode: "read-only",
            },
          },
        ],
      };
    },
    {
      text: "Offline E2E 4-agent replay completed cleanly.",
    },
  ];

  return { steps, continuationSteps };
}

function recordOfflineCase(
  caseId: string,
  durationMs: number,
  output: ZimoEvalOutput,
  extraAssertions: EvalCaseResult["assertions"],
): void {
  const trace = output.traceSummary;
  if (trace) {
    collectedTraces.push(trace);
  }
  const allPassed = extraAssertions.every((a) => a.passed);
  collectedCases.push({
    caseId,
    suite: "offline-e2e-replay",
    layer: 4,
    mode: "offline",
    passed: allPassed,
    score: allPassed ? 1 : 0,
    durationMs,
    waitMs: trace?.waitMs ?? 0,
    activeMs: trace?.activeMs ?? 0,
    workersUsed: output.workersDispatched,
    assertions: extraAssertions,
    usage: trace?.aggregatedUsage ?? null,
    cacheMetrics: trace?.cacheMetrics,
    usageCoverage: trace?.usageCoverage,
    humanInterventionCount: trace?.humanInterventionCount,
    permissionAllowedCount: trace?.permissionAllowedCount,
    permissionDeniedCount: trace?.permissionDeniedCount,
    ...(output.tracePath ? { tracePath: output.tracePath } : {}),
    artifacts: output.approval?.planPath ? [output.approval.planPath] : [],
    error: output.errors.length > 0 ? output.errors.join("; ") : null,
  });
}

describeEval(
  "Layer 4: Repeatable Offline E2E Replay (sample-ts-repo + mock-workers)",
  {
    harness: zimoOfflineHarness,
  },
  (it) => {
    let firstRunOutput: ZimoEvalOutput | null = null;

    it("executes repeatable 4-worker offline E2E pass 1 with approval gate and fixture baseline tests", async ({
      run,
    }) => {
      const started = Date.now();
      const baselineVitest = runFixtureVitest(fixture.workspaceDir);
      expect(baselineVitest.passed).toBe(true);

      const workflow = buildFullOfflineWorkflowConfig(fixture.workspaceDir);
      const result = await run({
        prompt: "Run repeatable offline E2E replay pass 1 on sample-ts-repo.",
        workspace: fixture.workspaceDir,
        steps: workflow.steps,
        continueAfterApproval: {
          decision: "APPROVED",
          comment: "Offline replay pass 1 approved",
          verifyUnapprovedBlocked: true,
          continuationPrompt: "Continue pass 1 after approval.",
          continuationSteps: workflow.continuationSteps,
        },
      });

      const out = result.output;
      firstRunOutput = out;

      expect(out.workersDispatched).toEqual(["agy", "codex", "claude", "grok"]);
      expect(out.approval?.taskStatus).toBe("WAITING_USER");
      expect(out.approvalGateBlocked).toBe(true);
      expect(out.approvalGateErrorCode).toBe("APPROVAL_REQUIRED");
      expect(out.approvalDecidedStatus).toBe("APPROVED");
      expect(out.traceSummary?.totalRequests).toBe(4);
      expect(out.traceSummary?.usageCoverage.tokenCoverageRate).toBe(0);
      expect(out.traceSummary?.aggregatedUsage.inputTokens).toBeNull();
      expect(out.traceSummary?.aggregatedUsage.costUsd).toBeNull();
      expect(out.hostSignificantStderr).toEqual([]);

      await expect(result).toSatisfyJudge(
        ToolCallJudge({
          ordered: false,
          allowExtras: true,
          params: subsetMatch,
        }),
        {
          expectedTools: [
            "list_workers",
            "create_task",
            "request_approval",
            { name: "dispatch_task", arguments: { worker: "agy", role: "planner" } },
            { name: "dispatch_task", arguments: { worker: "codex", role: "developer" } },
            { name: "dispatch_task", arguments: { worker: "claude", role: "reviewer" } },
            { name: "dispatch_task", arguments: { worker: "grok", role: "researcher" } },
          ],
        },
      );

      recordOfflineCase("offline-e2e-replay-pass-1", Date.now() - started, out, [
        {
          name: "fixture-baseline-vitest",
          passed: baselineVitest.passed,
          score: baselineVitest.passed ? 1 : 0,
        },
        {
          name: "approval-gate-enforced",
          passed:
            out.approvalGateBlocked === true &&
            out.approvalGateErrorCode === "APPROVAL_REQUIRED",
          score: 1,
        },
        {
          name: "all-4-workers-dispatched-in-order",
          passed:
            JSON.stringify(out.workersDispatched) ===
            JSON.stringify(["agy", "codex", "claude", "grok"]),
          score: 1,
        },
        {
          name: "honest-null-usage-preserved",
          passed:
            out.traceSummary?.aggregatedUsage.inputTokens === null &&
            out.traceSummary?.aggregatedUsage.costUsd === null,
          score: 1,
        },
      ]);
    });

    it("reproduces deterministic routing, states, and trace linkage on replay pass 2 and writes offline-eval-report", async ({
      run,
    }) => {
      const started = Date.now();
      const workflow = buildFullOfflineWorkflowConfig(fixture.workspaceDir);
      const result = await run({
        prompt: "Run repeatable offline E2E replay pass 2 on sample-ts-repo.",
        workspace: fixture.workspaceDir,
        steps: workflow.steps,
        continueAfterApproval: {
          decision: "APPROVED",
          comment: "Offline replay pass 2 approved",
          verifyUnapprovedBlocked: true,
          continuationPrompt: "Continue pass 2 after approval.",
          continuationSteps: workflow.continuationSteps,
        },
      });

      const out = result.output;
      expect(out.workersDispatched).toEqual(["agy", "codex", "claude", "grok"]);
      expect(out.dispatches.map((d) => `${d.worker}:${d.role}:${d.status}`)).toEqual(
        firstRunOutput?.dispatches.map((d) => `${d.worker}:${d.role}:${d.status}`),
      );
      expect(out.traceSummary?.totalRequests).toBe(
        firstRunOutput?.traceSummary?.totalRequests,
      );
      expect(out.traceSummary?.runIds).toHaveLength(1);
      expect(out.hostSignificantStderr).toEqual([]);

      const deterministicMatch =
        JSON.stringify(out.workersDispatched) ===
          JSON.stringify(firstRunOutput?.workersDispatched) &&
        out.traceSummary?.totalRequests ===
          firstRunOutput?.traceSummary?.totalRequests;

      recordOfflineCase("offline-e2e-replay-pass-2", Date.now() - started, out, [
        {
          name: "deterministic-replay-match",
          passed: deterministicMatch,
          score: deterministicMatch ? 1 : 0,
        },
        {
          name: "single-runId-trace-linkage",
          passed: (out.traceSummary?.runIds.length ?? 0) === 1,
          score: 1,
        },
        {
          name: "clean-ndjson-host-stderr",
          passed: out.hostSignificantStderr.length === 0,
          score: 1,
        },
      ]);

      // Write report immediately and verify both files exist and parse cleanly
      const report = buildEvalReport({
        reportId: "offline-eval-report",
        mode: "offline",
        cases: collectedCases,
      });
      const written = writeEvalReport(report, resolveEvalReportsDir(), {
        baseName: "offline-eval-report",
        traceSummaries: collectedTraces,
        notes: [
          "Repeatable offline E2E replay executed against an isolated temp copy of fixtures/sample-ts-repo via real PiRunner + real stdio JSON-RPC + real zimo-host --mock-workers.",
        ],
      });

      expect(fs.existsSync(written.jsonPath)).toBe(true);
      expect(fs.existsSync(written.markdownPath)).toBe(true);
      expect(path.basename(written.jsonPath)).toBe("offline-eval-report.json");
      expect(path.basename(written.markdownPath)).toBe("offline-eval-report.md");
    });
  },
);

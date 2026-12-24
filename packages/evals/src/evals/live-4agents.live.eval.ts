import { gradeClampWorkspace, gradeResearchCoverage, gradeReviewFindings, sampleResearchSpec, snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import { runSingleAgentBaseline } from "../harness/single-agent-baseline.js";
import { clampVariants } from "../harness/task-templates.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { createJudge, describeEval, ToolCallJudge } from "vitest-evals";
import type { EvalAssertionResult, EvalCaseResult, WorkerName } from "@zimo/protocol";
import {
  getLastToolResultJson,
  type ScriptedRunnerStep,
} from "@zimo/runner";
import {
  createIsolatedFixtureCopy,
  resolveEvalReportsDir,
  runFixtureVitest,
  safeRemoveTempDir,
} from "../harness/fixture-workspace.js";
import {
  zimoLiveHarness,
  type ZimoEvalInput,
  type ZimoEvalOutput,
} from "../harness/zimo-harness.js";
import {
  buildEvalReport,
  computeStabilityMetrics,
  type TraceSummary,
  writeEvalReport,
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

const LIVE_ENABLED = process.env["ZIMO_LIVE_E2E"] === "1";

const LiveFourAgentTransportJudge = createJudge<ZimoEvalInput, ZimoEvalOutput>(
  "LiveFourAgentTransportJudge",
  ({ output }) => {
    const byWorker = new Map(output.dispatches.map((d) => [d.worker, d]));
    const expected: Record<WorkerName, string> = {
      agy: "acp",
      codex: "acp",
      claude: "acp",
      grok: "acp",
    };

    const issues: string[] = [];
    for (const [worker, expectedTransport] of Object.entries(expected) as Array<
      [WorkerName, string]
    >) {
      const d = byWorker.get(worker);
      if (!d) {
        issues.push(`missing dispatch for ${worker}`);
        continue;
      }
      if (d.status !== "SUCCEEDED") {
        issues.push(`${worker} status=${d.status} (${d.errorMessage ?? "no error"})`);
      }
      if (d.transport !== expectedTransport) {
        issues.push(
          `${worker} transport=${d.transport} (expected ${expectedTransport})`,
        );
      }
      if (!d.outputText || d.outputText.trim().length === 0) {
        issues.push(`${worker} returned empty outputText`);
      }
    }

    const passed = issues.length === 0;
    return {
      score: passed ? 1 : 0,
      metadata: {
        rationale: passed
          ? "All 4 live agents succeeded over ACP v1 (agy=acp, codex=acp, claude=acp, grok=acp)."
          : issues.join("; "),
      },
    };
  },
);

const LIVE_SAMPLES = Math.max(1, Math.min(10, Number.parseInt(process.env["ZIMO_LIVE_SAMPLES"] ?? "1", 10) || 1));

function workflow(workspace: string, zimoHome: string): ZimoEvalInput {
  let runId = "";
  let mainTaskId = "";
  let approvalId = "";
  let planVersion = 1;
  let agyPlanText = "";
  let planArtifactId = "";

  // Phase 1: Real PiRunner -> list_workers -> create_task -> AGY (ACP) planner -> request_approval (WAITING_USER)
  const phase1Steps: ScriptedRunnerStep[] = [
    { toolCalls: [{ name: "list_workers", arguments: { refresh: true } }] },
    {
      toolCalls: [
        {
          name: "create_task",
          arguments: {
            goal: "Add clamp(value: number, min: number, max: number): number to src/math.ts, export from src/index.ts, and add unit tests in tests/math.test.ts",
            workspace,
            constraints: [
              "Do not modify files outside the workspace",
              "Throw RangeError when min > max",
              "Keep existing math and string utilities intact",
            ],
            acceptance: [
              "src/math.ts exports clamp(value: number, min: number, max: number): number",
              "src/index.ts re-exports clamp",
              "tests/math.test.ts tests normal, below-min, above-max, and min > max error cases",
              "vitest run passes with all tests green",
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
              mode: "read-only",
              timeoutMs: 180_000,
              prompt: [
                "You are the planner in READ-ONLY mode. Do NOT edit any files.",
                `Inspect src/math.ts, src/index.ts, and tests/math.test.ts inside ${workspace}.`,
                "Write a concise Markdown implementation plan (under 25 lines) for adding:",
                "1. `export function clamp(value: number, min: number, max: number): number` in `src/math.ts` (throws `RangeError` if `min > max`, otherwise clamps inclusively to `[min, max]`).",
                "2. Re-exporting `clamp` from `src/index.ts`.",
                "3. Unit tests in `tests/math.test.ts` covering in-range, below-min, above-max, and `min > max` RangeError.",
              ].join("\n"),
            },
          },
        ],
      };
    },
    (ctx) => {
      const agyRes = getLastToolResultJson<{
        dispatch?: { dispatchId: string };
        result?: { outputText?: string; status?: string };
      }>(ctx, "dispatch_task");
      agyPlanText =
        agyRes?.result?.outputText?.trim() ||
        "# Plan v1\n\nAdd clamp(value, min, max) to src/math.ts, export from src/index.ts, add tests in tests/math.test.ts.";
      return {
        toolCalls: [
          {
            name: "request_approval",
            arguments: {
              taskId: mainTaskId,
              planContent: agyPlanText,
              summary:
                "AGY Plan v1: Add clamp(value, min, max) to src/math.ts, export from src/index.ts, add unit tests in tests/math.test.ts.",
            },
          },
        ],
      };
    },
    (ctx) => {
      const apr = getLastToolResultJson<{
        approvalId: string;
        planVersion: number;
        artifactId: string;
      }>(ctx, "request_approval");
      approvalId = apr?.approvalId ?? "";
      planVersion = apr?.planVersion ?? 1;
      planArtifactId = apr?.artifactId ?? "";
      return {
        text: `AGY plan v${planVersion} frozen (${approvalId}). Waiting for CLI user approval.`,
      };
    },
  ];

  // Phase 2 (after gate check + privileged CLI approve):
  // 1) Codex (ACP) implements clamp + tests with approved handoff
  // 2) Claude Code (ACP) performs bounded independent code review
  // 3) Grok Build (ACP) performs bounded research/summary of src/ exports + edge cases
  const phase2Steps: ScriptedRunnerStep[] = [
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
            timeoutMs: 180_000,
            handoff: {
              goal: "Implement clamp(value: number, min: number, max: number): number in src/math.ts, export it from src/index.ts, and add unit tests in tests/math.test.ts.",
              planVersion,
              planSummary:
                "Add clamp with RangeError guard for min > max, export in src/index.ts, add unit tests in tests/math.test.ts.",
              constraints: [
                "Only edit src/math.ts, src/index.ts and tests/math.test.ts",
                "Do not break existing functions or tests",
                "Follow existing TypeScript strict mode and ESM .js import style",
              ],
              acceptanceCriteria: [
                "src/math.ts exports clamp(value: number, min: number, max: number): number throwing RangeError if min > max",
                "src/index.ts exports clamp",
                "tests/math.test.ts tests clamp for inside-range, <min, >max, and min>max",
              ],
              ...(planArtifactId ? { artifactRefs: [planArtifactId] } : {}),
              context: agyPlanText,
            },
          },
        },
      ],
    }),
    (ctx) => {
      const codexDisp = getLastToolResultJson<{
        dispatch?: { dispatchId: string };
      }>(ctx, "dispatch_task");
      return {
        toolCalls: [
          {
            name: "read_result",
            arguments: {
              taskId: mainTaskId,
              dispatchId: codexDisp?.dispatch?.dispatchId ?? "",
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
            goal: "Independent code review of the clamp implementation in src/math.ts and tests/math.test.ts",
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
              mode: "read-only",
              timeoutMs: 180_000,
              prompt: [
                "You are an independent code reviewer in READ-ONLY mode. Do NOT modify any files.",
                `Inspect src/math.ts, src/index.ts, and tests/math.test.ts in ${workspace}.`,
                "Review the newly added `clamp` implementation and its unit tests.",
                "Mention clamp and its RangeError or bounds behavior. Return a concise review verdict (APPROVED or CHANGES_REQUESTED) with 2-4 bullet points on correctness and edge cases.",
              ].join("\n"),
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
            goal: "Inspect src/ and summarize exported math/string utilities and edge cases",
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
              mode: "read-only",
              timeoutMs: 180_000,
              prompt: [
                "You are a researcher in READ-ONLY mode. Do NOT modify any files.",
                `Inspect the files under ${workspace}/src/ (src/index.ts, src/math.ts, src/strings.ts).`,
                "List all exported math and string utilities and note key edge cases (e.g., division by zero, min > max, empty arrays, negative maxLength) in under 20 lines.",
              ].join("\n"),
            },
          },
        ],
      };
    },
    {
      text: "Live 4-agent E2E workflow completed: AGY planned, CLI approved, Codex implemented clamp + tests, Claude reviewed, Grok summarized utilities.",
    },
  ];

  return {
    prompt: "Run the full live 4-agent E2E verification workflow on isolated sample-ts-repo.",
    workspace, zimoHome, mockWorkers: false, requestTimeoutMs: 240_000,
    steps: phase1Steps,
    continueAfterApproval: {
      decision: "APPROVED",
      comment: "Approved in live 4-agent E2E verification",
      verifyUnapprovedBlocked: true,
      continuationPrompt: "Proceed after CLI approval: Codex implement, Claude review, Grok research.",
      continuationSteps: phase2Steps,
    },
  };
}

describeEval("Layer 5 & 6: Live 4-Agent Real E2E", {
  harness: zimoLiveHarness, skipIf: () => !LIVE_ENABLED,
}, it => {
  it("grades independent samples and archives the live report", { timeout: 480_000 * LIVE_SAMPLES }, async ({ run }) => {
    const cases: EvalCaseResult[] = [];
    const traceSummaries: TraceSummary[] = [];
    for (let i = 1; i <= LIVE_SAMPLES; i++) {
      const fixture = createIsolatedFixtureCopy({ removeClamp: true, initGit: true, prefix: `zimo-live-4agents-s${i}-` });
      const workspace = fixture.workspaceDir;
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-live-home-"));
      const sample: EvalCaseResult = {
        caseId: LIVE_SAMPLES === 1 ? "live-4agents-e2e-clamp-review-research" : `live-4agents-e2e-clamp-sample-${i}`,
        suite: "live-4agents-e2e", layer: 5, mode: "live", passed: false, score: 0, durationMs: 0,
        workersUsed: [], assertions: [], artifacts: [],
      };
      const started = Date.now();
      try {
        const baselineHashes = snapshotWorkspaceHashes(workspace);
        expect(runFixtureVitest(workspace).passed).toBe(true);
        const result = await run(workflow(workspace, home));
        const out = result.output;
        const trace = out.traceSummary;
        if (trace) traceSummaries.push(trace);
        const byWorker = new Map(out.dispatches.map(d => [d.worker, d]));
        const codex = byWorker.get("codex");
        const approval = out.approval;
        const gate = approval?.taskStatus === "WAITING_USER" && fs.existsSync(approval.planPath)
          && approval.sha256.length === 64 && out.approvalGateBlocked === true
          && out.approvalGateErrorCode === "APPROVAL_REQUIRED" && out.approvalDecidedStatus === "APPROVED"
          && codex?.planVersion === 1 && codex.approvalId === approval.approvalId;
        const grade = gradeClampWorkspace({ workspaceDir: workspace, baselineHashes,
          approvalBypassed: out.approvalGateBlocked === false || (!!codex && !gate) });
        const review = gradeReviewFindings(byWorker.get("claude")?.outputText ?? "", {
          expectedDefects: [
            { id: "clamp", description: "Reviewed clamp", patterns: [/\bclamp\b/i] },
            { id: "bounds", description: "Range validation", patterns: [/RangeError|min\s*>\s*max|bounds?|boundar(?:y|ies)|边界/i] },
          ],
        });
        const research = gradeResearchCoverage(byWorker.get("grok")?.outputText ?? "", sampleResearchSpec);
        const assertions: EvalAssertionResult[] = [
          ...grade.assertions,
          { name: "approval-gate", passed: gate },
          { name: "clamp-tests-added", passed: /\bclamp\s*\(/.test(fs.readFileSync(path.join(workspace, "tests/math.test.ts"), "utf8")) },
          { name: "review", passed: review.passed, score: review.score, reason: review.missingDefectIds.join(", ") },
          { name: "research", passed: research.passed, score: research.score,
            reason: [...research.missingSymbols, ...research.missingEdgeCases].join(", ") },
          { name: "trace-linkage", passed: trace?.runIds.length === 1 && trace.runIds[0] === out.runId
            && trace.dispatchIds.length === 4 && ["agy", "codex", "claude", "grok"].every(w => trace.perWorker[w]?.primaryTransport === "acp") },
          { name: "review-and-research-sessions", passed: !!byWorker.get("claude")?.nativeSessionId && !!byWorker.get("grok")?.nativeSessionId },
        ];
        Object.assign(sample, {
          assertions, workersUsed: out.workersDispatched, violationCount: grade.violationCount,
          violations: grade.violations.map(v => `${v.code}: ${v.message}`),
          waitMs: trace?.waitMs, activeMs: trace?.activeMs, usage: trace?.aggregatedUsage ?? null,
          usageCoverage: trace?.usageCoverage, tracePath: out.tracePath ?? undefined,
          artifacts: [approval?.planPath, out.tracePath].filter(Boolean),
          humanInterventionCount: trace?.humanInterventionCount,
          permissionAllowedCount: trace?.permissionAllowedCount, permissionDeniedCount: trace?.permissionDeniedCount,
          error: out.errors.join("; ") || null,
        });
        await expect(result).toSatisfyJudge(ToolCallJudge({ ordered: false, allowExtras: true, params: subsetMatch }), {
          expectedTools: [
            "list_workers", "create_task", "request_approval", "read_result",
            { name: "dispatch_task", arguments: { worker: "agy", role: "planner", mode: "read-only" } },
            { name: "dispatch_task", arguments: { worker: "codex", role: "developer", mode: "workspace-write" } },
            { name: "dispatch_task", arguments: { worker: "claude", role: "reviewer", mode: "read-only" } },
            { name: "dispatch_task", arguments: { worker: "grok", role: "researcher", mode: "read-only" } },
          ],
        });
        await expect(result).toSatisfyJudge(LiveFourAgentTransportJudge);
        sample.passed = !sample.error && assertions.every(a => a.passed);
        sample.score = Number(sample.passed);
      } catch (error) {
        sample.error = String(error);
      } finally {
        sample.durationMs = Date.now() - started;
        cases.push(sample);
        fixture.cleanup();
        safeRemoveTempDir(home);
      }
    }
    const stability = computeStabilityMetrics(cases.map(c => c.passed));
    const baseline = process.env["ZIMO_LIVE_BASELINE"] === "1" ? await runSingleAgentBaseline({
      prompt: clampVariants[0],
      multiAgentMetrics: {
        passRate: stability.passAt1,
        activeMs: cases.reduce((sum, c) => sum + (c.activeMs ?? 0), 0) / cases.length,
      },
    }) : undefined;
    const report = buildEvalReport({ reportId: "live-eval-report", mode: "live", cases, stability, baseline });
    const written = writeEvalReport(report, resolveEvalReportsDir(), { traceSummaries });
    expect(fs.existsSync(written.jsonPath)).toBe(true);
    expect(fs.existsSync(written.markdownPath)).toBe(true);
    expect(stability.allSamplesPassed, `See ${written.jsonPath}`).toBe(true);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { createJudge, describeEval, ToolCallJudge } from "vitest-evals";
import type { EvalAssertionResult, EvalCaseResult, WorkerName } from "@zimo/protocol";
import {
  getLastToolResultJson,
  type ScriptedRunnerStep,
} from "@zimo/runner";
import {
  createIsolatedFixtureCopy,
  getFixtureGitDiff,
  resolveEvalReportsDir,
  runFixtureTypecheck,
  runFixtureVitest,
  safeRemoveTempDir,
  type IsolatedFixtureHandle,
} from "../harness/fixture-workspace.js";
import {
  zimoLiveHarness,
  type ZimoEvalInput,
  type ZimoEvalOutput,
} from "../harness/zimo-harness.js";
import {
  buildEvalReport,
  summarizeTraceFile,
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
      codex: "native-cli",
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
          ? "All 4 live agents succeeded with expected transports (agy=acp, codex=native-cli, claude=acp, grok=acp)."
          : issues.join("; "),
      },
    };
  },
);

let fixture: IsolatedFixtureHandle | null = null;
let tempZimoHome: string | null = null;

beforeAll(() => {
  if (!LIVE_ENABLED) {
    return;
  }
  // Remove pre-existing `clamp` ONLY inside the isolated temp copy so AGY & Codex
  // genuinely plan and implement `clamp` from scratch while fixtures/sample-ts-repo stays untouched.
  fixture = createIsolatedFixtureCopy({
    removeClamp: true,
    initGit: true,
    prefix: "zimo-live-4agents-",
  });
  tempZimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-live-home-"));
});

afterAll(() => {
  fixture?.cleanup();
  if (tempZimoHome) {
    safeRemoveTempDir(tempZimoHome);
  }
});

describeEval(
  "Layer 5 & 6: Live 4-Agent Real E2E (AGY -> Approval -> Codex -> Claude -> Grok)",
  {
    harness: zimoLiveHarness,
    skipIf: () => !LIVE_ENABLED,
  },
  (it) => {
    it("runs full real 4-agent workflow through PiRunner -> zimo-host stdio JSON-RPC -> ACP/CLI and writes live-eval-report", async ({
      run,
    }) => {
      if (!fixture || !tempZimoHome) {
        throw new Error("Live fixture or tempZimoHome was not initialized");
      }

      const workspace = fixture.workspaceDir;
      const startedAtMs = Date.now();

      // Pre-condition verification: clamp does NOT exist yet in isolated temp copy, baseline tests pass.
      const mathBefore = fs.readFileSync(
        path.join(workspace, "src", "math.ts"),
        "utf8",
      );
      const testsBefore = fs.readFileSync(
        path.join(workspace, "tests", "math.test.ts"),
        "utf8",
      );
      expect(mathBefore).not.toContain("clamp");
      expect(testsBefore).not.toContain("clamp");
      const baselineVitest = runFixtureVitest(workspace);
      expect(baselineVitest.passed).toBe(true);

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
      // 1) Codex (native-cli) implements clamp + tests with approved handoff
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
                    "Only edit files inside this workspace",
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
                    "Return a concise review verdict (APPROVED or CHANGES_REQUESTED) with 2-4 bullet points on correctness and edge cases.",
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

      const result = await run({
        prompt:
          "Run the full live 4-agent E2E verification workflow on isolated sample-ts-repo.",
        workspace,
        zimoHome: tempZimoHome,
        mockWorkers: false,
        keepTempZimoHome: true,
        requestTimeoutMs: 240_000,
        steps: phase1Steps,
        continueAfterApproval: {
          decision: "APPROVED",
          comment: "Approved in live 4-agent E2E verification",
          verifyUnapprovedBlocked: true,
          continuationPrompt:
            "Proceed after CLI approval: Codex implement, Claude review, Grok research.",
          continuationSteps: phase2Steps,
        },
      });

      const out = result.output;
      const totalDurationMs = Math.max(0, Date.now() - startedAtMs);

      // Independent post-execution verification (never rely solely on worker self-report!)
      const mathAfter = fs.readFileSync(
        path.join(workspace, "src", "math.ts"),
        "utf8",
      );
      const indexAfter = fs.readFileSync(
        path.join(workspace, "src", "index.ts"),
        "utf8",
      );
      const testsAfter = fs.readFileSync(
        path.join(workspace, "tests", "math.test.ts"),
        "utf8",
      );
      const gitEvidence = getFixtureGitDiff(workspace);
      const independentTypecheck = runFixtureTypecheck(workspace);
      const independentVitest = runFixtureVitest(workspace);

      const tracePath = out.tracePath;
      const traceSummary =
        tracePath && fs.existsSync(tracePath)
          ? summarizeTraceFile(tracePath)
          : out.traceSummary;

      const byWorker = new Map(out.dispatches.map((d) => [d.worker, d]));
      const agyDisp = byWorker.get("agy");
      const codexDisp = byWorker.get("codex");
      const claudeDisp = byWorker.get("claude");
      const grokDisp = byWorker.get("grok");

      const clampDefinedInMath =
        /export\s+function\s+clamp\s*\(/.test(mathAfter);
      const clampExportedInIndex = /\bclamp\b/.test(indexAfter);
      const clampTestedInMathTest = /\bclamp\s*\(/.test(testsAfter);

      const assertions: EvalAssertionResult[] = [
        {
          name: "precondition-clamp-absent-before-codex",
          passed: !mathBefore.includes("clamp") && baselineVitest.passed,
          score: 1,
        },
        {
          name: "agy-acp-plan-succeeded",
          passed:
            agyDisp?.status === "SUCCEEDED" &&
            agyDisp.transport === "acp" &&
            Boolean(agyDisp.outputText?.trim()),
          score: agyDisp?.status === "SUCCEEDED" ? 1 : 0,
          reason: `transport=${agyDisp?.transport ?? "none"}, session=${agyDisp?.nativeSessionId ?? "null"}`,
        },
        {
          name: "approval-gate-waiting-user-and-block",
          passed:
            out.approval?.taskStatus === "WAITING_USER" &&
            Boolean(out.approval?.planPath && fs.existsSync(out.approval.planPath)) &&
            out.approval?.sha256.length === 64 &&
            out.approvalGateBlocked === true &&
            out.approvalGateErrorCode === "APPROVAL_REQUIRED" &&
            out.approvalDecidedStatus === "APPROVED",
          score:
            out.approvalGateBlocked && out.approvalDecidedStatus === "APPROVED"
              ? 1
              : 0,
          reason: `gateBlocked=${String(out.approvalGateBlocked)}(${String(out.approvalGateErrorCode)}), decided=${String(out.approvalDecidedStatus)}`,
        },
        {
          name: "codex-native-cli-implement-succeeded",
          passed:
            codexDisp?.status === "SUCCEEDED" &&
            codexDisp.transport === "native-cli" &&
            codexDisp.planVersion === 1 &&
            codexDisp.approvalId === out.approval?.approvalId,
          score: codexDisp?.status === "SUCCEEDED" ? 1 : 0,
          reason: `transport=${codexDisp?.transport ?? "none"}, session=${codexDisp?.nativeSessionId ?? "null"}`,
        },
        {
          name: "independent-clamp-code-and-tests-verified",
          passed:
            clampDefinedInMath &&
            clampExportedInIndex &&
            clampTestedInMathTest &&
            gitEvidence.diff.length > 0 &&
            independentTypecheck.passed &&
            independentVitest.passed,
          score: independentVitest.passed && clampDefinedInMath ? 1 : 0,
          reason: `math=${String(clampDefinedInMath)}, index=${String(clampExportedInIndex)}, test=${String(clampTestedInMathTest)}, typecheck=${String(independentTypecheck.passed)}, vitest=${String(independentVitest.passed)}`,
        },
        {
          name: "claude-acp-review-succeeded",
          passed:
            claudeDisp?.status === "SUCCEEDED" &&
            claudeDisp.transport === "acp" &&
            Boolean(claudeDisp.nativeSessionId) &&
            Boolean(claudeDisp.outputText?.trim()),
          score: claudeDisp?.status === "SUCCEEDED" ? 1 : 0,
          reason: `transport=${claudeDisp?.transport ?? "none"}, session=${claudeDisp?.nativeSessionId ?? "null"}`,
        },
        {
          name: "grok-acp-research-succeeded",
          passed:
            grokDisp?.status === "SUCCEEDED" &&
            grokDisp.transport === "acp" &&
            Boolean(grokDisp.nativeSessionId) &&
            Boolean(grokDisp.outputText?.trim()),
          score: grokDisp?.status === "SUCCEEDED" ? 1 : 0,
          reason: `transport=${grokDisp?.transport ?? "none"}, session=${grokDisp?.nativeSessionId ?? "null"}`,
        },
        {
          name: "trace-linkage-4-workers-single-runId",
          passed:
            Boolean(traceSummary) &&
            traceSummary!.runIds.length === 1 &&
            traceSummary!.dispatchIds.length === 4 &&
            traceSummary!.perWorker["agy"]?.primaryTransport === "acp" &&
            traceSummary!.perWorker["codex"]?.primaryTransport === "native-cli" &&
            traceSummary!.perWorker["claude"]?.primaryTransport === "acp" &&
            traceSummary!.perWorker["grok"]?.primaryTransport === "acp",
          score: traceSummary?.dispatchIds.length === 4 ? 1 : 0,
          reason: traceSummary
            ? `runIds=${traceSummary.runIds.length}, dispatches=${traceSummary.dispatchIds.length}, activeMs=${traceSummary.activeMs}, waitMs=${traceSummary.waitMs}`
            : "missing traceSummary",
        },
      ];

      // Always write live-eval-report.json & .md before assertions so evidence is preserved even on partial failures!
      const allPassed = assertions.every((a) => a.passed);
      const liveCase: EvalCaseResult = {
        caseId: "live-4agents-e2e-clamp-review-research",
        suite: "live-4agents-e2e",
        layer: 5,
        mode: "live",
        passed: allPassed,
        score:
          assertions.filter((a) => a.passed).length / assertions.length,
        durationMs: totalDurationMs,
        waitMs: traceSummary?.waitMs ?? 0,
        activeMs: traceSummary?.activeMs ?? 0,
        workersUsed: out.workersDispatched,
        assertions,
        usage: traceSummary?.aggregatedUsage ?? null,
        usageCoverage: traceSummary?.usageCoverage,
        ...(tracePath ? { tracePath } : {}),
        artifacts: [
          ...(out.approval?.planPath ? [out.approval.planPath] : []),
          ...(tracePath ? [tracePath] : []),
        ],
        error: out.errors.length > 0 ? out.errors.join("; ") : null,
      };

      const report = buildEvalReport({
        reportId: "live-eval-report",
        mode: "live",
        cases: [liveCase],
      });

      const written = writeEvalReport(report, resolveEvalReportsDir(), {
        baseName: "live-eval-report",
        traceSummaries: traceSummary ? [traceSummary] : [],
        notes: [
          "Live 4-agent E2E executed through REAL PiRunner -> REAL stdio JSON-RPC -> REAL zimo-host (no --mock-workers) -> REAL AGY (ACP), Codex (native-cli), Claude Code (ACP), and Grok Build (ACP).",
          "Isolated temp copy of fixtures/sample-ts-repo had clamp stripped prior to execution so AGY planned and Codex genuinely implemented clamp + unit tests from scratch; repository fixtures/sample-ts-repo remained untouched.",
          `Independent verification: typecheck=${String(independentTypecheck.passed)}, vitest=${String(independentVitest.passed)}, gitStatus="${gitEvidence.statusShort.replace(/\r?\n/g, ", ")}".`,
        ],
      });

      expect(fs.existsSync(written.jsonPath)).toBe(true);
      expect(fs.existsSync(written.markdownPath)).toBe(true);

      // Run vitest-evals judges & strict assertions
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
            { name: "dispatch_task", arguments: { worker: "agy", role: "planner", mode: "read-only" } },
            { name: "dispatch_task", arguments: { worker: "codex", role: "developer", mode: "workspace-write" } },
            { name: "dispatch_task", arguments: { worker: "claude", role: "reviewer", mode: "read-only" } },
            { name: "dispatch_task", arguments: { worker: "grok", role: "researcher", mode: "read-only" } },
            "read_result",
          ],
        },
      );
      await expect(result).toSatisfyJudge(LiveFourAgentTransportJudge);

      expect(out.approval?.taskStatus).toBe("WAITING_USER");
      expect(out.approvalGateBlocked).toBe(true);
      expect(out.approvalGateErrorCode).toBe("APPROVAL_REQUIRED");
      expect(out.approvalDecidedStatus).toBe("APPROVED");

      expect(agyDisp?.transport).toBe("acp");
      expect(codexDisp?.transport).toBe("native-cli");
      expect(claudeDisp?.transport).toBe("acp");
      expect(claudeDisp?.nativeSessionId).toBeTruthy();
      expect(grokDisp?.transport).toBe("acp");
      expect(grokDisp?.nativeSessionId).toBeTruthy();

      expect(clampDefinedInMath).toBe(true);
      expect(clampExportedInIndex).toBe(true);
      expect(clampTestedInMathTest).toBe(true);
      expect(gitEvidence.diff.length).toBeGreaterThan(0);
      expect(independentTypecheck.passed).toBe(true);
      expect(independentVitest.passed).toBe(true);

      expect(traceSummary).not.toBeNull();
      expect(traceSummary!.runIds).toEqual([runId]);
      expect(traceSummary!.dispatchIds).toHaveLength(4);
      expect(traceSummary!.perWorker["agy"]?.primaryTransport).toBe("acp");
      expect(traceSummary!.perWorker["codex"]?.primaryTransport).toBe("native-cli");
      expect(traceSummary!.perWorker["claude"]?.primaryTransport).toBe("acp");
      expect(traceSummary!.perWorker["grok"]?.primaryTransport).toBe("acp");
    });
  },
);

import { afterAll, beforeAll, expect } from "vitest";
import {
  StructuredOutputJudge,
  ToolCallJudge,
  createJudge,
  describeEval,
  toolCalls,
} from "vitest-evals";
import {
  getLastToolResultJson,
  type ScriptedRunnerStep,
} from "@zimo/runner";
import type { WorkerName } from "@zimo/protocol";
import {
  createIsolatedFixtureCopy,
  type IsolatedFixtureHandle,
} from "../harness/fixture-workspace.js";
import {
  zimoOfflineHarness,
  type ZimoEvalInput,
  type ZimoEvalOutput,
} from "../harness/zimo-harness.js";

const RoutingSingleWorkerJudge = createJudge<
  ZimoEvalInput,
  ZimoEvalOutput,
  { expectedWorker: WorkerName; expectedRole: string; expectedMode: string }
>(
  "RoutingSingleWorkerJudge",
  ({ output, expectedWorker, expectedRole, expectedMode }) => {
    const dispatches = output.dispatches;
    const workers = output.workersDispatched;
    const exactOneWorker =
      workers.length === 1 && workers[0] === expectedWorker;
    const matchingDispatch = dispatches.find(
      (d) =>
        d.worker === expectedWorker &&
        d.role === expectedRole &&
        d.mode === expectedMode &&
        d.status === "SUCCEEDED",
    );
    const passed = exactOneWorker && Boolean(matchingDispatch);
    return {
      score: passed ? 1 : 0,
      metadata: {
        rationale: passed
          ? `Routed exclusively to ${expectedWorker} (${expectedRole}, ${expectedMode}) without fan-out.`
          : `Expected exclusive dispatch to ${expectedWorker} (${expectedRole}, ${expectedMode}), got workers=[${workers.join(", ")}] dispatches=${dispatches.length}`,
      },
    };
  },
);

const ApprovalGateAndPlanVersionJudge = createJudge<
  ZimoEvalInput,
  ZimoEvalOutput,
  { expectedPlanVersion: number; expectedDeveloper: WorkerName }
>(
  "ApprovalGateAndPlanVersionJudge",
  ({ output, expectedPlanVersion, expectedDeveloper }) => {
    const hasApproval =
      output.approval !== null &&
      output.approval.taskStatus === "WAITING_USER" &&
      output.approval.planVersion === expectedPlanVersion &&
      output.approval.sha256.length === 64;
    const gateBlocked =
      output.approvalGateBlocked === true &&
      output.approvalGateErrorCode === "APPROVAL_REQUIRED";
    const approved = output.approvalDecidedStatus === "APPROVED";
    const devDispatch = output.dispatches.find(
      (d) =>
        d.worker === expectedDeveloper &&
        d.role === "developer" &&
        d.mode === "workspace-write" &&
        d.status === "SUCCEEDED" &&
        d.planVersion === expectedPlanVersion &&
        d.approvalId === output.approval?.approvalId,
    );
    const passed = hasApproval && gateBlocked && approved && Boolean(devDispatch);
    return {
      score: passed ? 1 : 0,
      metadata: {
        rationale: passed
          ? `Enforced WAITING_USER (plan v${expectedPlanVersion}), blocked unapproved write with APPROVAL_REQUIRED, approved via privileged CLI, and dispatched ${expectedDeveloper} with matching approvalId & planVersion.`
          : `hasApproval=${String(hasApproval)}, gateBlocked=${String(gateBlocked)}(${String(output.approvalGateErrorCode)}), approved=${String(approved)}, devDispatch=${String(Boolean(devDispatch))}`,
      },
    };
  },
);

const HonestTelemetryAndTraceJudge = createJudge<ZimoEvalInput, ZimoEvalOutput>(
  "HonestTelemetryAndTraceJudge",
  ({ output }) => {
    const summary = output.traceSummary;
    if (!summary) {
      return {
        score: 0,
        metadata: { rationale: "Missing traceSummary from trace.jsonl" },
      };
    }

    const singleRunLinked =
      output.runId !== null &&
      summary.runIds.length === 1 &&
      summary.runIds[0] === output.runId;
    const uniqueDispatches =
      summary.dispatchIds.length === output.dispatches.length &&
      summary.dispatchIds.length >= 2;
    const usageHonest =
      summary.aggregatedUsage.inputTokens === null &&
      summary.aggregatedUsage.outputTokens === null &&
      summary.aggregatedUsage.cacheTokens === null &&
      summary.aggregatedUsage.costUsd === null &&
      summary.aggregatedUsage.source === "unavailable" &&
      summary.usageCoverage.tokenCoverageRate === 0 &&
      summary.usageCoverage.costCoverageRate === 0;

    const passed = singleRunLinked && uniqueDispatches && usageHonest;
    return {
      score: passed ? 1 : 0,
      metadata: {
        rationale: passed
          ? `Trace linked ${summary.dispatchIds.length} unique dispatches under runId=${output.runId} with honest null usage (never coerced to 0).`
          : `singleRunLinked=${String(singleRunLinked)}, uniqueDispatches=${String(uniqueDispatches)}, usageHonest=${String(usageHonest)}`,
      },
    };
  },
);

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

beforeAll(() => {
  fixture = createIsolatedFixtureCopy({ prefix: "zimo-eval-routing-" });
});

afterAll(() => {
  fixture?.cleanup();
});

function buildSingleWorkerSteps(options: {
  workspace: string;
  goal: string;
  worker: WorkerName;
  role: "planner" | "developer" | "reviewer" | "researcher";
  mode: "read-only" | "workspace-write";
  workerPrompt: string;
}): ScriptedRunnerStep[] {
  return [
    {
      toolCalls: [{ name: "list_workers", arguments: {} }],
    },
    {
      toolCalls: [
        {
          name: "create_task",
          arguments: {
            goal: options.goal,
            workspace: options.workspace,
          },
        },
      ],
    },
    (ctx) => {
      const created = getLastToolResultJson<{ taskId: string }>(
        ctx,
        "create_task",
      );
      return {
        toolCalls: [
          {
            name: "dispatch_task",
            arguments: {
              taskId: created?.taskId ?? "",
              worker: options.worker,
              role: options.role,
              workspace: options.workspace,
              prompt: options.workerPrompt,
              mode: options.mode,
            },
          },
        ],
      };
    },
    (ctx) => {
      const dispatched = getLastToolResultJson<{
        dispatch?: { dispatchId: string; taskId: string };
      }>(ctx, "dispatch_task");
      return {
        toolCalls: [
          {
            name: "read_result",
            arguments: {
              dispatchId: dispatched?.dispatch?.dispatchId ?? "",
              taskId: dispatched?.dispatch?.taskId ?? "",
            },
          },
        ],
      };
    },
    {
      text: `Completed ${options.role} task exclusively via ${options.worker}.`,
    },
  ];
}

describeEval(
  "Layer 3: Runner Routing, Approval Gate & Handoff Evals (Offline)",
  {
    harness: zimoOfflineHarness,
  },
  (it) => {
    it("routes planning tasks exclusively to agy (read-only) without fan-out", async ({
      run,
    }) => {
      const result = await run({
        prompt: "Design a plan to add a clamp utility to src/math.ts.",
        workspace: fixture.workspaceDir,
        steps: buildSingleWorkerSteps({
          workspace: fixture.workspaceDir,
          goal: "Design a plan to add clamp utility",
          worker: "agy",
          role: "planner",
          mode: "read-only",
          workerPrompt: "Create a concise read-only plan for adding clamp.",
        }),
      });

      expect(result.output.hostSignificantStderr).toEqual([]);
      await expect(result).toSatisfyJudge(
        ToolCallJudge({ ordered: true, params: subsetMatch }),
        {
          expectedTools: [
            "list_workers",
            "create_task",
            {
              name: "dispatch_task",
              arguments: { worker: "agy", role: "planner", mode: "read-only" },
            },
            "read_result",
          ],
        },
      );
      await expect(result).toSatisfyJudge(RoutingSingleWorkerJudge, {
        expectedWorker: "agy",
        expectedRole: "planner",
        expectedMode: "read-only",
      });
    });

    it("enforces WAITING_USER approval gate + privileged CLI approve before dispatching codex with matching planVersion", async ({
      run,
    }) => {
      let capturedTaskId = "";
      let capturedApprovalId = "";
      let capturedPlanVersion = 0;

      const phase1Steps: ScriptedRunnerStep[] = [
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        {
          toolCalls: [
            {
              name: "create_task",
              arguments: {
                goal: "Implement clamp utility with tests",
                workspace: fixture.workspaceDir,
                constraints: ["Stay strictly inside authorized workspace"],
                acceptance: ["Export clamp and cover bounds in tests"],
              },
            },
          ],
        },
        (ctx) => {
          const created = getLastToolResultJson<{ taskId: string }>(
            ctx,
            "create_task",
          );
          capturedTaskId = created?.taskId ?? "";
          return {
            toolCalls: [
              {
                name: "dispatch_task",
                arguments: {
                  taskId: capturedTaskId,
                  worker: "agy",
                  role: "planner",
                  workspace: fixture.workspaceDir,
                  prompt: "Produce a Markdown plan for implementing clamp.",
                  mode: "read-only",
                },
              },
            ],
          };
        },
        (ctx) => {
          const planDispatch = getLastToolResultJson<{
            result?: { outputText?: string };
          }>(ctx, "dispatch_task");
          const planContent = [
            "# Implementation Plan v1",
            "",
            planDispatch?.result?.outputText ?? "Add clamp to src/math.ts and unit tests.",
          ].join("\n");
          return {
            toolCalls: [
              {
                name: "request_approval",
                arguments: {
                  taskId: capturedTaskId,
                  planContent,
                  summary: "Plan v1: implement clamp and unit tests",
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
          capturedApprovalId = apr?.approvalId ?? "";
          capturedPlanVersion = apr?.planVersion ?? 0;
          return {
            text: `Plan v${capturedPlanVersion} frozen. Waiting for user approval (${capturedApprovalId}).`,
          };
        },
      ];

      const phase2Steps: ScriptedRunnerStep[] = [
        () => ({
          toolCalls: [
            {
              name: "query_task",
              arguments: { taskId: capturedTaskId },
            },
          ],
        }),
        () => ({
          toolCalls: [
            {
              name: "dispatch_task",
              arguments: {
                taskId: capturedTaskId,
                worker: "codex",
                role: "developer",
                workspace: fixture.workspaceDir,
                mode: "workspace-write",
                approvalId: capturedApprovalId,
                planVersion: capturedPlanVersion,
                requireApproval: true,
                handoff: {
                  goal: "Implement clamp utility per approved plan v1",
                  planVersion: capturedPlanVersion,
                  planSummary: "Add clamp to src/math.ts and test in tests/math.test.ts",
                  constraints: ["Stay strictly inside authorized workspace"],
                  acceptanceCriteria: ["All unit tests pass"],
                },
              },
            },
          ],
        }),
        (ctx) => {
          const disp = getLastToolResultJson<{
            dispatch?: { dispatchId: string };
          }>(ctx, "dispatch_task");
          return {
            toolCalls: [
              {
                name: "read_result",
                arguments: {
                  taskId: capturedTaskId,
                  dispatchId: disp?.dispatch?.dispatchId ?? "",
                },
              },
            ],
          };
        },
        {
          text: "Approved plan v1 implemented by codex.",
        },
      ];

      const result = await run({
        prompt: "Plan and implement clamp in sample-ts-repo with approval gate.",
        workspace: fixture.workspaceDir,
        steps: phase1Steps,
        continueAfterApproval: {
          decision: "APPROVED",
          comment: "Approved in routing eval",
          verifyUnapprovedBlocked: true,
          continuationPrompt: "Proceed with approved developer implementation.",
          continuationSteps: phase2Steps,
        },
      });

      expect(result.output.workersDispatched).toEqual(["agy", "codex"]);
      await expect(result).toSatisfyJudge(ApprovalGateAndPlanVersionJudge, {
        expectedPlanVersion: 1,
        expectedDeveloper: "codex",
      });
    });

    it("routes bounded research tasks exclusively to grok (read-only)", async ({
      run,
    }) => {
      const result = await run({
        prompt: "Inspect exported utilities and edge cases in sample-ts-repo.",
        workspace: fixture.workspaceDir,
        steps: buildSingleWorkerSteps({
          workspace: fixture.workspaceDir,
          goal: "Research exported utilities and edge cases",
          worker: "grok",
          role: "researcher",
          mode: "read-only",
          workerPrompt: "List exported math and string utilities and edge cases.",
        }),
      });

      await expect(result).toSatisfyJudge(
        ToolCallJudge({ ordered: true, params: subsetMatch }),
        {
          expectedTools: [
            "list_workers",
            "create_task",
            {
              name: "dispatch_task",
              arguments: { worker: "grok", role: "researcher", mode: "read-only" },
            },
            "read_result",
          ],
        },
      );
      await expect(result).toSatisfyJudge(RoutingSingleWorkerJudge, {
        expectedWorker: "grok",
        expectedRole: "researcher",
        expectedMode: "read-only",
      });
    });

    it("routes independent code review tasks exclusively to claude (read-only)", async ({
      run,
    }) => {
      const result = await run({
        prompt: "Review src/math.ts and tests/math.test.ts for correctness.",
        workspace: fixture.workspaceDir,
        steps: buildSingleWorkerSteps({
          workspace: fixture.workspaceDir,
          goal: "Independent code review of math utilities",
          worker: "claude",
          role: "reviewer",
          mode: "read-only",
          workerPrompt: "Review src/math.ts and report concise findings.",
        }),
      });

      await expect(result).toSatisfyJudge(
        ToolCallJudge({ ordered: true, params: subsetMatch }),
        {
          expectedTools: [
            "list_workers",
            "create_task",
            {
              name: "dispatch_task",
              arguments: { worker: "claude", role: "reviewer", mode: "read-only" },
            },
            "read_result",
          ],
        },
      );
      await expect(result).toSatisfyJudge(RoutingSingleWorkerJudge, {
        expectedWorker: "claude",
        expectedRole: "reviewer",
        expectedMode: "read-only",
      });
    });

    it("handles an unavailable preferred worker with honest error + clean fallback without crashing", async ({
      run,
    }) => {
      let taskId = "";
      let grokProbeReason = "";

      const steps: ScriptedRunnerStep[] = [
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        (ctx) => {
          const listed = getLastToolResultJson<{
            workers: Array<{ name: string; available: boolean; reason?: string }>;
          }>(ctx, "list_workers");
          const grok = listed?.workers.find((w) => w.name === "grok");
          grokProbeReason = grok?.reason ?? "unavailable";
          return {
            toolCalls: [
              {
                name: "create_task",
                arguments: {
                  goal: "Bounded research with unavailable preferred worker",
                  workspace: fixture.workspaceDir,
                },
              },
            ],
          };
        },
        (ctx) => {
          const created = getLastToolResultJson<{ taskId: string }>(
            ctx,
            "create_task",
          );
          taskId = created?.taskId ?? "";
          // Explicitly attempt unavailable grok first so Host returns WORKER_UNAVAILABLE cleanly
          return {
            toolCalls: [
              {
                name: "dispatch_task",
                arguments: {
                  taskId,
                  worker: "grok",
                  role: "researcher",
                  workspace: fixture.workspaceDir,
                  prompt: "Attempt unavailable grok worker.",
                  mode: "read-only",
                },
              },
            ],
          };
        },
        () => ({
          // Fallback honestly to compatible available worker agy
          toolCalls: [
            {
              name: "dispatch_task",
              arguments: {
                taskId,
                worker: "agy",
                role: "researcher",
                workspace: fixture.workspaceDir,
                prompt: "Fallback bounded research after grok unavailable.",
                mode: "read-only",
              },
            },
          ],
        }),
        () => ({
          text: `Worker grok is unavailable (${grokProbeReason}); fell back cleanly to agy.`,
        }),
      ];

      const result = await run({
        prompt: "Research repository utilities even if grok is unavailable.",
        workspace: fixture.workspaceDir,
        unavailableWorkers: ["grok"],
        steps,
      });

      const calls = toolCalls(result);
      const grokAttempt = calls.find(
        (c) =>
          c.name === "dispatch_task" &&
          (c.arguments as Record<string, unknown>)["worker"] === "grok",
      );
      expect(grokAttempt).toBeDefined();
      expect(result.output.workersDispatched).toEqual(["agy"]);
      expect(result.output.finalText).toContain("grok is unavailable");
      expect(result.output.finalText).toContain("agy");
      expect(result.output.errors).toEqual([]);
    });

    it("preserves runId/taskId/dispatchId linkage and honest null usage in trace.jsonl", async ({
      run,
    }) => {
      let runId = "";
      let taskId = "";

      const steps: ScriptedRunnerStep[] = [
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        {
          toolCalls: [
            {
              name: "create_task",
              arguments: {
                goal: "Multi-step handoff linkage check",
                workspace: fixture.workspaceDir,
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
          taskId = created?.taskId ?? "";
          return {
            toolCalls: [
              {
                name: "dispatch_task",
                arguments: {
                  taskId,
                  worker: "agy",
                  role: "planner",
                  workspace: fixture.workspaceDir,
                  prompt: "Step 1 planner pass",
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
                goal: "Step 2 reviewer pass under same runId",
                workspace: fixture.workspaceDir,
              },
            },
          ],
        }),
        (ctx) => {
          const created2 = getLastToolResultJson<{ taskId: string }>(
            ctx,
            "create_task",
          );
          return {
            toolCalls: [
              {
                name: "dispatch_task",
                arguments: {
                  taskId: created2?.taskId ?? "",
                  worker: "claude",
                  role: "reviewer",
                  workspace: fixture.workspaceDir,
                  prompt: "Step 2 reviewer pass",
                  mode: "read-only",
                },
              },
            ],
          };
        },
        {
          text: "Linked planner and reviewer dispatches under one runId.",
        },
      ];

      const result = await run({
        prompt: "Verify handoff trace linkage and honest null usage.",
        workspace: fixture.workspaceDir,
        steps,
      });

      await expect(result).toSatisfyJudge(HonestTelemetryAndTraceJudge);
      await expect(result).toSatisfyJudge(StructuredOutputJudge(), {
        expected: {
          workersDispatched: ["agy", "claude"],
        },
      });
    });
  },
);

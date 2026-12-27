import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ZimoRpcError,
  type RequestApprovalResult,
  type TraceEvent,
  type Usage,
  type WorkerName,
  type WorkerRole,
  type WorkerTransport,
} from "@zimo/protocol";
import {
  HostClient,
  PiRunner,
  loadZimoConfig,
  type LoadedZimoConfig,
  createScriptedRunnerStreamFn,
  type PiRunnerOptions,
  type PiRunnerRunResult,
  type RunnerToolCallRecord,
  type ScriptedRunnerStep,
} from "@zimo/runner";

export type ZimoStreamFn = NonNullable<PiRunnerOptions["streamFn"]>;
import {
  createHarness,
  toJsonValue,
  type Harness,
  type JsonValue,
  type TranscriptEvent,
  type UsageSummary,
} from "vitest-evals";
import { summarizeTraceFile, type TraceSummary } from "../report.js";
import { safeRemoveTempDir } from "./fixture-workspace.js";

export interface ApprovalContinuationConfig {
  decision: "APPROVED" | "REJECTED";
  comment?: string;
  decidedBy?: string;
  /**
   * When true, before calling privileged CLI `decide_approval`, attempts a
   * `workspace-write` `dispatch_task` without an approved approvalId and
   * asserts Host rejects it with `APPROVAL_REQUIRED`.
   */
  verifyUnapprovedBlocked?: boolean;
  continuationPrompt: string;
  continuationSteps?: readonly ScriptedRunnerStep[];
  continuationStreamFn?: ZimoStreamFn;
}

export interface ZimoEvalInput {
  prompt: string;
  workspace: string;
  zimoHome?: string;
  /** Defaults to harness `defaultMockWorkers` (`true` for offline, `false` for live). */
  mockWorkers?: boolean;
  /**
   * Optional list of unavailable workers (triggers stdio `mock-host-entry.js`
   * with `MockWorkerAdapter` unavailable overrides over real JSON-RPC stdio).
   */
  unavailableWorkers?: readonly WorkerName[];
  /** Optional list of failing mock workers. */
  failingWorkers?: readonly WorkerName[];
  timeoutWorkers?: readonly WorkerName[];
  slowWorkers?: Partial<Record<WorkerName, number>>;
  /** Scripted steps for real `PiRunner` (or provide `streamFn` directly). */
  steps?: readonly ScriptedRunnerStep[];
  streamFn?: ZimoStreamFn;
  useRealRunnerLlm?: boolean;
  runnerConfig?: LoadedZimoConfig;
  continueAfterApproval?: ApprovalContinuationConfig;
  requestTimeoutMs?: number;
  maxTurns?: number;
  env?: NodeJS.ProcessEnv;
  keepTempZimoHome?: boolean;
}

export interface NormalizedDispatchInfo {
  dispatchId: string;
  taskId: string;
  sessionId: string | null;
  worker: WorkerName;
  role: WorkerRole;
  mode: string;
  status: string;
  transport: WorkerTransport | "unknown";
  nativeSessionId: string | null;
  planVersion: number | null;
  approvalId: string | null;
  outputText: string | null;
  errorMessage: string | null;
  usage: Usage;
}

export type ZimoEvalOutput = {
  finalText: string;
  runId: string | null;
  taskIds: string[];
  workersDispatched: WorkerName[];
  dispatches: NormalizedDispatchInfo[];
  approval: RequestApprovalResult | null;
  approvalDecidedStatus: string | null;
  approvalGateBlocked: boolean | null;
  approvalGateErrorCode: string | null;
  tracePath: string | null;
  traceSummary: TraceSummary | null;
  hostSignificantStderr: string[];
  errors: string[];
} & { [key: string]: JsonValue };

export interface CreateZimoHarnessOptions {
  name?: string;
  defaultMockWorkers?: boolean;
  defaultRequestTimeoutMs?: number;
}

function buildHostClientOptions(input: {
  zimoHome: string;
  workspace: string;
  privilegedCli: boolean;
  mockWorkers: boolean;
  unavailableWorkers?: readonly WorkerName[];
  failingWorkers?: readonly WorkerName[];
  timeoutWorkers?: readonly WorkerName[];
  slowWorkers?: Partial<Record<WorkerName, number>>;
  requestTimeoutMs: number;
  env?: NodeJS.ProcessEnv;
}) {
  const needsCustomConfig =
    (input.unavailableWorkers?.length ?? 0) > 0 ||
    (input.failingWorkers?.length ?? 0) > 0 ||
    (input.timeoutWorkers?.length ?? 0) > 0 ||
    Object.keys(input.slowWorkers ?? {}).length > 0;

  if (needsCustomConfig) {
    fs.mkdirSync(input.zimoHome, { recursive: true });
    const configPath = path.join(input.zimoHome, "config.json");
    const existing = fs.existsSync(configPath)
      ? (JSON.parse(fs.readFileSync(configPath, "utf8")) as { workers?: Record<string, unknown> })
      : {};
    const workers: Record<string, unknown> = { ...(existing.workers ?? {}) };
    const unavailable = new Set(input.unavailableWorkers ?? []);
    const failing = new Set(input.failingWorkers ?? []);
    const timeout = new Set(input.timeoutWorkers ?? []);
    const slow = input.slowWorkers ?? {};

    for (const w of ["agy", "codex", "claude", "grok"] as const) {
      if (unavailable.has(w)) {
        workers[w] = { enabled: false };
      } else if (failing.has(w) || timeout.has(w) || slow[w] !== undefined) {
        if (!workers[w]) {
          const delay = slow[w] ?? 0;
          const workerScript = path.join(input.zimoHome, `eval-worker-${w}.cjs`);
          const body = timeout.has(w)
            ? "setInterval(() => {}, 1000);"
            : failing.has(w)
              ? 'console.error("eval worker failed"); process.exit(7);'
              : `console.log("ok:${w}");`;
          fs.writeFileSync(
            workerScript,
            `if (process.argv.includes("--version")) { console.log("1.0.0-eval"); process.exit(0); }
process.stdin.resume();
setTimeout(() => { ${body} }, ${Math.max(0, Math.floor(delay))});
`,
          );
          workers[w] = { binaryPath: workerScript, preferAcp: false };
        }
      } else if (input.mockWorkers && !workers[w]) {
        const okScript = path.join(input.zimoHome, `eval-ok-${w}.cjs`);
        fs.writeFileSync(
          okScript,
          `if (process.argv.includes("--version")) { console.log("1.0.0-eval"); process.exit(0); }
console.log("mock_${w}_eval_ok");
`,
        );
        workers[w] = { binaryPath: okScript, preferAcp: false };
      }
    }
    fs.writeFileSync(configPath, JSON.stringify({ ...existing, workers }));
    return {
      zimoHome: input.zimoHome,
      allowedWorkspaces: [input.workspace],
      privilegedCli: input.privilegedCli,
      mockWorkers: false,
      requestTimeoutMs: input.requestTimeoutMs,
      ...(input.env ? { env: input.env } : {}),
    };
  }

  return {
    zimoHome: input.zimoHome,
    allowedWorkspaces: [input.workspace],
    privilegedCli: input.privilegedCli,
    mockWorkers: input.mockWorkers,
    requestTimeoutMs: input.requestTimeoutMs,
    ...(input.env ? { env: input.env } : {}),
  };
}

function appendRunnerPhaseToTranscript(
  events: TranscriptEvent[],
  userPrompt: string,
  phaseResult: PiRunnerRunResult,
): void {
  events.push({
    type: "message",
    role: "user",
    content: userPrompt,
  });

  for (const tc of phaseResult.toolCalls) {
    const normalizedArgs = toJsonValue(tc.args);
    const argsRecord: Record<string, JsonValue> =
      normalizedArgs &&
      typeof normalizedArgs === "object" &&
      !Array.isArray(normalizedArgs)
        ? (normalizedArgs as Record<string, JsonValue>)
        : {};
    const normalizedResult = (toJsonValue(tc.result) ?? null) as JsonValue;
    events.push({
      type: "tool_call",
      id: tc.toolCallId,
      name: tc.toolName,
      arguments: argsRecord,
      ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
    });
    const errorMsg =
      tc.isError &&
      normalizedResult &&
      typeof normalizedResult === "object" &&
      !Array.isArray(normalizedResult) &&
      typeof (normalizedResult as Record<string, unknown>)["message"] ===
        "string"
        ? String((normalizedResult as Record<string, unknown>)["message"])
        : tc.isError
          ? `Tool ${tc.toolName} returned an error`
          : undefined;
    events.push({
      type: "tool_result",
      toolCallId: tc.toolCallId,
      name: tc.toolName,
      content: normalizedResult,
      ...(errorMsg ? { error: { message: errorMsg } } : {}),
      ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
    });
  }

  if (phaseResult.finalText) {
    events.push({
      type: "message",
      role: "assistant",
      content: phaseResult.finalText,
    });
  }
}

function buildUsageSummary(
  traceSummary: TraceSummary | null,
  runnerResults: readonly PiRunnerRunResult[],
): UsageSummary {
  const usage: UsageSummary = {};

  // Only populate numeric usage fields when honestly reported; never fabricate 0.
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let totalCost: number | undefined;

  if (traceSummary) {
    if (traceSummary.aggregatedUsage.inputTokens !== null) {
      inputTokens = traceSummary.aggregatedUsage.inputTokens;
    }
    if (traceSummary.aggregatedUsage.outputTokens !== null) {
      outputTokens = traceSummary.aggregatedUsage.outputTokens;
    }
    if (traceSummary.aggregatedUsage.costUsd !== null) {
      totalCost = traceSummary.aggregatedUsage.costUsd;
    }
  }

  for (const r of runnerResults) {
    if (r.usage.source === "pi_ai") {
      if (r.usage.inputTokens !== null) {
        inputTokens = (inputTokens ?? 0) + r.usage.inputTokens;
      }
      if (r.usage.outputTokens !== null) {
        outputTokens = (outputTokens ?? 0) + r.usage.outputTokens;
      }
      if (r.usage.costUsd !== null) {
        totalCost = (totalCost ?? 0) + r.usage.costUsd;
      }
    }
  }

  if (inputTokens !== undefined) {
    usage.inputTokens = inputTokens;
  }
  if (outputTokens !== undefined) {
    usage.outputTokens = outputTokens;
  }
  if (inputTokens !== undefined || outputTokens !== undefined) {
    usage.totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  }
  if (totalCost !== undefined) {
    usage.costUsd = totalCost;
  }

  return usage;
}

function extractDispatchesFromToolCalls(
  toolCalls: readonly RunnerToolCallRecord[],
  traceEvents: readonly TraceEvent[],
): NormalizedDispatchInfo[] {
  const transportByDispatch = new Map<string, WorkerTransport>();
  for (const evt of traceEvents) {
    if (
      (evt.eventType === "worker.started" || evt.eventType === "worker.finished") &&
      evt.dispatchId &&
      evt.payload &&
      typeof evt.payload["transport"] === "string"
    ) {
      const t = evt.payload["transport"];
      if (t === "acp" || t === "native-cli" || t === "mock") {
        transportByDispatch.set(evt.dispatchId, t);
      }
    }
  }

  const dispatches: NormalizedDispatchInfo[] = [];

  for (const tc of toolCalls) {
    if (tc.toolName !== "dispatch_task" || tc.isError) {
      continue;
    }
    const details = tc.result as
      | {
          dispatch?: {
            dispatchId: string;
            taskId: string;
            sessionId: string;
            worker: WorkerName;
            status: string;
          };
          result?: {
            dispatchId: string;
            taskId: string;
            sessionId: string | null;
            worker: WorkerName;
            role: WorkerRole;
            status: string;
            nativeSessionId: string | null;
            outputText: string | null;
            errorMessage: string | null;
            usage: Usage;
          };
        }
      | undefined;

    if (!details?.dispatch) {
      continue;
    }

    const args = (tc.args ?? {}) as Record<string, unknown>;
    const dispatchId = details.dispatch.dispatchId;
    const res = details.result;

    dispatches.push({
      dispatchId,
      taskId: details.dispatch.taskId,
      sessionId: res?.sessionId ?? details.dispatch.sessionId ?? null,
      worker: res?.worker ?? details.dispatch.worker,
      role: (res?.role ?? (args["role"] as WorkerRole) ?? "developer"),
      mode: typeof args["mode"] === "string" ? args["mode"] : "read-only",
      status: res?.status ?? details.dispatch.status,
      transport: transportByDispatch.get(dispatchId) ?? "unknown",
      nativeSessionId: res?.nativeSessionId ?? null,
      planVersion:
        typeof args["planVersion"] === "number" ? args["planVersion"] : null,
      approvalId:
        typeof args["approvalId"] === "string" ? args["approvalId"] : null,
      outputText: res?.outputText ?? null,
      errorMessage: res?.errorMessage ?? null,
      usage: res?.usage ?? {
        inputTokens: null,
        outputTokens: null,
        cacheTokens: null,
        costUsd: null,
        source: "unavailable",
        reason: "dispatch_result_not_awaited",
      },
    });
  }

  return dispatches;
}

/**
 * Custom `vitest-evals` harness built with `createHarness(...)` that drives the
 * REAL `PiRunner` (`@earendil-works/pi-agent-core`) over REAL stdio JSON-RPC 2.0
 * to the REAL `zimo-host` control plane.
 */
export function createZimoHarness(
  options: CreateZimoHarnessOptions = {},
): Harness<ZimoEvalInput, ZimoEvalOutput> {
  const defaultMockWorkers = options.defaultMockWorkers ?? true;
  const defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? 60_000;

  return createHarness<ZimoEvalInput, ZimoEvalOutput>({
    name: options.name ?? "zimo-pi-runner-host",
    run: async ({ input, setArtifact }) => {
      const startedAtMs = Date.now();
      const mockWorkers = input.mockWorkers ?? defaultMockWorkers;
      const requestTimeoutMs = input.requestTimeoutMs ?? defaultRequestTimeoutMs;
      const ownedTempZimoHome = !input.zimoHome;
      const zimoHome =
        input.zimoHome ?? fs.mkdtempSync(path.join(os.tmpdir(), "zimo-eval-home-"));

      const hostClient = new HostClient(
        buildHostClientOptions({
          zimoHome,
          workspace: input.workspace,
          privilegedCli: false,
          mockWorkers,
          unavailableWorkers: input.unavailableWorkers,
          failingWorkers: input.failingWorkers,
          timeoutWorkers: input.timeoutWorkers,
          slowWorkers: input.slowWorkers,
          requestTimeoutMs,
          env: input.env,
        }),
      );

      const receivedEvents: TraceEvent[] = [];
      const unsubscribeEvents = hostClient.onEvent((evt) => {
        receivedEvents.push(evt);
      });

      const transcriptEvents: TranscriptEvent[] = [];
      const allToolCalls: RunnerToolCallRecord[] = [];
      const runnerResults: PiRunnerRunResult[] = [];
      const errors: string[] = [];

      let approval: RequestApprovalResult | null = null;
      let approvalDecidedStatus: string | null = null;
      let approvalGateBlocked: boolean | null = null;
      let approvalGateErrorCode: string | null = null;

      try {
        const streamFn =
          input.streamFn ??
          (input.steps ? createScriptedRunnerStreamFn(input.steps) : undefined);

        const config = !streamFn && input.useRealRunnerLlm
          ? input.runnerConfig ?? loadZimoConfig({ env: input.env })
          : undefined;
        if (!streamFn && !config?.runner) {
          throw new Error(
            "ZimoEvalInput requires `steps`, `streamFn` or a configured real Runner to drive PiRunner",
          );
        }

        const runner = new PiRunner({
          hostClient,
          ...(streamFn ? { streamFn } : { config, env: input.env, maxTurns: input.maxTurns ?? 8 }),
          defaultWorkspace: input.workspace,
          awaitDispatch: true,
          ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
        });

        const phase1 = await runner.prompt(input.prompt);
        runnerResults.push(phase1);
        allToolCalls.push(...phase1.toolCalls);
        appendRunnerPhaseToTranscript(transcriptEvents, input.prompt, phase1);
        if (phase1.errorMessage) {
          errors.push(phase1.errorMessage);
        }

        approval = phase1.waitingForApproval;

        // Optional Phase 2: Gate check -> privileged CLI decide_approval -> continue PiRunner
        if (approval && input.continueAfterApproval) {
          const cont = input.continueAfterApproval;

          if (cont.verifyUnapprovedBlocked) {
            try {
              await hostClient.dispatchTask({
                idempotencyKey: `unapproved_gate_check_${approval.taskId}_${Date.now()}`,
                taskId: approval.taskId,
                worker: "codex",
                role: "developer",
                workspace: input.workspace,
                prompt: "Should be blocked by Host approval gate",
                mode: "workspace-write",
                requireApproval: true,
              });
              approvalGateBlocked = false;
              errors.push(
                "Host approval gate FAILED to block unapproved workspace-write dispatch",
              );
            } catch (err) {
              if (err instanceof ZimoRpcError) {
                approvalGateBlocked = err.errorCode === "APPROVAL_REQUIRED";
                approvalGateErrorCode = err.errorCode;
              } else {
                approvalGateBlocked = false;
                errors.push(
                  `Unexpected non-RPC error during gate check: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }

          // Privileged CLI HostClient performs `decide_approval` (separate boundary from Runner)
          const cliHostClient = new HostClient(
            buildHostClientOptions({
              zimoHome,
              workspace: input.workspace,
              privilegedCli: true,
              mockWorkers,
              unavailableWorkers: input.unavailableWorkers,
              failingWorkers: input.failingWorkers,
              timeoutWorkers: input.timeoutWorkers,
              slowWorkers: input.slowWorkers,
              requestTimeoutMs,
              env: input.env,
            }),
          );
          try {
            const decided = await cliHostClient.decideApproval({
              approvalId: approval.approvalId,
              decision: cont.decision,
              decidedBy: cont.decidedBy ?? "eval-cli-user",
              ...(cont.comment ? { comment: cont.comment } : {}),
            });
            approvalDecidedStatus = decided.status;
          } finally {
            await cliHostClient.close();
          }

          const contStreamFn =
            cont.continuationStreamFn ??
            (cont.continuationSteps
              ? createScriptedRunnerStreamFn(cont.continuationSteps)
              : undefined);

          if (contStreamFn) {
            const runner2 = new PiRunner({
              hostClient,
              streamFn: contStreamFn,
              defaultWorkspace: input.workspace,
              awaitDispatch: true,
              ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
            });
            const phase2 = await runner2.prompt(cont.continuationPrompt);
            runnerResults.push(phase2);
            allToolCalls.push(...phase2.toolCalls);
            appendRunnerPhaseToTranscript(
              transcriptEvents,
              cont.continuationPrompt,
              phase2,
            );
            if (phase2.errorMessage) {
              errors.push(phase2.errorMessage);
            }
          }
        }

        // Collect runId / taskIds from created tasks & events
        const taskIds: string[] = [];
        let runId: string | null = null;

        for (const tc of allToolCalls) {
          if (tc.toolName === "create_task" && !tc.isError && tc.result && typeof tc.result === "object") {
            const r = tc.result as Record<string, unknown>;
            if (typeof r["runId"] === "string" && !runId) {
              runId = r["runId"];
            }
            if (typeof r["taskId"] === "string" && !taskIds.includes(r["taskId"])) {
              taskIds.push(r["taskId"]);
            }
          }
        }
        for (const evt of receivedEvents) {
          if (evt.runId && !runId) {
            runId = evt.runId;
          }
          if (evt.taskId && !taskIds.includes(evt.taskId)) {
            taskIds.push(evt.taskId);
          }
        }

        const tracePath = runId
          ? path.join(zimoHome, "logs", runId, "trace.jsonl")
          : null;
        const traceSummary =
          tracePath && fs.existsSync(tracePath)
            ? summarizeTraceFile(tracePath, runnerResults.map(({ usage }) => ({ usage })))
            : null;

        const dispatches = extractDispatchesFromToolCalls(
          allToolCalls,
          receivedEvents,
        );
        const workersDispatched: WorkerName[] = [];
        for (const d of dispatches) {
          if (!workersDispatched.includes(d.worker)) {
            workersDispatched.push(d.worker);
          }
        }

        const finalText =
          runnerResults[runnerResults.length - 1]?.finalText ?? "";
        const hostSignificantStderr = [...hostClient.getSignificantStderrLines()];

        const rawOutput = {
          finalText,
          runId,
          taskIds,
          workersDispatched,
          dispatches,
          approval,
          approvalDecidedStatus,
          approvalGateBlocked,
          approvalGateErrorCode,
          tracePath,
          traceSummary,
          hostSignificantStderr,
          errors,
        };

        const output = toJsonValue(rawOutput) as ZimoEvalOutput;

        setArtifact("zimoHome", zimoHome);
        if (tracePath) {
          setArtifact("tracePath", tracePath);
        }
        if (traceSummary) {
          setArtifact("traceSummary", (toJsonValue(traceSummary) ?? null) as JsonValue);
        }

        const totalMs = Math.max(0, Date.now() - startedAtMs);

        return {
          output,
          events: transcriptEvents,
          usage: buildUsageSummary(traceSummary, runnerResults),
          timings: { totalMs },
          ...(errors.length > 0 ? { errors } : {}),
        };
      } finally {
        unsubscribeEvents();
        await hostClient.close();
        if (ownedTempZimoHome && !input.keepTempZimoHome) {
          safeRemoveTempDir(zimoHome);
        }
      }
    },
  });
}

export const zimoOfflineHarness = createZimoHarness({
  name: "zimo-offline-harness",
  defaultMockWorkers: true,
  defaultRequestTimeoutMs: 30_000,
});

export const zimoLiveHarness = createZimoHarness({
  name: "zimo-live-harness",
  defaultMockWorkers: false,
  defaultRequestTimeoutMs: 240_000,
});

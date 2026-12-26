import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CLI_ONLY_RPC_METHODS,
  CancelTaskParamsSchema,
  CreateTaskParamsSchema,
  DecideApprovalParamsSchema,
  DispatchTaskParamsSchema,
  EvalReportSchema,
  EventNotificationSchema,
  HostInfoParamsSchema,
  HostInfoResultSchema,
  ListWorkersParamsSchema,
  MemoryUpsertNoteParamsSchema,
  MemoryQuerySqlParamsSchema,
  MemoryReadParamsSchema,
  MessageWorkerParamsSchema,
  QueryTaskParamsSchema,
  RPC_ERROR_NUMERIC_CODES,
  RPC_METHOD_SCHEMAS,
  RUNNER_TOOL_METHODS,
  ReadResultParamsSchema,
  RequestApprovalParamsSchema,
  RpcErrorCodeSchema,
  RpcErrorObjectSchema,
  RpcMethodNameSchema,
  SCHEMA_VERSION,
  TokenOptimizerConfigSchema,
  TraceEventSchema,
  TraceEventTypeSchema,
  UsageSchema,
  UsageSummaryParamsSchema,
  UsageSummaryResultSchema,
  WorkerProbeResultSchema,
  ZimoConfigSchema,
  ZimoRpcError,
  createRpcErrorObject,
  createUnavailableUsage,
  parseNdjsonLine,
  parseNdjsonLineAs,
  serializeNdjson,
  splitNdjsonBuffer,
  type WorkerAdapter,
  type WorkerExecutionResult,
} from "../index.js";

describe("@zimo/protocol schemas and framing", () => {
  it("exports schema version 1 and all 24 RPC methods with proper privilege separation", () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(RpcMethodNameSchema.options).toHaveLength(24);
    expect(Object.keys(RPC_METHOD_SCHEMAS)).toHaveLength(24);

    // decide_approval, merge_authorize, merge_manage, complete_task, recovery_status, worktree_manage, and usage_summary must NEVER be in RUNNER_TOOL_METHODS
    expect(RUNNER_TOOL_METHODS).toHaveLength(8);
    expect(RUNNER_TOOL_METHODS).not.toContain("decide_approval");
    expect(RUNNER_TOOL_METHODS).not.toContain("merge_authorize");
    expect(RUNNER_TOOL_METHODS).not.toContain("merge_manage");
    expect(RUNNER_TOOL_METHODS).not.toContain("complete_task");
    expect(RUNNER_TOOL_METHODS).not.toContain("recovery_status");
    expect(RUNNER_TOOL_METHODS).not.toContain("worktree_manage");
    expect(RUNNER_TOOL_METHODS).not.toContain("usage_summary");
    expect(RUNNER_TOOL_METHODS.some((m) => m.startsWith("memory_"))).toBe(false);
    expect(CLI_ONLY_RPC_METHODS).toEqual(["decide_approval", "merge_authorize"]);
  });

  it("requires note provenance and bounds memory queries and reads", () => {
    const schemaVersion = SCHEMA_VERSION;
    const note = { schemaVersion, slug: "test", scopeType: "global",
      title: "T", body: "B", category: "rule" };
    expect(MemoryUpsertNoteParamsSchema.safeParse(note).success).toBe(false);
    expect(MemoryUpsertNoteParamsSchema.parse({ ...note, sourceEntryIds: ["e"] }).status).toBe("active");
    const sql = { schemaVersion, sql: "SELECT ?" };
    expect(MemoryQuerySqlParamsSchema.parse(sql).maxRows).toBe(100);
    for (const params of [[Infinity], [true], Array(33).fill(null)]) {
      expect(MemoryQuerySqlParamsSchema.safeParse({ ...sql, params }).success).toBe(false);
    }
    expect(MemoryReadParamsSchema.parse({ schemaVersion })).toMatchObject({ limit: 20, maxChars: 32768 });
    for (const invalid of [{ fromSeq: 0 }, { limit: 101 }, { maxChars: 131073 }]) {
      expect(MemoryReadParamsSchema.safeParse({ schemaVersion, ...invalid }).success).toBe(false);
    }
  });

  it("validates all 11 deterministic RPC error codes and error objects", () => {
    const expectedCodes = [
      "INVALID_PARAMS",
      "WORKSPACE_NOT_ALLOWED",
      "APPROVAL_REQUIRED",
      "APPROVAL_MISMATCH",
      "DUPLICATE_DISPATCH",
      "TASK_ALREADY_RUNNING",
      "WORKER_UNAVAILABLE",
      "INVALID_STATE_TRANSITION",
      "EXECUTION_TIMEOUT",
      "UNSUPPORTED_CAPABILITY",
      "WORKSPACE_WRITE_CONFLICT",
      "INTERNAL_ERROR",
    ] as const;

    expect(RpcErrorCodeSchema.options).toEqual(expectedCodes);
    for (const code of expectedCodes) {
      expect(typeof RPC_ERROR_NUMERIC_CODES[code]).toBe("number");
      const obj = createRpcErrorObject(code, `Failure: ${code}`, {
        source: "test",
      });
      expect(obj.code).toBe(RPC_ERROR_NUMERIC_CODES[code]);
      expect(obj.data.errorCode).toBe(code);
    }

    const err = new ZimoRpcError(
      "APPROVAL_REQUIRED",
      "Workspace write requires approval",
      { taskId: "task_1" },
    );
    expect(err.errorCode).toBe("APPROVAL_REQUIRED");
    expect(err.toRpcErrorObject().data.errorCode).toBe("APPROVAL_REQUIRED");
  });

  it("validates UsageSchema and rejects fabricated negative numbers", () => {
    const unavailable = createUnavailableUsage(
      "cli_subscription_usage_not_exposed",
    );
    expect(UsageSchema.parse(unavailable)).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
      costUsd: null,
      source: "unavailable",
      reason: "cli_subscription_usage_not_exposed",
    });

    const piUsage = UsageSchema.parse({
      inputTokens: 1200,
      outputTokens: 350,
      cacheTokens: 400,
      costUsd: 0.0125,
      source: "pi_ai",
      reason: null,
    });
    expect(piUsage.inputTokens).toBe(1200);

    expect(() =>
      UsageSchema.parse({
        ...piUsage,
        inputTokens: -1,
      }),
    ).toThrow();

    const enriched = UsageSchema.parse({
      inputTokens: 120825,
      outputTokens: 25760,
      cacheTokens: 610682,
      costUsd: 0.42,
      source: "token_optimizer",
      reason: null,
      cacheReadTokens: 610682,
      cacheCreationTokens: 0,
      reasoningTokens: 10659,
      costSource: "antigravity_list_price_estimate",
      costEstimated: true,
      model: "gemini-4-neon",
      contextFillPct: 18.5,
      contextWindowTokens: 512000,
      qualityScore: 92,
      qualityGrade: "S",
      enrichedBy: "token_optimizer",
    });
    expect(enriched.qualityGrade).toBe("S");
    expect(enriched.costEstimated).toBe(true);

    expect(() =>
      UsageSchema.parse({
        ...enriched,
        qualityGrade: "Z",
      }),
    ).toThrow();

    const toCfg = TokenOptimizerConfigSchema.parse({});
    expect(toCfg.enabled).toBe(true);
    expect(toCfg.enrichOnFinish).toBe(true);
    expect(toCfg.timeoutMs).toBe(12_000);

    const summaryParams = UsageSummaryParamsSchema.parse({
      schemaVersion: 1,
      worker: "grok",
      sinceDays: 30,
      backfill: true,
    });
    expect(summaryParams.worker).toBe("grok");

    const summaryResult = UsageSummaryResultSchema.parse({
      generatedAt: "2026-12-25T00:00:00.000Z",
      engine: {
        available: true,
        enabled: true,
        repoDir: "C:/Users/Administrator/.zimo/tools/token-optimizer",
        pythonPath: "python",
        reason: null,
      },
      totals: {
        executions: 1,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
        withTokens: 1,
        withCache: 1,
        withCost: 1,
        withMeasuredCost: 1,
        withEstimatedCost: 0,
        withQuality: 0,
        inputTokens: 25519,
        outputTokens: 10621,
        cacheReadTokens: 1152,
        cacheCreationTokens: 0,
        reasoningTokens: 5359,
        cacheHitRate: 1152 / 25519,
        costUsd: 0.03843224,
        measuredCostUsd: 0.03843224,
        estimatedCostUsd: null,
        avgQualityScore: null,
        activeMs: 121685,
      },
      byWorker: [
        {
          executions: 1,
          succeeded: 1,
          failed: 0,
          cancelled: 0,
          withTokens: 1,
          withCache: 1,
          withCost: 1,
          withMeasuredCost: 1,
          withEstimatedCost: 0,
          withQuality: 0,
          inputTokens: 25519,
          outputTokens: 10621,
          cacheReadTokens: 1152,
          cacheCreationTokens: 0,
          reasoningTokens: 5359,
          cacheHitRate: 1152 / 25519,
          costUsd: 0.03843224,
          measuredCostUsd: 0.03843224,
          estimatedCostUsd: null,
          avgQualityScore: null,
          activeMs: 121685,
          worker: "grok",
          runtime: "grok",
          dashboardPort: 24848,
          models: ["grok/grok-4.7@500k"],
          latestGrade: null,
        },
      ],
      recentExecutions: [
        {
          dispatchId: "disp_1",
          taskId: "task_1",
          runId: "run_1",
          worker: "grok",
          transport: "acp",
          role: "researcher",
          status: "SUCCEEDED",
          nativeSessionId: "sid_1",
          model: "grok/grok-4.7@500k",
          durationMs: 121685,
          startedAt: "2026-12-24T23:20:02.000Z",
          endedAt: "2026-12-24T23:22:04.000Z",
          usage: enriched,
        },
      ],
      backfilledCount: 1,
    });
    expect(summaryResult.byWorker[0]?.dashboardPort).toBe(24848);
  });

  it("validates TraceEventSchema and event notifications", () => {
    expect(TraceEventTypeSchema.options).toHaveLength(12);

    const event = TraceEventSchema.parse({
      schemaVersion: 1,
      eventId: "evt_01",
      runId: "run_01",
      taskId: "task_01",
      dispatchId: "disp_01",
      sessionId: "sess_01",
      eventType: "worker.finished",
      source: "host",
      timestamp: "2026-12-24T15:00:00.000Z",
      status: "SUCCEEDED",
      durationMs: 12450,
      artifactRef: "art_01",
      profileVersion: null,
      model: null,
      agentVersion: "codex-cli 0.180.0",
      usage: createUnavailableUsage("cli_subscription_usage_not_exposed"),
    });

    expect(TraceEventSchema.parse({
      ...event, eventType: "permission.decided", status: "DENIED",
      payload: { allowed: false, reason: "git_push_forbidden" },
    }).eventType).toBe("permission.decided");

    const notification = EventNotificationSchema.parse({
      jsonrpc: "2.0",
      method: "event",
      params: event,
    });

    const line = serializeNdjson(notification);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");

    const parsed = parseNdjsonLineAs(line, EventNotificationSchema);
    expect(parsed.params.eventId).toBe("evt_01");
  });

  it("handles NDJSON framing, chunk splitting, and malformed input rejection", () => {
    const req = {
      jsonrpc: "2.0" as const,
      id: "req_1",
      method: "host.info",
      params: { schemaVersion: 1 as const },
    };
    const res = {
      jsonrpc: "2.0" as const,
      id: "req_1",
      result: HostInfoResultSchema.parse({
        protocolVersion: 1,
        hostImpl: "ts",
        zimoHome: "C:/Users/Administrator/.zimo",
        allowedWorkspaces: ["e:/work_space/zimo/fixtures/sample-ts-repo"],
      }),
    };

    const framed = serializeNdjson(req) + serializeNdjson(res) + '{"partial":';
    const { lines, remainder } = splitNdjsonBuffer(framed);
    expect(lines).toHaveLength(2);
    expect(remainder).toBe('{"partial":');

    const parsedReq = parseNdjsonLine(lines[0]!);
    expect("method" in parsedReq && parsedReq.method).toBe("host.info");

    const parsedRes = parseNdjsonLine(lines[1]!);
    expect("result" in parsedRes).toBe(true);

    expect(() => parseNdjsonLine("")).toThrow(SyntaxError);
    expect(() => parseNdjsonLine("{not-json")).toThrow(SyntaxError);
    expect(() =>
      parseNdjsonLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "host.info",
          params: { schemaVersion: 99 },
        }),
      ),
    ).toThrow();
  });

  it("validates all 10 RPC method parameter schemas and cross-field refinements", () => {
    expect(HostInfoParamsSchema.parse({ schemaVersion: 1 })).toEqual({
      schemaVersion: 1,
    });
    expect(
      ListWorkersParamsSchema.parse({ schemaVersion: 1, refresh: true }),
    ).toEqual({ schemaVersion: 1, refresh: true });

    const created = CreateTaskParamsSchema.parse({
      schemaVersion: 1,
      goal: "Add clamp helper and unit tests",
      workspace: "e:/work_space/zimo/fixtures/sample-ts-repo",
    });
    expect(created.constraints).toEqual([]);
    expect(created.acceptance).toEqual([]);

    const approvalReq = RequestApprovalParamsSchema.parse({
      schemaVersion: 1,
      taskId: "task_1",
      planContent: "# Plan v1\nImplement feature.",
    });
    expect(approvalReq.action).toBe("approve_plan");

    const decided = DecideApprovalParamsSchema.parse({
      schemaVersion: 1,
      approvalId: "appr_1",
      decision: "APPROVED",
    });
    expect(decided.decidedBy).toBe("cli-user");

    const dispatch = DispatchTaskParamsSchema.parse({
      schemaVersion: 1,
      idempotencyKey: "idem_1",
      taskId: "task_1",
      worker: "codex",
      role: "developer",
      workspace: "e:/work_space/zimo/fixtures/sample-ts-repo",
      prompt: "Implement feature",
      mode: "workspace-write",
      approvalId: "appr_1",
      planVersion: 1,
    });
    expect(dispatch.timeoutMs).toBe(600_000);

    // Reject dispatch_task with neither prompt nor handoff
    expect(() =>
      DispatchTaskParamsSchema.parse({
        schemaVersion: 1,
        idempotencyKey: "idem_2",
        taskId: "task_1",
        worker: "codex",
        role: "developer",
        workspace: "e:/work_space/zimo/fixtures/sample-ts-repo",
        mode: "read-only",
      }),
    ).toThrow();

    expect(
      QueryTaskParamsSchema.parse({ schemaVersion: 1, taskId: "task_1" })
        .taskId,
    ).toBe("task_1");

    expect(
      MessageWorkerParamsSchema.parse({
        schemaVersion: 1,
        idempotencyKey: "idem_msg_1",
        taskId: "task_1",
        sessionId: "sess_1",
        prompt: "Also cover negative inputs",
      }).timeoutMs,
    ).toBe(600_000);

    expect(
      CancelTaskParamsSchema.parse({
        schemaVersion: 1,
        taskId: "task_1",
      }).gracePeriodMs,
    ).toBe(5_000);

    expect(
      ReadResultParamsSchema.parse({
        schemaVersion: 1,
        dispatchId: "disp_1",
      }).dispatchId,
    ).toBe("disp_1");

    // Reject read_result with neither taskId nor dispatchId
    expect(() =>
      ReadResultParamsSchema.parse({ schemaVersion: 1 }),
    ).toThrow();
  });

  it("validates ZimoConfigSchema and rejects plaintext apiKey in runner config", () => {
    const valid = ZimoConfigSchema.parse({
      allowedWorkspaces: ["e:/work_space/zimo/fixtures/sample-ts-repo"],
      runner: {
        provider: "openai-compatible",
        model: "gpt-5.2",
        baseUrl: "https://api.example.com/v1",
        apiKeyEnv: "ZIMO_LLM_API_KEY",
      },
      workers: {
        agy: { enabled: true, preferAcp: true },
        codex: { enabled: true, timeoutMs: 300_000, preferAcp: true },
      },
    });
    expect(valid.schemaVersion).toBe(1);
    expect(valid.workers?.agy?.preferAcp).toBe(true);

    // Strict runner schema must reject raw apiKey secret fields
    expect(() =>
      ZimoConfigSchema.parse({
        allowedWorkspaces: [],
        runner: {
          provider: "openai",
          model: "gpt-5.2",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
          apiKey: "sk-secret-must-not-be-stored",
        },
      }),
    ).toThrow();
  });

  it("validates WorkerProbeResult, WorkerAdapter shape, and EvalReportSchema", () => {
    const probe = WorkerProbeResultSchema.parse({
      name: "agy",
      available: true,
      version: "1.6.4",
      authStatus: "authenticated",
      roles: ["planner", "reviewer"],
      supportsResume: true,
      binaryPath: "C:/Users/Administrator/AppData/Local/agy/bin/agy.exe",
      transport: "acp",
      acpCapabilities: {
        protocolVersion: 1,
        loadSession: true,
        resumeSession: true,
      },
    });
    expect(probe.transport).toBe("acp");

    const executionResult: WorkerExecutionResult = {
      dispatchId: "disp_1",
      worker: "agy",
      transport: "acp",
      status: "SUCCEEDED",
      nativeSessionId: "conv_123",
      stdout: "",
      stderr: "",
      outputText: "Plan ready",
      usage: createUnavailableUsage("acp_usage_not_exposed"),
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      durationMs: 1200,
    };

    const mockAdapter: WorkerAdapter = {
      name: "agy",
      defaultRoles: ["planner"],
      transport: "mock",
      async probe() {
        return probe;
      },
      async dispatch(req) {
        return {
          dispatchId: req.dispatchId,
          pid: null,
          done: Promise.resolve(executionResult),
        };
      },
      async cancel() {},
    };
    expect(mockAdapter.name).toBe("agy");

    const report = EvalReportSchema.parse({
      schemaVersion: 1,
      reportId: "eval_01",
      generatedAt: "2026-12-24T20:00:00.000Z",
      mode: "offline",
      summary: {
        total: 1,
        passed: 1,
        failed: 0,
        passRate: 1,
        totalDurationMs: 250,
        totalWaitMs: 0,
        totalActiveMs: 250,
      },
      cases: [
        {
          caseId: "routing-planner",
          suite: "runner-routing",
          layer: 3,
          mode: "offline",
          passed: true,
          score: 1,
          durationMs: 250,
          workersUsed: ["agy"],
          assertions: [{ name: "routes_planner_to_agy", passed: true }],
        },
      ],
    });
    expect(report.cases).toHaveLength(1);
  });

  it("validates language-neutral protocol Golden JSON vectors", () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const goldenPath = path.resolve(testDir, "../../fixtures/protocol-golden-v1.json");
    const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as {
      schemaVersion: number;
      rpcMethods: {
        valid: Array<{ method: keyof typeof RPC_METHOD_SCHEMAS; params: unknown; result: unknown }>;
        invalidParams: Array<{ method: keyof typeof RPC_METHOD_SCHEMAS; reason: string; params: unknown }>;
      };
      errorCodes: unknown[];
      traceEvents: unknown[];
      evalReport: unknown;
    };

    expect(golden.schemaVersion).toBe(SCHEMA_VERSION);
    for (const v of golden.rpcMethods.valid) {
      RPC_METHOD_SCHEMAS[v.method].params.parse(v.params);
      RPC_METHOD_SCHEMAS[v.method].result.parse(v.result);
    }
    for (const bad of golden.rpcMethods.invalidParams) {
      expect(RPC_METHOD_SCHEMAS[bad.method].params.safeParse(bad.params).success).toBe(false);
    }

    const seenErrCodes = new Set<string>();
    for (const errObj of golden.errorCodes) {
      const parsed = RpcErrorObjectSchema.parse(errObj);
      expect(parsed.code).toBe(RPC_ERROR_NUMERIC_CODES[parsed.data.errorCode]);
      seenErrCodes.add(parsed.data.errorCode);
    }
    expect(seenErrCodes).toEqual(new Set(RpcErrorCodeSchema.options));

    const seenTraceTypes = new Set<string>();
    for (const evt of golden.traceEvents) {
      const parsed = TraceEventSchema.parse(evt);
      seenTraceTypes.add(parsed.eventType);
    }
    expect(seenTraceTypes).toEqual(new Set(TraceEventTypeSchema.options));

    const evalReport = EvalReportSchema.parse(golden.evalReport);
    expect(evalReport.summary.interventions?.humanActiveMs).toBeNull();
  });
});

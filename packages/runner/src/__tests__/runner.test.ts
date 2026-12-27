import { dispatchWaitMs, DEFAULT_WAIT_GRACE_BUFFER_MS } from "../rpc/host-client.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DISPATCH_TIMEOUT_MS,
  CLI_ONLY_RPC_METHODS,
  RUNNER_TOOL_METHODS,
  SCHEMA_VERSION,
  ZimoRpcError,
  type TraceEvent,
} from "@zimo/protocol";
import {
  HostClient,
  PiRunner,
  assertRunnerToolBoundary,
  buildRunnerTools,
  buildRunnerSystemPrompt,
  buildSuperagentSystemPrompt,
  checkProxyEnvironment,
  createScriptedRunnerStreamFn,
  getLastToolResultJson,
  initZimoConfig,
  loadZimoConfig,
  redactConfigForDisplay,
  rankWorkersFromUsage,
  resolveEffectiveZimoEnv,
  resolvePiProvider,
  resolveRunnerApiKey,
  runZimoCli,
  type HostClientOptions,
} from "../index.js";

const unusedMemoryMethods = {
  memorySearch: async () => { throw new Error("Unexpected memorySearch"); },
  memoryRead: async () => { throw new Error("Unexpected memoryRead"); },
  memoryGetBrief: async () => { throw new Error("Unexpected memoryGetBrief"); },
  memoryUpsertNote: async () => { throw new Error("Unexpected memoryUpsertNote"); },
  memoryProfile: async () => { throw new Error("Unexpected memoryProfile"); },
  memoryQuerySql: async () => { throw new Error("Unexpected memoryQuerySql"); },
  memoryBackfill: async () => { throw new Error("Unexpected memoryBackfill"); },
  memoryStats: async () => { throw new Error("Unexpected memoryStats"); },
  completeTask: async () => { throw new Error("Unexpected completeTask"); },
  recoveryStatus: async () => ({
    liveExternalCount: 0,
    unknownExecutions: [],
    pendingApprovals: [],
    approvedUnconsumed: [],
    explicitlyCancelledTasks: [],
    blockedTasks: [],
  }),
  worktreeManage: async () => ({ worktrees: [] }),
};

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Writes a tiny standalone Node ESM fake stdio Host script to disk so tests
 * exercise real child-process stdio NDJSON framing, ExperimentalWarning stderr
 * tolerance, `--privileged-cli` gating, and async `event` notifications.
 */
function createFakeHostScript(dir: string): string {
  const scriptPath = path.join(dir, "fake-host.mjs");
  const script = `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const privilegedCli = args.includes("--privileged-cli");
let zimoHome = process.env.ZIMO_HOME || process.cwd();
const allowedWorkspaces = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--zimo-home" && args[i + 1]) {
    zimoHome = args[++i];
  } else if (args[i] === "--allowed-workspace" && args[i + 1]) {
    allowedWorkspaces.push(args[++i]);
  }
}

// Emit harmless Node 24 sqlite ExperimentalWarning on stderr (must not pollute stdout or fail HostClient)
process.stderr.write("(node:12345) ExperimentalWarning: SQLite is an experimental feature and might change at any time\\n");
process.stderr.write("(Use \`node --trace-warnings ...\` to show where the warning was created)\\n");

const stateFile = path.join(zimoHome, "fake-host-state.json");
function loadState() {
  if (fs.existsSync(stateFile)) {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  }
  return { seq: 1, tasks: {}, approvals: {}, executions: {}, artifacts: {} };
}
function saveState(state) {
  fs.mkdirSync(zimoHome, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendError(id, errorCode, numericCode, message) {
  send({
    jsonrpc: "2.0",
    id,
    error: {
      code: numericCode,
      message,
      data: { errorCode },
    },
  });
}

function emitEvent(evt) {
  send({
    jsonrpc: "2.0",
    method: "event",
    params: {
      schemaVersion: 1,
      eventId: "evt_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
      timestamp: new Date().toISOString(),
      source: "host",
      ...evt,
    },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params = {} } = req;
  const now = new Date().toISOString();
  const state = loadState();

  if (method === "host.info") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        hostImpl: "ts",
        zimoHome,
        allowedWorkspaces,
      },
    });
    return;
  }

  if (method === "list_workers") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        workers: [
          {
            name: "agy",
            available: true,
            version: "1.0.0-fake",
            authStatus: "authenticated",
            roles: ["planner", "reviewer"],
            supportsResume: true,
            binaryPath: "/fake/agy",
            transport: "native-cli",
          },
          {
            name: "codex",
            available: true,
            version: "0.180.0-fake",
            authStatus: "authenticated",
            roles: ["developer"],
            supportsResume: true,
            binaryPath: "/fake/codex",
            transport: "acp",
          },
          {
            name: "claude",
            available: true,
            version: "2.1.0-fake",
            authStatus: "authenticated",
            roles: ["developer", "reviewer"],
            supportsResume: true,
            binaryPath: "/fake/claude",
            transport: "acp",
          },
          {
            name: "grok",
            available: false,
            version: null,
            authStatus: "unauthenticated",
            roles: ["researcher"],
            supportsResume: false,
            binaryPath: null,
            transport: "native-cli",
            reason: "not_logged_in",
          },
        ],
      },
    });
    return;
  }

  if (method === "create_task") {
    if (params.workspace && params.workspace.includes("forbidden")) {
      sendError(id, "WORKSPACE_NOT_ALLOWED", -32001, "Workspace outside allowedWorkspaces");
      return;
    }
    const runId = params.runId || "run_" + state.seq++;
    const taskId = "task_" + state.seq++;
    const record = {
      taskId,
      runId,
      parentTaskId: params.parentTaskId ?? null,
      goal: params.goal,
      constraints: params.constraints ?? [],
      acceptance: params.acceptance ?? [],
      workspace: params.workspace,
      planVersion: 0,
      status: "READY",
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    state.tasks[taskId] = record;
    saveState(state);
    emitEvent({ runId, taskId, eventType: "task.created", status: "READY" });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        runId,
        taskId,
        status: "READY",
        workspace: params.workspace,
        version: 1,
        createdAt: now,
      },
    });
    return;
  }

  if (method === "request_approval") {
    const task = state.tasks[params.taskId];
    if (!task) {
      sendError(id, "INVALID_PARAMS", -32602, "Unknown taskId");
      return;
    }
    task.planVersion += 1;
    task.status = "WAITING_USER";
    task.version += 1;
    task.updatedAt = now;

    const approvalId = "appr_" + state.seq++;
    const artifactId = "art_" + state.seq++;
    const planDir = path.join(zimoHome, "artifacts", task.runId, task.taskId);
    fs.mkdirSync(planDir, { recursive: true });
    const planPath = path.join(planDir, "plan-v" + task.planVersion + ".md");
    fs.writeFileSync(planPath, params.planContent, "utf8");

    state.artifacts[artifactId] = {
      artifactId,
      runId: task.runId,
      taskId: task.taskId,
      kind: "plan",
      version: task.planVersion,
      locator: planPath,
      sha256: "fakehash_" + task.planVersion,
      producer: "runner",
      sizeBytes: Buffer.byteLength(params.planContent, "utf8"),
      createdAt: now,
    };

    state.approvals[approvalId] = {
      approvalId,
      taskId: task.taskId,
      planVersion: task.planVersion,
      artifactId,
      action: params.action || "approve_plan",
      status: "PENDING",
      decidedBy: null,
      comment: null,
      expiresAt: null,
      createdAt: now,
      decidedAt: null,
    };
    saveState(state);

    emitEvent({
      runId: task.runId,
      taskId: task.taskId,
      eventType: "approval.requested",
      status: "WAITING_USER",
      artifactRef: artifactId,
      payload: { approvalId, planVersion: task.planVersion },
    });

    send({
      jsonrpc: "2.0",
      id,
      result: {
        approvalId,
        taskId: task.taskId,
        planVersion: task.planVersion,
        artifactId,
        planPath,
        sha256: "fakehash_" + task.planVersion,
        status: "PENDING",
        taskStatus: "WAITING_USER",
        expiresAt: null,
      },
    });
    return;
  }

  if (method === "decide_approval") {
    if (!privilegedCli) {
      sendError(id, "APPROVAL_MISMATCH", -32003, "decide_approval is restricted to privileged CLI sessions");
      return;
    }
    const approval = state.approvals[params.approvalId];
    if (!approval) {
      sendError(id, "APPROVAL_MISMATCH", -32003, "Unknown approvalId");
      return;
    }
    const task = state.tasks[approval.taskId];
    approval.status = params.decision;
    approval.decidedBy = params.decidedBy || "cli-user";
    approval.comment = params.comment ?? null;
    approval.decidedAt = now;
    task.status = params.decision === "APPROVED" ? "READY" : (params.nextTaskStatus || "BLOCKED");
    task.version += 1;
    task.updatedAt = now;
    saveState(state);

    emitEvent({
      runId: task.runId,
      taskId: task.taskId,
      eventType: "approval.decided",
      status: approval.status,
      payload: { approvalId: approval.approvalId },
    });

    send({
      jsonrpc: "2.0",
      id,
      result: {
        approvalId: approval.approvalId,
        taskId: approval.taskId,
        planVersion: approval.planVersion,
        status: approval.status,
        taskStatus: task.status,
        decidedBy: approval.decidedBy,
        decidedAt: approval.decidedAt,
        comment: approval.comment,
      },
    });
    return;
  }

  if (method === "dispatch_task") {
    const task = state.tasks[params.taskId];
    if (!task) {
      sendError(id, "INVALID_PARAMS", -32602, "Unknown taskId");
      return;
    }
    if (params.mode === "workspace-write" && (task.planVersion > 0 || params.requireApproval)) {
      const approval = params.approvalId ? state.approvals[params.approvalId] : null;
      if (!approval) {
        sendError(id, "APPROVAL_REQUIRED", -32002, "Workspace-write requires approved approvalId");
        return;
      }
      if (approval.status !== "APPROVED" || approval.planVersion !== task.planVersion) {
        sendError(id, "APPROVAL_MISMATCH", -32003, "Approval not approved or planVersion mismatch");
        return;
      }
    }

    const dispatchId = "disp_" + state.seq++;
    const sessionId = "sess_" + state.seq++;
    const exec = {
      dispatchId,
      taskId: task.taskId,
      sessionId,
      attempt: 1,
      worker: params.worker,
      role: params.role,
      mode: params.mode,
      planVersion: params.planVersion ?? null,
      approvalId: params.approvalId ?? null,
      idempotencyKey: params.idempotencyKey,
      pid: 4242,
      status: "RUNNING",
      exitCode: null,
      outcome: null,
      outputArtifactId: null,
      outputText: null,
      usage: {
        inputTokens: null,
        outputTokens: null,
        cacheTokens: null,
        costUsd: null,
        source: "unavailable",
        reason: "fake_worker_no_usage",
      },
      errorMessage: null,
      startedAt: now,
      endedAt: null,
    };
    state.executions[dispatchId] = exec;
    task.status = "RUNNING";
    saveState(state);

    send({
      jsonrpc: "2.0",
      id,
      result: {
        dispatchId,
        taskId: task.taskId,
        sessionId,
        attempt: 1,
        worker: params.worker,
        status: "RUNNING",
        idempotentHit: false,
        startedAt: now,
      },
    });

    emitEvent({
      runId: task.runId,
      taskId: task.taskId,
      dispatchId,
      sessionId,
      eventType: "worker.started",
      status: "RUNNING",
    });

    setTimeout(() => {
      const nextState = loadState();
      const finishedAt = new Date().toISOString();
      const target = nextState.executions[dispatchId];
      if (!target) return;
      target.status = "SUCCEEDED";
      target.exitCode = 0;
      target.outcome = "completed_by_" + params.worker;
      target.outputText = params.role === "planner"
        ? "# Plan\\n1. Add feature\\n2. Add unit tests"
        : "Implemented changes via " + params.worker + " (tests passing)";
      target.endedAt = finishedAt;
      if (nextState.tasks[task.taskId]) {
        nextState.tasks[task.taskId].status = "REVIEW";
      }
      saveState(nextState);
      emitEvent({
        runId: task.runId,
        taskId: task.taskId,
        dispatchId,
        sessionId,
        eventType: "worker.finished",
        status: "SUCCEEDED",
        durationMs: 42,
        usage: target.usage,
      });
    }, 35);
    return;
  }

  if (method === "read_result") {
    let exec = params.dispatchId ? state.executions[params.dispatchId] : null;
    if (!exec && params.taskId) {
      const matches = Object.values(state.executions).filter((e) => e.taskId === params.taskId);
      exec = matches[matches.length - 1] ?? null;
    }
    if (!exec) {
      sendError(id, "INVALID_PARAMS", -32602, "Execution not found");
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        dispatchId: exec.dispatchId,
        taskId: exec.taskId,
        sessionId: exec.sessionId,
        worker: exec.worker,
        role: exec.role,
        status: exec.status,
        outcome: exec.outcome,
        summary: exec.outputText,
        outputText: exec.outputText,
        nativeSessionId: "native_" + exec.sessionId,
        exitCode: exec.exitCode,
        stdoutRef: null,
        stderrRef: null,
        outputRef: null,
        diffRef: null,
        testResultRef: null,
        usage: exec.usage,
        errorMessage: exec.errorMessage,
        startedAt: exec.startedAt,
        endedAt: exec.endedAt,
      },
    });
    return;
  }

  if (method === "query_task") {
    const task = params.taskId ? state.tasks[params.taskId] ?? null : null;
    const tasks = Object.values(state.tasks);
    const executions = params.taskId
      ? Object.values(state.executions).filter((e) => e.taskId === params.taskId)
      : Object.values(state.executions);
    const approvals = params.taskId
      ? Object.values(state.approvals).filter((a) => a.taskId === params.taskId)
      : Object.values(state.approvals);
    const artifacts = params.taskId
      ? Object.values(state.artifacts).filter((a) => a.taskId === params.taskId)
      : Object.values(state.artifacts);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        task,
        tasks,
        executions: executions.map(({ outputText: _o, ...rest }) => rest),
        approvals,
        latestApproval: approvals[approvals.length - 1] ?? null,
        artifacts,
      },
    });
    return;
  }

  if (method === "cancel_task") {
    const task = state.tasks[params.taskId];
    if (task) {
      task.status = "CANCELLED";
      saveState(state);
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        taskId: params.taskId,
        dispatchId: params.dispatchId ?? null,
        status: "CANCELLED",
        taskStatus: "CANCELLED",
        cancelled: true,
        forcedKill: false,
      },
    });
    return;
  }

  sendError(id, "INVALID_PARAMS", -32602, "Unsupported method: " + method);
});
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

function makeFakeHostClientOptions(
  scriptPath: string,
  zimoHome: string,
  allowedWorkspaces: string[],
  privilegedCli = false,
): HostClientOptions {
  const hostArgs = [
    scriptPath,
    "--zimo-home",
    zimoHome,
    ...allowedWorkspaces.flatMap((w) => ["--allowed-workspace", w]),
    ...(privilegedCli ? ["--privileged-cli"] : []),
  ];
  return {
    zimoHome,
    allowedWorkspaces,
    privilegedCli,
    hostCommand: process.execPath,
    hostArgs,
  };
}

describe("Runner tool security boundary", () => {
  it.each(["exit", "timeout", "invalid"])("stops dispatch after an uncertain Host result (%s)", async failure => {
    const workspace = createTempDir("zimo-unknown-");
    const log = path.join(workspace, "requests");
    const client = new HostClient({ hostCommand: process.execPath, hostArgs: ["-e", `
      require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const {id, method} = JSON.parse(line);
        require("node:fs").appendFileSync(${JSON.stringify(log)}, method);
        if ("${failure}" === "exit") process.exit(1);
        if ("${failure}" === "invalid") console.log(JSON.stringify({id, jsonrpc:"2.0", result:{}}));
      });`], requestTimeoutMs: 1000 });
    const dispatch = () => client.dispatchTask({ taskId: "task1", workspace, worker: "agy",
      role: "planner", prompt: "Plan", mode: "read-only", idempotencyKey: "once" });
    try {
      await expect(dispatch()).rejects.toThrow(/exited unexpectedly|timed out|schema-invalid/);
      await expect(dispatch()).rejects.toThrow(/exited unexpectedly|outcome unknown/);
      expect(fs.readFileSync(log, "utf8")).toBe("dispatch_task");
    } finally {
      await client.close();
    }
  });

  it("rejects relative Rust Host overrides before spawning", () => {
    const client = new HostClient({ env: { ZIMO_RUST_HOST: "./zimo-host" } });
    expect(() => client.start()).toThrow("ZIMO_RUST_HOST requires an absolute executable path");
  });

  it("supports explicit ZIMO_RUST_HOST=ts override and falls back safely when bundled Rust is missing", async () => {
    const zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-host-fallback-"));
    const tsClient = new HostClient({ zimoHome, mockWorkers: true, env: { ZIMO_RUST_HOST: "ts" } });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect((await tsClient.hostInfo()).hostImpl).toBe("ts");
      expect(stderrSpy.mock.calls.some(([msg]: unknown[]) => String(msg).includes("failed verification"))).toBe(false);
      await tsClient.close();

      const bundledClient = new HostClient({ zimoHome, mockWorkers: true, env: { ZIMO_RUST_HOST: "bundled" } });
      try {
        expect((await bundledClient.hostInfo()).hostImpl).toBe("ts");
        expect(stderrSpy.mock.calls.some(([msg]: unknown[]) => String(msg).includes("failed verification"))).toBe(true);
      } finally {
        await bundledClient.close();
      }
    } finally {
      stderrSpy.mockRestore();
      await tsClient.close();
      fs.rmSync(zimoHome, { recursive: true, force: true });
    }
  });

  it("keeps one delivery policy across modes and scopes background instructions to Superagent", () => {
    const runner = buildRunnerSystemPrompt();
    const interactive = buildSuperagentSystemPrompt({ defaultWorkspace: "/project" });
    expect(buildRunnerSystemPrompt({ systemPrompt: interactive })).toBe(interactive);
    for (const prompt of [runner, interactive]) {
      expect(prompt.match(/## Own the outcome/g)).toHaveLength(1);
      expect(prompt).toContain("WAITING_USER");
      expect(prompt).toContain("read_result");
      expect(prompt).toContain("deltaPrompt");
    }
    expect(runner).not.toContain("## Background coordination");
    expect(interactive).toContain("## Background coordination");
  });

  it("exports ONLY the exact 8 RUNNER_TOOL_METHODS and NEVER decide_approval", () => {
    const dummyClient = new HostClient({ privilegedCli: false });
    const tools = buildRunnerTools(dummyClient);
    const names = tools.map((t) => t.name);

    expect(names).toEqual([...RUNNER_TOOL_METHODS]);
    expect(names).toHaveLength(8);
    for (const cliOnly of CLI_ONLY_RPC_METHODS) {
      expect(names).not.toContain(cliOnly);
    }
    expect(names).not.toContain("decide_approval");
    expect(names).not.toContain("bash");
    expect(names).not.toContain("write_file");
  });

  it("opts in to exactly four read-only memory tools", () => {
    const options = { enableMemoryTools: true };
    const tools = buildRunnerTools(new HostClient(), options);
    expect(tools.map(tool => tool.name)).toEqual([
      ...RUNNER_TOOL_METHODS, "memory_search", "memory_read", "memory_get_brief", "memory_query_sql",
    ]);
    expect(() => assertRunnerToolBoundary(tools, options)).not.toThrow();
    expect(() => assertRunnerToolBoundary(tools)).toThrow();
    expect(() => assertRunnerToolBoundary(tools.slice(1), options)).toThrow();
    for (const name of ["decide_approval", "memory_upsert_note", "memory_profile", "memory_backfill"]) {
      expect(() => assertRunnerToolBoundary([{ ...tools[0]!, name }, ...tools.slice(1)], options)).toThrow(name);
    }
    const prompt = buildRunnerSystemPrompt({ ...options, memoryBrief: "x".repeat(2000) });
    expect(prompt).toContain("memory_search");
    expect(prompt).toContain("## Memory (L0)");
    expect(prompt.slice(prompt.indexOf("## Memory"))).toHaveLength(1200);
    expect(buildRunnerSystemPrompt({ memoryBrief: "  " })).not.toContain("Memory (L0)");
  });

  it("rejects unauthorized or CLI-only tools via assertRunnerToolBoundary", () => {
    const dummyClient = new HostClient({ privilegedCli: false });
    const tools = buildRunnerTools(dummyClient);
    const poisoned = [
      ...tools,
      {
        ...tools[0]!,
        name: "decide_approval",
      },
    ];
    expect(() => assertRunnerToolBoundary(poisoned)).toThrow(
      /decide_approval/,
    );
  });

  it("refuses to construct PiRunner with a privilegedCli HostClient", () => {
    const privClient = new HostClient({ privilegedCli: true });
    expect(
      () =>
        new PiRunner({
          hostClient: privClient,
          streamFn: createScriptedRunnerStreamFn([{ text: "hi" }]),
        }),
    ).toThrow(/privilegedCli/);
  });
});

describe("Config loader and API key masking", () => {
  it("respects ZIMO_HOME, supports env overrides, never auto-creates config, and masks API keys", () => {
    const zimoHome = createTempDir("zimo-cfg-");
    const secretKey = "sk-super-secret-value-do-not-leak-9999";
    const workspaceA = path.join(zimoHome, "repo-a");
    const workspaceB = path.join(zimoHome, "repo-b");

    // Reading without existing config.json must NOT create it
    const env: NodeJS.ProcessEnv = {
      ZIMO_HOME: zimoHome,
      ZIMO_LLM_PROVIDER: "openai-compatible",
      ZIMO_LLM_MODEL: "gpt-4o-mini",
      ZIMO_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      ZIMO_LLM_API_KEY: secretKey,
      ZIMO_ALLOWED_WORKSPACES: `${workspaceA}${path.delimiter}${workspaceB}`,
    };

    const loaded = loadZimoConfig({ env });
    expect(loaded.configFileExists).toBe(false);
    expect(fs.existsSync(loaded.configPath)).toBe(false);
    expect(loaded.zimoHome).toBe(path.resolve(zimoHome));
    expect(loaded.allowedWorkspaces).toEqual([
      path.resolve(workspaceA),
      path.resolve(workspaceB),
    ]);
    expect(loaded.runner?.provider).toBe("openai-compatible");
    expect(loaded.runner?.model).toBe("gpt-4o-mini");
    expect(loaded.runner?.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(loaded.apiKeyConfigured).toBe(true);

    // Neither LoadedZimoConfig nor redacted summary may contain the raw API key
    const redacted = redactConfigForDisplay(loaded);
    expect(JSON.stringify(loaded)).not.toContain(secretKey);
    expect(JSON.stringify(redacted)).not.toContain(secretKey);
    expect(redacted.runner.apiKeyConfigured).toBe(true);

    // Explicit in-memory secret lookup still retrieves it for runtime calls
    expect(resolveRunnerApiKey(loaded.runner, env)).toBe(secretKey);

    // Custom OpenAI-compatible gateway resolves cleanly through pi-ai
    const runtime = resolvePiProvider(loaded.runner!, env);
    expect(runtime.isCustomGateway).toBe(true);
    expect(runtime.model.api).toBe("openai-completions");
    expect(runtime.model.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(runtime.getApiKey(runtime.model.provider)).toBe(secretKey);

    // Explicit init creates config.json
    const initRes = initZimoConfig({
      zimoHome,
      allowedWorkspaces: [workspaceA],
    });
    expect(initRes.created).toBe(true);
    expect(fs.existsSync(initRes.configPath)).toBe(true);
  });
});

describe("HostClient stdio NDJSON transport & event notifications", () => {
  it("handles NDJSON framing, tolerates SQLite ExperimentalWarning, receives events, and enforces --privileged-cli", async () => {
    const tmp = createTempDir("zimo-hostclient-");
    const scriptPath = createFakeHostScript(tmp);
    const zimoHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    const observedHarmlessWarnings: string[] = [];
    const observedEvents: TraceEvent[] = [];

    const client = new HostClient({
      ...makeFakeHostClientOptions(scriptPath, zimoHome, [workspace], false),
      onStderr: (line, isHarmless) => {
        if (isHarmless) {
          observedHarmlessWarnings.push(line);
        }
      },
    });
    client.onEvent((evt) => observedEvents.push(evt));

    try {
      const info = await client.hostInfo();
      expect(info.protocolVersion).toBe(SCHEMA_VERSION);
      expect(info.hostImpl).toBe("ts");

      const { workers } = await client.listWorkers();
      expect(workers.map((w) => w.name)).toEqual([
        "agy",
        "codex",
        "claude",
        "grok",
      ]);

      // Workspace guard error propagation
      await expect(
        client.createTask({
          goal: "bad path",
          workspace: path.join(tmp, "forbidden-dir"),
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ZimoRpcError &&
          err.errorCode === "WORKSPACE_NOT_ALLOWED",
      );

      // Normal task + dispatch + async worker.finished event
      const task = await client.createTask({
        goal: "Plan change",
        workspace,
      });
      const dispatch = await client.dispatchTask({
        idempotencyKey: "k1",
        taskId: task.taskId,
        worker: "agy",
        role: "planner",
        workspace,
        prompt: "Draft a plan",
        mode: "read-only",
      });
      const result = await client.waitForDispatch(dispatch.dispatchId, {
        taskId: task.taskId,
        timeoutMs: 5_000,
      });
      expect(result.status).toBe("SUCCEEDED");
      expect(result.worker).toBe("agy");
      expect(result.usage.source).toBe("unavailable");
      expect(result.usage.inputTokens).toBeNull();

      // Verify ExperimentalWarning was captured as harmless, not significant error
      expect(
        observedHarmlessWarnings.some((l) => l.includes("ExperimentalWarning")),
      ).toBe(true);
      expect(client.getSignificantStderrLines()).toEqual([]);

      // Verify async events were received
      expect(observedEvents.some((e) => e.eventType === "worker.started")).toBe(
        true,
      );
      expect(
        observedEvents.some((e) => e.eventType === "worker.finished"),
      ).toBe(true);

      // Freeze plan -> WAITING_USER
      const approval = await client.requestApproval({
        taskId: task.taskId,
        planContent: "# Frozen Plan\nStep 1",
      });
      expect(approval.taskStatus).toBe("WAITING_USER");

      // Non-privileged client MUST be rejected by Host on decide_approval
      await expect(
        client.decideApproval({
          approvalId: approval.approvalId,
          decision: "APPROVED",
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ZimoRpcError && err.errorCode === "APPROVAL_MISMATCH",
      );
    } finally {
      await client.close();
    }
  });
});

describe("Real PiRunner (pi-agent-core Agent) E2E against stdio Host", () => {
  it("runs real Pi Agent tool loop: list_workers -> create_task -> dispatch_task -> read_result", async () => {
    const tmp = createTempDir("zimo-pirunner-");
    const scriptPath = createFakeHostScript(tmp);
    const zimoHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    const client = new HostClient(
      makeFakeHostClientOptions(scriptPath, zimoHome, [workspace], false),
    );

    const streamFn = createScriptedRunnerStreamFn([
      // Turn 1: list_workers
      {
        toolCalls: [{ name: "list_workers", arguments: {} }],
        usage: { input: 100, output: 20, totalTokens: 120 },
      },
      // Turn 2: create_task
      {
        toolCalls: [
          {
            name: "create_task",
            arguments: {
              goal: "Implement calculator subtract helper",
              workspace,
              constraints: ["Stay in workspace"],
              acceptance: ["Vitest passes"],
            },
          },
        ],
        usage: { input: 150, output: 30, totalTokens: 180 },
      },
      // Turn 3: dispatch_task (waits on Host worker.finished event automatically!)
      (context) => {
        const created = getLastToolResultJson<{ taskId: string }>(
          context,
          "create_task",
        );
        return {
          toolCalls: [
            {
              name: "dispatch_task",
              arguments: {
                idempotencyKey: "pi_e2e_disp_1",
                taskId: created!.taskId,
                worker: "codex",
                role: "developer",
                workspace,
                prompt: "Implement subtract() and add unit tests",
                mode: "workspace-write",
              },
            },
          ],
          usage: { input: 200, output: 40, totalTokens: 240 },
        };
      },
      // Turn 4: read_result
      (context) => {
        const dispatched = getLastToolResultJson<{
          dispatch: { dispatchId: string };
        }>(context, "dispatch_task");
        return {
          toolCalls: [
            {
              name: "read_result",
              arguments: {
                dispatchId: dispatched!.dispatch.dispatchId,
              },
            },
          ],
          usage: { input: 220, output: 25, totalTokens: 245 },
        };
      },
      // Turn 5: Final assistant summary
      {
        text: "Codex completed the task and reported tests passing.",
        stopReason: "stop",
        usage: { input: 250, output: 35, totalTokens: 285 },
      },
    ]);

    try {
      const runner = new PiRunner({
        hostClient: client,
        streamFn,
        defaultWorkspace: workspace,
      });

      const run = await runner.prompt(
        "Implement calculator subtract helper in the repo.",
      );

      expect(run.errorMessage).toBeUndefined();
      expect(run.turnCount).toBe(5);
      expect(run.toolCalls.map((tc) => tc.toolName)).toEqual([
        "list_workers",
        "create_task",
        "dispatch_task",
        "read_result",
      ]);
      expect(run.toolCalls.every((tc) => !tc.isError)).toBe(true);
      expect(run.finalText).toContain("Codex completed the task");
      expect(run.usage.source).toBe("pi_ai");
      expect(run.usage.inputTokens).toBe(920);
      expect(run.usage.outputTokens).toBe(150);
    } finally {
      await client.close();
    }
  });

  it("freezes plan into WAITING_USER and blocks decide_approval tool attempts inside Pi Agent", async () => {
    const tmp = createTempDir("zimo-piwait-");
    const scriptPath = createFakeHostScript(tmp);
    const zimoHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    const client = new HostClient(
      makeFakeHostClientOptions(scriptPath, zimoHome, [workspace], false),
    );

    const streamFn = createScriptedRunnerStreamFn([
      {
        toolCalls: [
          {
            name: "create_task",
            arguments: { goal: "Plan refactor", workspace },
          },
        ],
      },
      (context) => {
        const created = getLastToolResultJson<{ taskId: string }>(
          context,
          "create_task",
        );
        return {
          toolCalls: [
            {
              name: "request_approval",
              arguments: {
                taskId: created!.taskId,
                planContent: "# Refactor Plan\n1. Split module\n2. Run tests",
                summary: "Split module and run tests",
              },
            },
          ],
        };
      },
      // Simulate a rogue LLM attempting to call decide_approval
      (context) => {
        const req = getLastToolResultJson<{ approvalId: string }>(
          context,
          "request_approval",
        );
        return {
          toolCalls: [
            {
              name: "decide_approval",
              arguments: {
                approvalId: req!.approvalId,
                decision: "APPROVED",
              },
            },
          ],
        };
      },
      {
        text: "Approval is required from the user via `zimo approve`.",
        stopReason: "stop",
      },
    ]);

    try {
      const runner = new PiRunner({
        hostClient: client,
        streamFn,
        defaultWorkspace: workspace,
      });

      const run = await runner.prompt("Plan refactor");
      expect(run.waitingForApproval).not.toBeNull();
      expect(run.waitingForApproval?.taskStatus).toBe("WAITING_USER");
      // The rogue decide_approval call MUST fail as an error tool call
      const rogueCall = run.toolCalls.find(
        (tc) => tc.toolName === "decide_approval",
      );
      expect(rogueCall?.isError).toBe(true);
      // Usage with zero tokens reported must be honest "unavailable"
      expect(run.usage.source).toBe("unavailable");
      expect(run.usage.inputTokens).toBeNull();
    } finally {
      await client.close();
    }
  });
});

describe("zimo CLI (doctor, direct plan-then-code + approve + continue, trace)", () => {
  it("adds exactly one grace period to every dispatch deadline", () => {
    for (const timeout of [undefined, 1, 999, 1000, 60_000, 3_600_000]) {
      expect(dispatchWaitMs(timeout) - (timeout ?? DEFAULT_DISPATCH_TIMEOUT_MS))
        .toBe(DEFAULT_WAIT_GRACE_BUFFER_MS);
    }
  });

  it("runs zimo doctor with masked API key, direct AGY plan -> WAITING_USER -> approve -> Codex execute, and zimo trace", async () => {
    const tmp = createTempDir("zimo-cli-");
    const scriptPath = createFakeHostScript(tmp);
    const zimoHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    const secretKey = "sk-cli-doctor-must-mask-this";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ZIMO_HOME: zimoHome,
      ZIMO_LLM_PROVIDER: "openai",
      ZIMO_LLM_MODEL: "gpt-4o-mini",
      ZIMO_LLM_API_KEY: secretKey,
      ZIMO_ALLOWED_WORKSPACES: workspace,
    };

    const runCli = async (argv: string[]) => {
      let out = "";
      let err = "";
      const code = await runZimoCli(argv, {
        env,
        cwd: () => workspace,
        stdout: {
          write: (chunk: string | Uint8Array) => {
            out += String(chunk);
            return true;
          },
        },
        stderr: {
          write: (chunk: string | Uint8Array) => {
            err += String(chunk);
            return true;
          },
        },
        createHostClient: (opts) =>
          new HostClient(
            makeFakeHostClientOptions(
              scriptPath,
              opts.zimoHome ?? zimoHome,
              [...(opts.allowedWorkspaces ?? [workspace])],
              opts.privilegedCli === true,
            ),
          ),
      });
      return { code, out, err };
    };

    // 1. zimo doctor --json
    const docRes = await runCli(["doctor", "--json"]);
    expect(docRes.code).toBe(0);
    expect(docRes.out).not.toContain(secretKey);
    const docJson = JSON.parse(docRes.out) as {
      config: { runner: { apiKeyConfigured: boolean } };
      workers: Array<{ name: string; transport: string }>;
    };
    expect(docJson.config.runner.apiKeyConfigured).toBe(true);
    expect(docJson.workers.map((w) => w.name)).toEqual([
      "agy",
      "codex",
      "claude",
      "grok",
    ]);

    // 2. zimo run --direct (AGY plan -> WAITING_USER)
    const planRes = await runCli([
      "run",
      "Add subtract function",
      "--workspace",
      workspace,
      "--direct",
      "--workflow",
      "plan-then-code",
      "--json",
    ]);
    expect(planRes.code).toBe(0);
    const planJson = JSON.parse(planRes.out) as {
      taskId: string;
      status: string;
      workerUsed: string;
      approval: { approvalId: string; planPath: string };
    };
    expect(planJson.status).toBe("WAITING_USER");
    expect(planJson.workerUsed).toBe("agy");
    expect(fs.existsSync(planJson.approval.planPath)).toBe(true);

    // 3. zimo approve <approvalId> (uses privilegedCli=true!)
    const approveRes = await runCli([
      "approve",
      planJson.approval.approvalId,
      "--comment",
      "LGTM",
      "--json",
    ]);
    expect(approveRes.code).toBe(0);
    const approveJson = JSON.parse(approveRes.out) as {
      status: string;
      taskStatus: string;
    };
    expect(approveJson.status).toBe("APPROVED");
    expect(approveJson.taskStatus).toBe("READY");

    // 4. zimo run --direct --continue-task <taskId> --approval <approvalId> (Codex executes!)
    const execRes = await runCli([
      "run",
      "--direct",
      "--continue-task",
      planJson.taskId,
      "--approval",
      planJson.approval.approvalId,
      "--workspace",
      workspace,
      "--json",
    ]);
    expect(execRes.code).toBe(0);
    const execJson = JSON.parse(execRes.out) as {
      status: string;
      workerUsed: string;
      executionResult: { outputText: string };
    };
    expect(execJson.status).toBe("SUCCEEDED");
    expect(execJson.workerUsed).toBe("codex");
    expect(execJson.executionResult.outputText).toContain("codex");

    // 5. zimo trace <runId>
    const traceRunId = "run_trace_demo";
    const traceDir = path.join(zimoHome, "logs", traceRunId);
    fs.mkdirSync(traceDir, { recursive: true });
    const traceEvents: TraceEvent[] = [
      {
        schemaVersion: 1,
        eventId: "evt_1",
        runId: traceRunId,
        taskId: "task_1",
        eventType: "approval.requested",
        source: "host",
        timestamp: "2026-12-24T10:00:00.000Z",
        status: "WAITING_USER",
        payload: { approvalId: "appr_1" },
      },
      {
        schemaVersion: 1,
        eventId: "evt_2",
        runId: traceRunId,
        taskId: "task_1",
        eventType: "approval.decided",
        source: "cli",
        timestamp: "2026-12-24T10:00:05.000Z",
        status: "APPROVED",
        payload: { approvalId: "appr_1" },
      },
      {
        schemaVersion: 1,
        eventId: "evt_3",
        runId: traceRunId,
        taskId: "task_1",
        dispatchId: "disp_1",
        eventType: "worker.finished",
        source: "host",
        timestamp: "2026-12-24T10:00:07.000Z",
        status: "SUCCEEDED",
        durationMs: 1200,
        usage: {
          inputTokens: null,
          outputTokens: null,
          cacheTokens: null,
          costUsd: null,
          source: "unavailable",
          reason: "cli_subscription_usage_not_exposed",
        },
      },
    ];
    fs.writeFileSync(
      path.join(traceDir, "trace.jsonl"),
      traceEvents.map((e) => JSON.stringify(e)).join("\n") + "\n",
      "utf8",
    );

    const traceRes = await runCli(["trace", traceRunId, "--json"]);
    expect(traceRes.code).toBe(0);
    const traceJson = JSON.parse(traceRes.out) as {
      summary: {
        eventCount: number;
        activeWorkerMs: number;
        approvalWaitMs: number;
        usageCoverage: {
          totalExecutions: number;
          withTokens: number;
          totalInputTokens: number | null;
        };
      };
    };
    expect(traceJson.summary.eventCount).toBe(3);
    expect(traceJson.summary.activeWorkerMs).toBe(1200);
    expect(traceJson.summary.approvalWaitMs).toBe(5000);
    expect(traceJson.summary.usageCoverage.totalExecutions).toBe(1);
    expect(traceJson.summary.usageCoverage.withTokens).toBe(0);
    expect(traceJson.summary.usageCoverage.totalInputTokens).toBeNull();

    // 6. zimo status & zimo reject & zimo cancel
    const statusRes = await runCli(["status", planJson.taskId, "--json"]);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.out) as {
      task: { taskId: string };
    };
    expect(statusJson.task.taskId).toBe(planJson.taskId);

    const cancelRes = await runCli(["cancel", planJson.taskId, "--json"]);
    expect(cancelRes.code).toBe(0);
    const cancelJson = JSON.parse(cancelRes.out) as { cancelled: boolean };
    expect(cancelJson.cancelled).toBe(true);

    // Create a second plan to verify zimo reject
    const plan2Res = await runCli([
      "run",
      "Plan to reject",
      "--workspace",
      workspace,
      "--direct",
      "--workflow",
      "plan-then-code",
      "--json",
    ]);
    expect(plan2Res.code).toBe(0);
    const plan2Json = JSON.parse(plan2Res.out) as {
      approval: { approvalId: string };
    };
    const rejectRes = await runCli([
      "reject",
      plan2Json.approval.approvalId,
      "--reason",
      "Needs narrower scope",
      "--json",
    ]);
    expect(rejectRes.code).toBe(0);
    const rejectJson = JSON.parse(rejectRes.out) as {
      status: string;
      comment: string;
    };
    expect(rejectJson.status).toBe("REJECTED");
    expect(rejectJson.comment).toBe("Needs narrower scope");

    // 7. zimo chat interactive REPL slash commands
    const inputStream = new PassThrough();
    inputStream.end("/workers\n/status\n/quit\n");
    let chatOut = "";
    let chatErr = "";
    const chatCode = await runZimoCli(["chat", "--workspace", workspace], {
      env: { ...env, ZIMO_LLM_PROVIDER: "", ZIMO_LLM_MODEL: "" },
      cwd: () => workspace,
      stdin: inputStream,
      stdout: {
        write: (chunk: string | Uint8Array) => {
          chatOut += String(chunk);
          return true;
        },
      },
      stderr: {
        write: (chunk: string | Uint8Array) => {
          chatErr += String(chunk);
          return true;
        },
      },
      createHostClient: (opts) =>
        new HostClient(
          makeFakeHostClientOptions(
            scriptPath,
            opts.zimoHome ?? zimoHome,
            [...(opts.allowedWorkspaces ?? [workspace])],
            opts.privilegedCli === true,
          ),
        ),
    });
    expect(chatCode).toBe(0);
    expect(chatErr).toBe("");
    expect(chatOut).toContain("agy");
    expect(chatOut).toContain("codex");
  });

  it("reports proxy diagnostic warning when HTTP_PROXY is set without NODE_USE_ENV_PROXY=1", () => {
    const warnCheck = checkProxyEnvironment({
      HTTP_PROXY: "http://127.0.0.1:10808",
    });
    expect(warnCheck.proxyConfigured).toBe(true);
    expect(warnCheck.nodeUseEnvProxyEnabled).toBe(false);
    expect(warnCheck.warning).toContain("NODE_USE_ENV_PROXY=1");

    const okCheck = checkProxyEnvironment({
      HTTP_PROXY: "http://127.0.0.1:10808",
      NODE_USE_ENV_PROXY: "1",
    });
    expect(okCheck.warning).toBeNull();
  });

  it("supports zimo init and <zimoHome>/.env autoloading with secret redaction", async () => {
    const tmpDir = createTempDir("zimo-init-env-");
    const zimoHome = path.join(tmpDir, "zimo-home");
    const workspace = path.join(tmpDir, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    let out = "";
    let err = "";
    const code = await runZimoCli(
      [
        "init",
        "--zimo-home",
        zimoHome,
        "--workspace",
        workspace,
        "--provider",
        "openai",
        "--model",
        "gpt-5.2",
        "--base-url",
        "https://gateway.example.com/v1",
        "--api-key-env",
        "MY_GATEWAY_KEY",
        "--json",
      ],
      {
        env: {},
        cwd: () => workspace,
        stdout: {
          write: (chunk: string | Uint8Array) => {
            out += String(chunk);
            return true;
          },
        },
        stderr: {
          write: (chunk: string | Uint8Array) => {
            err += String(chunk);
            return true;
          },
        },
      },
    );
    expect(code).toBe(0);
    expect(err).toBe("");
    const initJson = JSON.parse(out) as {
      created: boolean;
      config: {
        configFileExists: boolean;
        envFileExists: boolean;
        runner: {
          configured: boolean;
          provider: string;
          model: string;
          baseUrl: string;
          apiKeyEnv: string;
          apiKeyConfigured: boolean;
        };
      };
    };
    expect(initJson.created).toBe(true);
    expect(initJson.config.configFileExists).toBe(true);
    expect(initJson.config.envFileExists).toBe(false);
    expect(initJson.config.runner.configured).toBe(true);
    expect(initJson.config.runner.provider).toBe("openai");
    expect(initJson.config.runner.apiKeyEnv).toBe("MY_GATEWAY_KEY");
    expect(initJson.config.runner.apiKeyConfigured).toBe(false);

    // Put key in <zimoHome>/.env and verify autoload + redaction + shell precedence
    const secretFromFile = "sk-secret-from-dotenv-file-999";
    const secretFromShell = "sk-secret-from-shell-override-888";
    fs.writeFileSync(
      path.join(zimoHome, ".env"),
      `# Zimo local secrets\nMY_GATEWAY_KEY="${secretFromFile}"\n`,
      "utf8",
    );

    for (const value of [undefined, secretFromShell]) {
      const env = { MY_GATEWAY_KEY: value };
      const config = loadZimoConfig({ zimoHome, env });
      const expected = value ?? secretFromFile;
      expect(config.envFileExists).toBe(true);
      expect(config.apiKeyConfigured).toBe(true);
      for (const view of [config, redactConfigForDisplay(config)]) {
        expect(JSON.stringify(view)).not.toContain(secretFromFile);
        expect(JSON.stringify(view)).not.toContain(secretFromShell);
      }
      const effective = resolveEffectiveZimoEnv(zimoHome, env).effectiveEnv;
      expect(resolveRunnerApiKey(config.runner, effective)).toBe(expected);
      const runner = new PiRunner({ hostClient: new HostClient(), config, env });
      expect(await runner["agent"].getApiKey?.("openai")).toBe(expected);
    }
  });

  it("supports --workflow parallel --plan-file and --prompt-file in direct CLI", async () => {
    const tmp = createTempDir("zimo-cli-parallel-");
    const scriptPath = createFakeHostScript(tmp);
    const zimoHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    const planFile = path.join(tmp, "parallel-plan.json");
    fs.writeFileSync(
      planFile,
      JSON.stringify({
        workspace,
        branches: [
          {
            id: "codex-branch",
            worker: "codex",
            role: "researcher",
            mode: "read-only",
            prompt: "Research Alma",
          },
          {
            id: "claude-branch",
            worker: "claude",
            role: "researcher",
            mode: "read-only",
            prompt: "Research Bunny",
          },
        ],
        synthesize: {
          worker: "agy",
          role: "planner",
          mode: "read-only",
          prompt: "Synthesize both branches",
        },
      }),
      "utf8",
    );

    const promptFile = path.join(tmp, "prompt.txt");
    fs.writeFileSync(promptFile, "\uFEFFPrompt loaded from file", "utf8");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ZIMO_HOME: zimoHome,
      ZIMO_ALLOWED_WORKSPACES: workspace,
    };

    const runCli = async (argv: string[]) => {
      let out = "";
      let err = "";
      const code = await runZimoCli(argv, {
        env,
        cwd: () => workspace,
        stdout: {
          write: (chunk: string | Uint8Array) => {
            out += String(chunk);
            return true;
          },
        },
        stderr: {
          write: (chunk: string | Uint8Array) => {
            err += String(chunk);
            return true;
          },
        },
        createHostClient: (opts) =>
          new HostClient(
            makeFakeHostClientOptions(
              scriptPath,
              opts.zimoHome ?? zimoHome,
              [...(opts.allowedWorkspaces ?? [workspace])],
              opts.privilegedCli === true,
            ),
          ),
      });
      return { code, out, err };
    };

    const parRes = await runCli([
      "run",
      "--direct",
      "--workflow",
      "parallel",
      "--plan-file",
      planFile,
      "--workspace",
      workspace,
      "--json",
    ]);
    expect(parRes.code).toBe(0);
    expect(parRes.err).toBe("");
    const parJson = JSON.parse(parRes.out) as {
      workflow: string;
      status: string;
      runId: string;
      branches: Array<{ id: string; status: string; taskId: string; dispatchId: string }>;
      synthesis: { status: string; taskId: string; dispatchId: string };
    };
    expect(parJson.workflow).toBe("parallel");
    expect(parJson.status).toBe("SUCCEEDED");
    expect(parJson.branches).toHaveLength(2);
    expect(parJson.branches.every((b) => b.status === "SUCCEEDED")).toBe(true);
    expect(parJson.synthesis.status).toBe("SUCCEEDED");

    const singleFileRes = await runCli([
      "run",
      "--direct",
      "--workflow",
      "single",
      "--worker",
      "codex",
      "--role",
      "researcher",
      "--prompt-file",
      promptFile,
      "--workspace",
      workspace,
      "--json",
    ]);
    expect(singleFileRes.code).toBe(0);
    const singleJson = JSON.parse(singleFileRes.out) as { status: string };
    expect(singleJson.status).toBe("SUCCEEDED");
  });

  it("executes two dispatch_task calls in the same PiRunner turn in parallel", async () => {
    const timeline: Array<{ id: string; start: number; end: number }> = [];
    const fakeClient: import("../rpc/host-client.js").HostRpcClient = {
      privilegedCli: false,
      hostInfo: async () => ({
        protocolVersion: 1,
        hostImpl: "ts",
        zimoHome: "/tmp",
        allowedWorkspaces: ["/ws"],
      }),
      listWorkers: async () => ({ workers: [] }),
      createTask: async (params) => ({
        runId: params.runId ?? "run_par",
        taskId: `task_${Math.random().toString(36).slice(2, 8)}`,
        status: "READY",
        workspace: params.workspace,
        version: 1,
        createdAt: new Date().toISOString(),
      }),
      requestApproval: async () => {
        throw new Error("unexpected");
      },
      decideApproval: async () => {
        throw new Error("unexpected");
      },
      dispatchTask: async (params) => ({
        dispatchId: `disp_${params.taskId}`,
        taskId: params.taskId,
        sessionId: "sess_1",
        attempt: 1,
        worker: params.worker,
        status: "RUNNING",
        idempotentHit: false,
        startedAt: new Date().toISOString(),
      }),
      queryTask: async () => ({
        task: null,
        executions: [],
        approvals: [],
        latestApproval: null,
        artifacts: [],
      }),
      messageWorker: async () => {
        throw new Error("unexpected");
      },
      cancelTask: async () => {
        throw new Error("unexpected");
      },
      readResult: async () => {
        throw new Error("unexpected");
      },
      mergeAuthorize: async () => ({ authorizations: [] }),
      mergeManage: async () => ({ integrations: [] }),
      ...unusedMemoryMethods,
      usageSummary: async () => ({
        generatedAt: new Date().toISOString(),
        engine: {
          available: false,
          enabled: false,
          repoDir: null,
          pythonPath: null,
          reason: "disabled",
        },
        totals: {
          executions: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          withTokens: 0,
          withCache: 0,
          withCost: 0,
          withMeasuredCost: 0,
          withEstimatedCost: 0,
          withQuality: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheCreationTokens: null,
          reasoningTokens: null,
          cacheHitRate: null,
          costUsd: null,
          measuredCostUsd: null,
          estimatedCostUsd: null,
          avgQualityScore: null,
          activeMs: 0,
        },
        byWorker: [],
        recentExecutions: [],
        backfilledCount: 0,
      }),
      waitForDispatch: async (dispatchId, opts) => {
        const start = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 200));
        const end = Date.now();
        timeline.push({ id: dispatchId, start, end });
        return {
          dispatchId,
          taskId: opts?.taskId ?? "t",
          sessionId: "sess_1",
          worker: "codex",
          role: "researcher",
          status: "SUCCEEDED",
          outcome: "end_turn",
          summary: "ok",
          outputText: "ok",
          nativeSessionId: null,
          exitCode: 0,
          stdoutRef: null,
          stderrRef: null,
          outputRef: null,
          diffRef: null,
          testResultRef: null,
          usage: {
            inputTokens: null,
            outputTokens: null,
            cacheTokens: null,
            costUsd: null,
            source: "unavailable",
            reason: "mock",
          },
          errorMessage: null,
          startedAt: new Date(start).toISOString(),
          endedAt: new Date(end).toISOString(),
        };
      },
      onEvent: () => () => {},
      close: async () => {},
    };

    const streamFn = createScriptedRunnerStreamFn([
      {
        toolCalls: [
          {
            id: "tc1",
            name: "dispatch_task",
            arguments: {
              taskId: "t1",
              worker: "codex",
              role: "researcher",
              workspace: "/ws",
              prompt: "p1",
              mode: "read-only",
            },
          },
          {
            id: "tc2",
            name: "dispatch_task",
            arguments: {
              taskId: "t2",
              worker: "grok",
              role: "researcher",
              workspace: "/ws",
              prompt: "p2",
              mode: "read-only",
            },
          },
        ],
      },
      {
        text: "Both branches completed in parallel.",
      },
    ]);

    const runner = new PiRunner({
      hostClient: fakeClient,
      streamFn,
      defaultWorkspace: "/ws",
    });

    const result = await runner.prompt("Run two research branches");
    expect(result.finalText).toContain("Both branches completed");
    expect(timeline).toHaveLength(2);
    const [a, b] = timeline;
    expect(Math.max(a!.start, b!.start)).toBeLessThan(Math.min(a!.end, b!.end));
  });

  it("supports zimo usage (--backfill, --json, table) and surfaces tokenOptimizer in zimo doctor", async () => {
    const zimoHome = createTempDir("zimo-usage-cli-");
    let capturedParams: unknown = null;
    const makeFakeUsageClient = () => ({
      ...unusedMemoryMethods,
      privilegedCli: false,
      hostInfo: async () => ({
        protocolVersion: 1 as const,
        hostImpl: "ts" as const,
        zimoHome,
        allowedWorkspaces: [],
      }),
      listWorkers: async () => ({ workers: [] }),
      createTask: async () => { throw new Error("unexpected"); },
      requestApproval: async () => { throw new Error("unexpected"); },
      decideApproval: async () => { throw new Error("unexpected"); },
      dispatchTask: async () => { throw new Error("unexpected"); },
      queryTask: async () => ({ task: null, executions: [], approvals: [], latestApproval: null, artifacts: [] }),
      messageWorker: async () => { throw new Error("unexpected"); },
      cancelTask: async () => { throw new Error("unexpected"); },
      readResult: async () => { throw new Error("unexpected"); },
      completeTask: async () => { throw new Error("unexpected"); },
      recoveryStatus: async () => ({
        liveExternalCount: 0,
        unknownExecutions: [],
        pendingApprovals: [],
        approvedUnconsumed: [],
        explicitlyCancelledTasks: [],
        blockedTasks: [],
      }),
      worktreeManage: async () => ({ worktrees: [] }),
      waitForDispatch: async () => { throw new Error("unexpected"); },
      onEvent: () => () => {},
      close: async () => {},
      usageSummary: async (params?: unknown) => {
        capturedParams = params;
        return {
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
            withQuality: 1,
            inputTokens: 25519,
            outputTokens: 10621,
            cacheReadTokens: 1152,
            cacheCreationTokens: 0,
            reasoningTokens: 5359,
            cacheHitRate: 1152 / 25519,
            costUsd: 0.03843224,
            measuredCostUsd: 0.03843224,
            estimatedCostUsd: null,
            avgQualityScore: 92,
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
              withQuality: 1,
              inputTokens: 25519,
              outputTokens: 10621,
              cacheReadTokens: 1152,
              cacheCreationTokens: 0,
              reasoningTokens: 5359,
              cacheHitRate: 1152 / 25519,
              costUsd: 0.03843224,
              measuredCostUsd: 0.03843224,
              estimatedCostUsd: null,
              avgQualityScore: 92,
              activeMs: 121685,
              worker: "grok" as const,
              runtime: "grok" as const,
              dashboardPort: 24848,
              models: ["grok/grok-4.7@500k"],
              latestGrade: "S" as const,
            },
          ],
          recentExecutions: [],
          backfilledCount: 1,
        };
      },
      mergeAuthorize: async () => ({ authorizations: [] }),
      mergeManage: async () => ({ integrations: [] }),
    });

    const invoke = async (args: string[]) => {
      let out = "";
      let err = "";
      const code = await runZimoCli(args, {
        env: { ZIMO_HOME: zimoHome },
        stdout: { write: (s) => { out += String(s); return true; } },
        stderr: { write: (s) => { err += String(s); return true; } },
        createHostClient: makeFakeUsageClient,
      });
      return { code, out, err };
    };

    const jsonRes = await invoke(["usage", "--worker", "grok", "--days", "30", "--backfill", "--json"]);
    expect(jsonRes.code).toBe(0);
    expect(capturedParams).toEqual({ worker: "grok", sinceDays: 30, backfill: true });
    const parsed = JSON.parse(jsonRes.out) as { backfilledCount: number; totals: { measuredCostUsd: number } };
    expect(parsed.backfilledCount).toBe(1);
    expect(parsed.totals.measuredCostUsd).toBeCloseTo(0.03843224, 8);

    const textRes = await invoke(["usage"]);
    expect(textRes.code).toBe(0);
    expect(textRes.out).toContain("Zimo ACP Usage & Cost Summary");
    expect(textRes.out).toContain("grok");
    expect(textRes.out).toContain("$0.0384");

    const docRes = await invoke(["doctor", "--json"]);
    expect(docRes.code).toBe(0);
    const doc = JSON.parse(docRes.out) as { tokenOptimizer: { available: boolean } };
    expect(doc.tokenOptimizer.available).toBe(true);
  });
});

describe("zimo memory CLI", () => {
  it("persists notes and profiles across real mock-worker Host processes", async () => {
    const home = createTempDir("zimo-memory-cli-");
    const cli = async (args: string[], expected = 0) => {
      let output = "";
      let error = "";
      const code = await runZimoCli(["memory", ...args, "--zimo-home", home, "--mock-workers", "--json"], {
        stdout: { write: chunk => { output += String(chunk); return true; } },
        stderr: { write: chunk => { error += String(chunk); return true; } },
      });
      expect(code, error || output).toBe(expected);
      return output && JSON.parse(output);
    };
    expect(await cli(["stats"])).toMatchObject({ l2Total: 0 });
    expect(await cli(["backfill", "--dry-run", "--limit", "1"])).toMatchObject({ dryRun: true });
    expect(await cli(["backfill"])).toMatchObject({ dryRun: false, inserted: 0 });
    const file = path.join(home, "note.md");
    fs.writeFileSync(file, "\uFEFFRun vitest");
    const noteArgs = ["note", "upsert", "--slug", "checks", "--category", "rule", "--title", "Checks"];
    const { note } = await cli([...noteArgs, "--body-file", file, "--from-manual", "--tag", "a", "--tag", "b"]);
    expect(note).toMatchObject({ body: "Run vitest", tags: ["a", "b"] });
    const id = note.sourceEntryIds[0];
    expect(await cli(["profile", "set", "--key", "style", "--value", "concise", "--source", id])).toMatchObject({
      profile: { value: "concise" },
    });
    expect((await cli(["profile", "list"])).profiles).toHaveLength(1);
    const brief = await cli(["brief"]);
    expect(brief.contentMd).toContain("concise");
    expect(brief.contentMd).toContain("Run vitest");
    expect((await cli(["search", "vitest", "--layer", "l1"])).hits[0].sourceEntryIds).toEqual([id]);
    expect((await cli(["read", "--entry", id])).entries[0].content).toBe("Run vitest");
    expect(await cli(["sql", "SELECT content FROM memory_entries WHERE entry_id = ?", "--param", id]))
      .toMatchObject({ rows: [{ content: "Run vitest" }] });
    expect(await cli(["sql", "DELETE FROM memory_entries"], 1)).toMatchObject({ errorCode: "INVALID_PARAMS" });
    await cli(["read", "--limit", "0"], 2);
    await cli([...noteArgs, "--body", "text"], 2);
    await cli([...noteArgs, "--body", "text", "--from-manual", "--source", id], 2);
    await cli(["profile", "delete"], 2);
    await cli(["profile", "delete", "--key"], 2);
    expect((await cli(["profile", "get", "--key", "style"])).profile.value).toBe("concise");
    expect((await cli(["profile", "delete", "--key", "style"])).deleted).toBe(true);
    await cli([...noteArgs, "--body", "Use scoped vitest", "--scope", "task", "--scope-id", "t1", "--source", id]);
    expect((await cli(["brief", "--task", "t1", "--no-global"])).contentMd).toContain("Use scoped vitest");
    expect((await cli(["search", "vitest", "--task", "t1", "--layer", "l1"])).hits).toHaveLength(1);
  }, 30_000);
});

describe("P1-2: deterministic idempotency keys on tool replay", () => {
  it("reuses the same idempotencyKey for replayed toolCallId instead of generating a new UUID", async () => {
    const keys: string[] = [];
    const client: import("../rpc/host-client.js").HostRpcClient = {
      ...unusedMemoryMethods,
      privilegedCli: false,
      onEvent: () => () => {},
      hostInfo: async () => ({
        protocolVersion: 1,
        hostImpl: "ts",
        zimoHome: "/tmp",
        allowedWorkspaces: ["/ws"],
      }),
      listWorkers: async () => ({ workers: [] }),
      createTask: async () => { throw new Error("unexpected"); },
      requestApproval: async () => { throw new Error("unexpected"); },
      decideApproval: async () => { throw new Error("unexpected"); },
      queryTask: async () => { throw new Error("unexpected"); },
      messageWorker: async () => { throw new Error("unexpected"); },
      cancelTask: async () => { throw new Error("unexpected"); },
      readResult: async () => { throw new Error("unexpected"); },
      mergeAuthorize: async () => ({ authorizations: [] }),
      mergeManage: async () => ({ integrations: [] }),
      usageSummary: async () => { throw new Error("unexpected"); },
      waitForDispatch: async () => { throw new Error("unexpected"); },
      close: async () => {},
      dispatchTask: async (params) => {
        keys.push(params.idempotencyKey);
        return {
          dispatchId: "disp_stable",
          taskId: params.taskId,
          sessionId: "sess_1",
          attempt: 1,
          worker: params.worker,
          status: "RUNNING",
          idempotentHit: keys.length > 1,
          startedAt: new Date().toISOString(),
        };
      },
    };
    const tools = buildRunnerTools(client, { awaitDispatch: false });
    const dispatchTool = tools.find((t) => t.name === "dispatch_task")!;
    const args = {
      taskId: "task_replay",
      worker: "codex",
      role: "developer",
      workspace: "/ws",
      mode: "read-only",
      prompt: "run check",
    };
    await dispatchTool.execute("call_stable_123", args);
    await dispatchTool.execute("call_stable_123", args);
    await dispatchTool.execute("call_other_456", args);

    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("ranks workers from telemetry when sufficient history exists and exposes status --recovery + worktree CLI", async () => {
    const probes = [
      { name: "codex" as const, available: true, version: "1", transport: "acp" as const, authStatus: "authenticated" as const, roles: ["developer" as const], supportsResume: true, binaryPath: null },
      { name: "claude" as const, available: true, version: "1", transport: "acp" as const, authStatus: "authenticated" as const, roles: ["developer" as const, "reviewer" as const], supportsResume: true, binaryPath: null },
      { name: "agy" as const, available: false, version: null, transport: "acp" as const, authStatus: "unknown" as const, roles: ["planner" as const], supportsResume: false, binaryPath: null, reason: "missing" },
    ];
    const fallback = rankWorkersFromUsage("developer", probes, null);
    expect(fallback[0]?.worker).toBe("codex");
    expect(fallback[0]?.reason).toBe("insufficient_history");

    const ranked = rankWorkersFromUsage("developer", probes, {
      generatedAt: new Date().toISOString(),
      engine: { available: false, enabled: false, repoDir: null, pythonPath: null, reason: null },
      totals: { executions: 6, succeeded: 4, failed: 2, cancelled: 0, withTokens: 0, withCache: 0, withCost: 0, withMeasuredCost: 0, withEstimatedCost: 0, withQuality: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null, reasoningTokens: null, cacheHitRate: null, costUsd: null, measuredCostUsd: null, estimatedCostUsd: null, avgQualityScore: null, activeMs: 600 },
      byWorker: [
        { worker: "codex", runtime: "codex", dashboardPort: 24843, models: [], latestGrade: null, executions: 3, succeeded: 1, failed: 2, cancelled: 0, withTokens: 0, withCache: 0, withCost: 0, withMeasuredCost: 0, withEstimatedCost: 0, withQuality: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null, reasoningTokens: null, cacheHitRate: null, costUsd: null, measuredCostUsd: null, estimatedCostUsd: null, avgQualityScore: null, activeMs: 300 },
        { worker: "claude", runtime: "claude", dashboardPort: 24842, models: [], latestGrade: null, executions: 3, succeeded: 3, failed: 0, cancelled: 0, withTokens: 0, withCache: 0, withCost: 0, withMeasuredCost: 0, withEstimatedCost: 0, withQuality: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null, reasoningTokens: null, cacheHitRate: null, costUsd: null, measuredCostUsd: null, estimatedCostUsd: null, avgQualityScore: null, activeMs: 300 },
      ],
      recentExecutions: [],
      backfilledCount: 0,
    });
    expect(ranked[0]?.worker).toBe("claude");
    expect(ranked[0]?.avgCostUsd).toBeNull();
    expect(ranked.find((r) => r.worker === "agy")?.available).toBe(false);

    const zimoHome = createTempDir("zimo-cli-rec-");
    let recOut = "";
    const recCode = await runZimoCli(["status", "--recovery", "--zimo-home", zimoHome, "--mock-workers", "--json"], {
      stdout: { write: (s) => { recOut += String(s); return true; } },
      stderr: { write: () => true },
      env: { ZIMO_HOME: zimoHome },
    });
    expect(recCode).toBe(0);
    expect(JSON.parse(recOut)).toMatchObject({
      liveExternalCount: 0,
      unknownExecutions: [],
      pendingApprovals: [],
    });

    let wtOut = "";
    const wtCode = await runZimoCli(["worktree", "list", "--zimo-home", zimoHome, "--mock-workers", "--json"], {
      stdout: { write: (s) => { wtOut += String(s); return true; } },
      stderr: { write: () => true },
      env: { ZIMO_HOME: zimoHome },
    });
    expect(wtCode).toBe(0);
    expect(JSON.parse(wtOut)).toEqual({ worktrees: [] });
  });
});

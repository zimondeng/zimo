import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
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
  checkProxyEnvironment,
  createScriptedRunnerStreamFn,
  getLastToolResultJson,
  initZimoConfig,
  loadZimoConfig,
  redactConfigForDisplay,
  resolveEffectiveZimoEnv,
  resolvePiProvider,
  resolveRunnerApiKey,
  runZimoCli,
  type HostClientOptions,
} from "../index.js";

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

    const loadedFromDotEnv = loadZimoConfig({ zimoHome, env: {} });
    expect(loadedFromDotEnv.envFileExists).toBe(true);
    expect(loadedFromDotEnv.apiKeyConfigured).toBe(true);
    expect(JSON.stringify(loadedFromDotEnv)).not.toContain(secretFromFile);
    expect(
      resolveRunnerApiKey(
        loadedFromDotEnv.runner,
        resolveEffectiveZimoEnv(zimoHome, {}).effectiveEnv,
      ),
    ).toBe(secretFromFile);

    const redacted = redactConfigForDisplay(loadedFromDotEnv);
    expect(JSON.stringify(redacted)).not.toContain(secretFromFile);

    // Shell env must override .env
    const loadedWithShell = loadZimoConfig({
      zimoHome,
      env: { MY_GATEWAY_KEY: secretFromShell },
    });
    expect(
      resolveRunnerApiKey(
        loadedWithShell.runner,
        resolveEffectiveZimoEnv(zimoHome, { MY_GATEWAY_KEY: secretFromShell })
          .effectiveEnv,
      ),
    ).toBe(secretFromShell);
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
});

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SCHEMA_VERSION,
  TraceEventSchema,
  ZimoRpcError,
  createUnavailableUsage,
} from "@zimo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MockWorkerAdapter,
  createMockWorkerAdapters,
} from "../adapters/mock-adapter.js";
import { createHostService, type HostService } from "../control/host-service.js";
import { initializeHostSchema } from "../db/schema.js";
import { HostDatabase } from "../db/sqlite.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readTraceFile(zimoHome: string, runId: string) {
  const tracePath = path.join(zimoHome, "logs", runId, "trace.jsonl");
  const lines = fs
    .readFileSync(tracePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return lines.map((line) => TraceEventSchema.parse(JSON.parse(line)));
}

async function expectRpcError(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<ZimoRpcError> {
  try {
    await promise;
    throw new Error(`Expected ZimoRpcError(${expectedCode}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(ZimoRpcError);
    const rpcErr = err as ZimoRpcError;
    expect(rpcErr.errorCode).toBe(expectedCode);
    return rpcErr;
  }
}

describe("HostService core control plane", () => {
  const cleanupDirs: string[] = [];
  const activeServices: HostService[] = [];

  afterEach(async () => {
    for (const svc of activeServices.splice(0)) {
      await svc.close();
    }
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupEnv(
    overrides?: Parameters<typeof createMockWorkerAdapters>[0],
  ): {
    rootDir: string;
    zimoHome: string;
    workspace: string;
    outsideDir: string;
    host: HostService;
  } {
    const rootDir = makeTempDir("zimo-host-test-");
    cleanupDirs.push(rootDir);
    const zimoHome = path.join(rootDir, "zimo-home");
    const workspace = path.join(rootDir, "allowed-ws");
    const outsideDir = path.join(rootDir, "outside-ws");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters(overrides),
    });
    activeServices.push(host);
    return { rootDir, zimoHome, workspace, outsideDir, host };
  }

  it("initializes WAL SQLite schema with executions.transport column", async () => {
    const { host, workspace } = setupEnv();
    const tables = host.db.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB 'memory_*_fts_*' ORDER BY name",
      )
      .all() as Array<{ name: string }>;

    expect(tables.map((t) => t.name)).toEqual([
      "approvals",
      "artifacts",
      "events",
      "executions",
      "memory_brief_cache",
      "memory_entries",
      "memory_notes",
      "memory_profiles",
      "merge_authorizations",
      "merge_queue",
      "runs",
      "sessions",
      "task_acceptance",
      "task_deliveries",
      "task_worktrees",
      "tasks",
    ]);

    const journalMode = host.db.raw.prepare("PRAGMA journal_mode").get() as {
      journal_mode: string;
    };
    expect(journalMode.journal_mode.toLowerCase()).toBe("wal");

    const foreignKeys = host.db.raw.prepare("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    };
    expect(foreignKeys.foreign_keys).toBe(1);

    const task = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Check transport persistence",
      workspace,
    });
    const dispatched = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "key-transport-1",
      taskId: task.taskId,
      worker: "agy",
      role: "planner",
      workspace,
      prompt: "Analyze repo",
      mode: "read-only",
    });
    await host.waitForAllActive();

    const storedExec = host.db.getExecution(dispatched.dispatchId);
    expect(storedExec?.transport).toBe("mock");
  });

  it("enforces workspace containment, blocks '..' traversal, non-existent dirs, and symlink/junction escapes", async () => {
    const { host, workspace, outsideDir } = setupEnv();

    // Nested subdirectory inside allowed workspace should succeed
    const nested = path.join(workspace, "sub", "dir");
    fs.mkdirSync(nested, { recursive: true });
    const ok = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Nested ok",
      workspace: nested,
    });
    expect(ok.status).toBe("READY");

    // Case-insensitive match on Windows
    if (process.platform === "win32") {
      const upperNested = nested.toUpperCase();
      const okCase = await host.createTask({
        schemaVersion: SCHEMA_VERSION,
        goal: "Case insensitive on win32",
        workspace: upperNested,
      });
      expect(okCase.status).toBe("READY");
    }

    // Outside directory rejected
    await expectRpcError(
      host.createTask({
        schemaVersion: SCHEMA_VERSION,
        goal: "Outside",
        workspace: outsideDir,
      }),
      "WORKSPACE_NOT_ALLOWED",
    );

    // '..' traversal escaping root rejected
    const traversal = path.join(workspace, "..", "outside-ws");
    await expectRpcError(
      host.createTask({
        schemaVersion: SCHEMA_VERSION,
        goal: "Traversal",
        workspace: traversal,
      }),
      "WORKSPACE_NOT_ALLOWED",
    );

    // Non-existent path rejected
    await expectRpcError(
      host.createTask({
        schemaVersion: SCHEMA_VERSION,
        goal: "Missing",
        workspace: path.join(workspace, "does-not-exist"),
      }),
      "WORKSPACE_NOT_ALLOWED",
    );

    // Symlink / junction inside allowed workspace pointing outside rejected
    const escapeLink = path.join(workspace, "escape-link");
    fs.symlinkSync(
      outsideDir,
      escapeLink,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expectRpcError(
      host.createTask({
        schemaVersion: SCHEMA_VERSION,
        goal: "Symlink escape",
        workspace: escapeLink,
      }),
      "WORKSPACE_NOT_ALLOWED",
    );
  });

  it("upgrades a legacy execution table without a workspace column", () => {
    const db = new HostDatabase(":memory:");
    try {
      db.raw.exec("ALTER TABLE executions DROP COLUMN workspace");
      initializeHostSchema(db.raw);
      expect(db.listActiveWorkspaceWrites()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("serializes overlapping writes before consuming approvals and permits independent sessions", async () => {
    const { host, workspace } = setupEnv({
      codex: { delayMs: 800 },
      agy: { supportsResume: true, nativeSessionId: "resume-id" },
    });
    const schemaVersion = SCHEMA_VERSION;
    const child = path.join(workspace, "child");
    const sibling = path.join(workspace, "child-other");
    fs.mkdirSync(child);
    fs.mkdirSync(sibling);
    async function request(dir: string, key: string) {
      const { taskId } = await host.createTask({ schemaVersion, workspace: dir, goal: key });
      return { schemaVersion, taskId, workspace: dir, idempotencyKey: key,
        worker: "codex", role: "developer", mode: "workspace-write", prompt: key };
    }
    const prior = await host.dispatchTask({
      ...await request(child, "prior-read"), mode: "read-only", worker: "agy", role: "planner",
    });
    await host.waitForAllActive();
    const writes = [];
    for (const key of ["write-first", "write-second"]) {
      // The task can be created at the root but dispatched to a subdirectory.
      const params = { ...await request(workspace, key), workspace: child };
      const { approvalId, planVersion } = await host.requestApproval({
        schemaVersion, taskId: params.taskId, planContent: "Approved work",
      });
      await host.decideApproval({ schemaVersion, approvalId, decision: "APPROVED" });
      writes.push({ ...params, approvalId, planVersion });
    }
    const results = await Promise.allSettled(writes.map(params => host.dispatchTask(params)));
    const winner = results.find(result => result.status === "fulfilled")!.value;
    const loser = results.findIndex(result => result.status === "rejected");
    expect(results[loser]).toMatchObject({ reason: { errorCode: "WORKSPACE_WRITE_CONFLICT" } });
    expect(host.db.getApproval(writes[loser]!.approvalId)?.status).toBe("APPROVED");
    const conflict = await expectRpcError(
      host.dispatchTask(await request(workspace, "parent-write")), "WORKSPACE_WRITE_CONFLICT",
    );
    for (const part of [winner.taskId, winner.dispatchId, "codex", child, "/cancel", "read-only"]) {
      expect(conflict.message).toContain(part);
    }
    await expectRpcError(host.messageWorker({
      schemaVersion, taskId: prior.taskId, sessionId: prior.sessionId, mode: "workspace-write",
      prompt: "Resume", idempotencyKey: "resume-write",
    }), "WORKSPACE_WRITE_CONFLICT");
    const read = await host.dispatchTask({ ...await request(child, "parallel-read"), mode: "read-only" });
    expect(read.sessionId).not.toBe(winner.sessionId);
    await host.dispatchTask(await request(sibling, "sibling-write"));
    expect(host.db.listActiveWorkspaceWrites()).toHaveLength(2);
  });

  it("enforces idempotencyKey deduplication and rejects concurrent dispatch on same task", async () => {
    let invocationCount = 0;
    const { host, workspace } = setupEnv({
      agy: {
        delayMs: 120,
        handler: async () => {
          invocationCount += 1;
          return { outputText: "plan output" };
        },
      },
    });

    const task = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Concurrency and idempotency",
      workspace,
    });

    const first = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "idem-key-1",
      taskId: task.taskId,
      worker: "agy",
      role: "planner",
      workspace,
      prompt: "Draft plan",
      mode: "read-only",
    });
    expect(first.idempotentHit).toBe(false);

    // Same idempotencyKey returns existing dispatch without spawning a second run
    const duplicate = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "idem-key-1",
      taskId: task.taskId,
      worker: "agy",
      role: "planner",
      workspace,
      prompt: "Draft plan",
      mode: "read-only",
    });
    expect(duplicate.idempotentHit).toBe(true);
    expect(duplicate.dispatchId).toBe(first.dispatchId);

    // Different idempotencyKey while first execution is active -> TASK_ALREADY_RUNNING
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "idem-key-2",
        taskId: task.taskId,
        worker: "agy",
        role: "planner",
        workspace,
        prompt: "Second concurrent run",
        mode: "read-only",
      }),
      "TASK_ALREADY_RUNNING",
    );

    // Reusing idempotencyKey for different worker -> DUPLICATE_DISPATCH
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "idem-key-1",
        taskId: task.taskId,
        worker: "claude",
        role: "reviewer",
        workspace,
        prompt: "Conflicting worker",
        mode: "read-only",
      }),
      "DUPLICATE_DISPATCH",
    );

    await host.waitForAllActive();
    expect(invocationCount).toBe(1);
  });

  it("freezes immutable plans and enforces approval gate (missing, pending, mismatch, expired, consumed)", async () => {
    const { host, zimoHome, workspace } = setupEnv();

    const taskA = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Implement feature with plan approval",
      workspace,
    });
    const taskB = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Other task",
      workspace,
    });

    // requireApproval: true on write even when planVersion == 0 -> APPROVAL_REQUIRED
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-no-plan-req",
        taskId: taskA.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Edit files",
        mode: "workspace-write",
        requireApproval: true,
      }),
      "APPROVAL_REQUIRED",
    );

    // Freeze plan v1
    const planContentV1 = "# Plan v1\n\n1. Add helper\n2. Add tests\n";
    const apr1 = await host.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId: taskA.taskId,
      planContent: planContentV1,
      summary: "Initial plan",
    });

    expect(apr1.planVersion).toBe(1);
    expect(apr1.taskStatus).toBe("WAITING_USER");
    expect(fs.existsSync(apr1.planPath)).toBe(true);
    expect(apr1.planPath).toContain(path.join(taskA.runId, taskA.taskId, "plan-v1.md"));
    const expectedSha = crypto
      .createHash("sha256")
      .update(planContentV1, "utf8")
      .digest("hex");
    expect(apr1.sha256).toBe(expectedSha);

    // Write without approvalId -> APPROVAL_REQUIRED
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-missing-apr",
        taskId: taskA.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Implement v1",
        mode: "workspace-write",
      }),
      "APPROVAL_REQUIRED",
    );

    // Write with PENDING approvalId -> APPROVAL_REQUIRED
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-pending-apr",
        taskId: taskA.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Implement v1",
        mode: "workspace-write",
        approvalId: apr1.approvalId,
      }),
      "APPROVAL_REQUIRED",
    );

    // Reject v1 with nextTaskStatus: READY to revise plan
    const rejected = await host.decideApproval({
      schemaVersion: SCHEMA_VERSION,
      approvalId: apr1.approvalId,
      decision: "REJECTED",
      comment: "Need edge-case tests",
      nextTaskStatus: "READY",
    });
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.taskStatus).toBe("READY");

    // Rejected approval cannot authorize write -> APPROVAL_MISMATCH
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-rejected-apr",
        taskId: taskA.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Implement rejected v1",
        mode: "workspace-write",
        approvalId: apr1.approvalId,
      }),
      "APPROVAL_MISMATCH",
    );

    // Expired approval test (short expiry)
    const aprExpired = await host.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId: taskB.taskId,
      planContent: "# Ephemeral plan\n",
      expiresInMs: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await expectRpcError(
      host.decideApproval({
        schemaVersion: SCHEMA_VERSION,
        approvalId: aprExpired.approvalId,
        decision: "APPROVED",
      }),
      "APPROVAL_MISMATCH",
    );

    // Freeze plan v2 for taskA (plan-v1.md remains untouched!)
    const planContentV2 = "# Plan v2\n\n1. Add helper\n2. Add edge-case tests\n";
    const apr2 = await host.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId: taskA.taskId,
      planContent: planContentV2,
      summary: "Revised plan with edge-case tests",
    });
    expect(apr2.planVersion).toBe(2);
    expect(fs.readFileSync(apr1.planPath, "utf8")).toBe(planContentV1);
    expect(fs.readFileSync(apr2.planPath, "utf8")).toBe(planContentV2);

    // Approve v2
    const approved = await host.decideApproval({
      schemaVersion: SCHEMA_VERSION,
      approvalId: apr2.approvalId,
      taskId: taskA.taskId,
      planVersion: 2,
      decision: "APPROVED",
      decidedBy: "tester",
      comment: "Looks great",
    });
    expect(approved.status).toBe("APPROVED");
    expect(approved.taskStatus).toBe("READY");

    // Wrong planVersion in dispatch -> APPROVAL_MISMATCH
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-wrong-plan-ver",
        taskId: taskA.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Implement v2",
        mode: "workspace-write",
        approvalId: apr2.approvalId,
        planVersion: 1,
      }),
      "APPROVAL_MISMATCH",
    );

    // Wrong taskId using taskA's approval -> APPROVAL_MISMATCH
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-wrong-task",
        taskId: taskB.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Steal approval",
        mode: "workspace-write",
        approvalId: apr2.approvalId,
      }),
      "APPROVAL_MISMATCH",
    );

    // Valid write dispatch with approved apr2 succeeds and transitions task to REVIEW
    const dispatched = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "write-valid-v2",
      taskId: taskA.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "Implement v2",
      mode: "workspace-write",
      approvalId: apr2.approvalId,
      planVersion: 2,
    });
    await host.waitForAllActive();

    const queried = await host.queryTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: taskA.taskId,
    });
    expect(queried.task?.status).toBe("REVIEW");
    expect(queried.latestApproval?.status).toBe("CONSUMED");

    // Reusing consumed approval for a second write dispatch -> APPROVAL_MISMATCH
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "write-replay-consumed",
        taskId: taskA.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Replay consumed approval",
        mode: "workspace-write",
        approvalId: apr2.approvalId,
        planVersion: 2,
      }),
      "APPROVAL_MISMATCH",
    );

    const traceEvents = readTraceFile(zimoHome, taskA.runId);
    const eventTypes = traceEvents.map((e) => e.eventType);
    expect(eventTypes).toContain("plan.versioned");
    expect(eventTypes).toContain("approval.requested");
    expect(eventTypes).toContain("approval.decided");
    expect(eventTypes).toContain("worker.finished");
    expect(dispatched.attempt).toBe(1);
  });

  it("reconciles leftover STARTING/RUNNING executions to UNKNOWN on restart without auto-redispatch", async () => {
    const rootDir = makeTempDir("zimo-host-restart-");
    cleanupDirs.push(rootDir);
    const zimoHome = path.join(rootDir, "zimo-home");
    const workspace = path.join(rootDir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    // Seed a database with leftover STARTING and RUNNING executions (simulating crash)
    const db = new HostDatabase(path.join(zimoHome, "state.sqlite"));
    const now = new Date().toISOString();
    db.insertRun({
      runId: "run_crash",
      goal: "Crash test",
      workspace: fs.realpathSync(workspace),
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    db.insertTask({
      taskId: "task_crash",
      runId: "run_crash",
      parentTaskId: null,
      goal: "Crash test",
      constraints: [],
      acceptance: [],
      workspace: fs.realpathSync(workspace),
      planVersion: 0,
      status: "RUNNING",
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    db.insertSession({
      sessionId: "sess_crash",
      taskId: "task_crash",
      worker: "codex",
      nativeSessionId: null,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    db.insertExecution({
      dispatchId: "disp_running",
      taskId: "task_crash",
      sessionId: "sess_crash",
      attempt: 1,
      worker: "codex",
      transport: "acp",
      role: "developer",
      mode: "workspace-write",
      planVersion: null,
      approvalId: null,
      idempotencyKey: "idem-crash-1",
      pid: 43210,
      status: "RUNNING",
      exitCode: null,
      outcome: null,
      outputArtifactId: null,
      usage: null,
      errorMessage: null,
      startedAt: now,
      endedAt: null,
    });
    db.insertExecution({
      dispatchId: "disp_starting",
      taskId: "task_crash",
      sessionId: "sess_crash",
      attempt: 2,
      worker: "agy",
      transport: "native-cli",
      role: "planner",
      mode: "read-only",
      planVersion: null,
      approvalId: null,
      idempotencyKey: "idem-crash-2",
      pid: null,
      status: "STARTING",
      exitCode: null,
      outcome: null,
      outputArtifactId: null,
      usage: null,
      errorMessage: null,
      startedAt: now,
      endedAt: null,
    });
    db.close();

    let dispatchCallsAfterRestart = 0;
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async () => {
            dispatchCallsAfterRestart += 1;
          },
        },
        agy: {
          handler: async () => {
            dispatchCallsAfterRestart += 1;
          },
        },
      }),
    });
    activeServices.push(host);

    const exec1 = host.db.getExecution("disp_running");
    const exec2 = host.db.getExecution("disp_starting");
    expect(exec1?.status).toBe("UNKNOWN");
    expect(exec1?.errorMessage).toBe("host_restarted_before_completion");
    expect(exec1?.endedAt).not.toBeNull();
    expect(exec2?.status).toBe("UNKNOWN");
    expect(exec2?.errorMessage).toBe("host_restarted_before_completion");
    expect(exec2?.endedAt).not.toBeNull();

    const task = host.db.getTask("task_crash");
    expect(task?.status).toBe("UNKNOWN");
    expect(dispatchCallsAfterRestart).toBe(0);

    const events = readTraceFile(zimoHome, "run_crash");
    const errorEvents = events.filter((e) => e.eventType === "error");
    expect(errorEvents).toHaveLength(2);
    expect(errorEvents.every((e) => e.status === "UNKNOWN")).toBe(true);
  });

  it("flushes progress exactly once before terminal events across chunk and shutdown boundaries", async () => {
    for (const size of [1, 511, 512, 513, 4095, 4096, 4097]) {
      const chunks = ["start", "文".repeat(size), "end"];
      const { host, zimoHome, workspace } = setupEnv({
        grok: { shouldTimeout: true, progressChunks: chunks },
      });
      const schemaVersion = SCHEMA_VERSION;
      const { taskId, runId } = await host.createTask({ schemaVersion, goal: "flush", workspace });
      const { dispatchId } = await host.dispatchTask({
        schemaVersion, taskId, workspace, worker: "grok", role: "researcher", mode: "read-only",
        prompt: "flush", idempotencyKey: "flush",
      });
      if (size % 2) await host.cancelTask({ schemaVersion, taskId, dispatchId });
      await host.close();
      const events = readTraceFile(zimoHome, runId).filter(e => e.dispatchId === dispatchId);
      const finished = events.filter(e => e.eventType === "worker.finished");
      expect(finished).toHaveLength(1);
      expect(finished[0]?.status).toBe("CANCELLED");
      const progress = events.filter(e => e.eventType === "worker.progress" && e.source === "worker");
      expect(progress.map(e => e.payload?.chunk).join("")).toBe(chunks.join(""));
      expect(events.indexOf(progress.at(-1)!)).toBeLessThan(events.indexOf(finished[0]!));
    }
  });

  it("prioritizes timeout over cancellation and emits a single terminal event", async () => {
    for (const timedOut of [false, true]) for (const cancelled of [false, true]) {
      const { host, workspace, zimoHome } = setupEnv({
        grok: { handler: async () => ({ timedOut, cancelled }) },
      });
      const schemaVersion = SCHEMA_VERSION;
      const { runId, taskId } = await host.createTask({ schemaVersion, workspace, goal: "race" });
      const { dispatchId } = await host.dispatchTask({
        schemaVersion, taskId, workspace, idempotencyKey: "race", prompt: "run",
        worker: "grok", role: "researcher", mode: "read-only",
      });
      await host.waitForAllActive();
      const expected = timedOut ? "FAILED" : cancelled ? "CANCELLED" : "SUCCEEDED";
      const events = readTraceFile(zimoHome, runId).filter(e => e.eventType === "worker.finished");
      expect(events.map(e => e.status)).toEqual([expected]);
      expect(host.db.getExecution(dispatchId)?.status).toBe(expected);
    }
  });

  it("handles execution timeout and explicit cancel_task cleanly", async () => {
    const { host, zimoHome, workspace } = setupEnv({
      grok: {
        shouldTimeout: true,
      },
      claude: {
        delayMs: 5_000,
      },
    });

    // 1. Timeout path
    const timeoutTask = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Timeout test",
      workspace,
    });
    const timedOutDispatch = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "timeout-key",
      taskId: timeoutTask.taskId,
      worker: "grok",
      role: "researcher",
      workspace,
      prompt: "Hang forever",
      mode: "read-only",
      timeoutMs: 60,
    });
    await host.waitForAllActive();

    const timeoutResult = await host.readResult({
      schemaVersion: SCHEMA_VERSION,
      dispatchId: timedOutDispatch.dispatchId,
    });
    expect(timeoutResult.status).toBe("FAILED");
    expect(timeoutResult.errorMessage).toBe("EXECUTION_TIMEOUT");

    const timeoutTrace = readTraceFile(zimoHome, timeoutTask.runId);
    expect(timeoutTrace.some((e) => e.eventType === "error")).toBe(true);

    // 2. Cancellation path
    const cancelTask = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Cancel test",
      workspace,
    });
    const running = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cancel-key",
      taskId: cancelTask.taskId,
      worker: "claude",
      role: "reviewer",
      workspace,
      prompt: "Slow review",
      mode: "read-only",
      timeoutMs: 10_000,
    });

    const cancelRes = await host.cancelTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: cancelTask.taskId,
      dispatchId: running.dispatchId,
      gracePeriodMs: 100,
      reason: "user_cancelled",
    });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.status).toBe("CANCELLED");
    expect(cancelRes.taskStatus).toBe("CANCELLED");

    const cancelledResult = await host.readResult({
      schemaVersion: SCHEMA_VERSION,
      dispatchId: running.dispatchId,
    });
    expect(cancelledResult.status).toBe("CANCELLED");
  });

  it("supports message_worker when nativeSessionId + resume exist, and rejects otherwise with UNSUPPORTED_CAPABILITY", async () => {
    const { host, workspace } = setupEnv({
      agy: {
        supportsResume: true,
        nativeSessionId: "agy-native-123",
        outputText: "resumed ok",
      },
      grok: {
        supportsResume: false,
        nativeSessionId: "grok-native-999",
      },
      claude: {
        supportsResume: true,
        nativeSessionId: null,
      },
    });

    const task = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Resume test",
      workspace,
    });

    // Resumable worker (agy)
    const first = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "resume-first",
      taskId: task.taskId,
      worker: "agy",
      role: "planner",
      workspace,
      prompt: "Initial turn",
      mode: "read-only",
    });
    await host.waitForAllActive();

    const resumed = await host.messageWorker({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "resume-second",
      taskId: task.taskId,
      sessionId: first.sessionId,
      prompt: "Follow-up turn",
    });
    expect(resumed.nativeSessionId).toBe("agy-native-123");
    expect(resumed.attempt).toBe(2);
    await host.waitForAllActive();

    // Adapter without resume (grok) -> UNSUPPORTED_CAPABILITY
    const grokRun = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "no-resume-grok",
      taskId: task.taskId,
      worker: "grok",
      role: "researcher",
      workspace,
      prompt: "Search",
      mode: "read-only",
    });
    await host.waitForAllActive();

    await expectRpcError(
      host.messageWorker({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "no-resume-grok-2",
        taskId: task.taskId,
        sessionId: grokRun.sessionId,
        prompt: "Continue",
      }),
      "UNSUPPORTED_CAPABILITY",
    );

    // Session with nativeSessionId === null (claude) -> UNSUPPORTED_CAPABILITY
    const claudeRun = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "no-native-claude",
      taskId: task.taskId,
      worker: "claude",
      role: "reviewer",
      workspace,
      prompt: "Review",
      mode: "read-only",
    });
    await host.waitForAllActive();

    await expectRpcError(
      host.messageWorker({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "no-native-claude-2",
        taskId: task.taskId,
        sessionId: claudeRun.sessionId,
        prompt: "Continue",
      }),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  it("appends before notification, recreates missing trace directories and propagates other errors", async () => {
    const { host, workspace, zimoHome } = setupEnv();
    const { runId } = await host.createTask({ schemaVersion: SCHEMA_VERSION, workspace, goal: "trace" });
    const file = host.traceWriter.getTraceFilePath(runId);
    const snapshots: string[][] = [];
    const off = host.traceWriter.subscribe(() => {
      snapshots.push(readTraceFile(zimoHome, runId).map(e => e.eventId));
    });
    const marker = "sensitive-fixture";
    const emit = () => host.traceWriter.emit({ runId, eventType: "error", payload: { token: marker } });
    const mkdir = vi.spyOn(fs, "mkdirSync");
    try {
      const before = readTraceFile(zimoHome, runId).map(e => e.eventId);
      const first = emit(), second = emit();
      expect(snapshots).toEqual([[...before, first.eventId], [...before, first.eventId, second.eventId]]);
      expect(mkdir).not.toHaveBeenCalledWith(path.dirname(file), expect.anything());
      const backup = path.dirname(file) + "-old";
      fs.renameSync(path.dirname(file), backup);
      const third = emit();
      expect(snapshots[2]).toEqual([third.eventId]);
      expect(fs.readFileSync(file, "utf8")).not.toContain(marker);
      const failure = Object.assign(new Error("trace denied"), { code: "EACCES" });
      vi.spyOn(fs, "appendFileSync").mockImplementationOnce(() => { throw failure; });
      expect(emit).toThrow(failure);
      expect(snapshots).toHaveLength(3);
    } finally {
      off();
      vi.restoreAllMocks();
    }
  });

  it("writes redacted trace.jsonl and preserves honest null usage + all artifact refs in read_result", async () => {
    const { host, zimoHome, workspace } = setupEnv({
      codex: {
        progressChunks: [
          "Working with Authorization: Bearer secret_token_1234567890 and key sk-proj-abcdefghijklmnopqrstuv",
        ],
        usage: createUnavailableUsage("cli_subscription_usage_not_exposed"),
        handler: async (req) => {
          fs.writeFileSync(
            path.join(req.artifactDir, "diff.patch"),
            "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
          );
          fs.writeFileSync(
            path.join(req.artifactDir, "test-result.json"),
            JSON.stringify({ passed: 3, failed: 0 }),
          );
          return {
            outputText: "Implemented changes cleanly",
            stdout: "stdout line",
            stderr: "",
          };
        },
      },
    });

    const task = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Verify trace redaction and honest usage",
      workspace,
    });

    const dispatched = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "trace-usage-1",
      taskId: task.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "Write code",
      mode: "workspace-write",
    });
    await host.waitForAllActive();

    const result = await host.readResult({
      schemaVersion: SCHEMA_VERSION,
      dispatchId: dispatched.dispatchId,
    });

    expect(result.outputText).toBe("Implemented changes cleanly");
    expect(result.stdoutRef).not.toBeNull();
    expect(result.stderrRef).not.toBeNull();
    expect(result.outputRef).not.toBeNull();
    expect(result.diffRef).not.toBeNull();
    expect(result.testResultRef).not.toBeNull();

    // Honest null usage: NEVER coerced to 0
    expect(result.usage.inputTokens).toBeNull();
    expect(result.usage.outputTokens).toBeNull();
    expect(result.usage.cacheTokens).toBeNull();
    expect(result.usage.costUsd).toBeNull();
    expect(result.usage.source).toBe("unavailable");
    expect(result.usage.reason).toBe("cli_subscription_usage_not_exposed");

    // Trace file redaction check
    const rawTraceText = fs.readFileSync(
      path.join(zimoHome, "logs", task.runId, "trace.jsonl"),
      "utf8",
    );
    expect(rawTraceText).not.toContain("secret_token_1234567890");
    expect(rawTraceText).not.toContain("sk-proj-abcdefghijklmnopqrstuv");
    expect(rawTraceText).toContain("[REDACTED]");

    const traceEvents = readTraceFile(zimoHome, task.runId);
    const finished = traceEvents.find((e) => e.eventType === "worker.finished");
    expect(finished?.usage?.inputTokens).toBeNull();
    expect(finished?.usage?.costUsd).toBeNull();
  });

  it("rejects unavailable worker with WORKER_UNAVAILABLE", async () => {
    const rootDir = makeTempDir("zimo-host-unavail-");
    cleanupDirs.push(rootDir);
    const zimoHome = path.join(rootDir, "zimo-home");
    const workspace = path.join(rootDir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: [
        new MockWorkerAdapter({
          name: "grok",
          available: false,
          authStatus: "unauthenticated",
          reason: "not logged in",
        }),
      ],
    });
    activeServices.push(host);

    const workers = await host.listWorkers({ schemaVersion: SCHEMA_VERSION });
    expect(workers.workers).toHaveLength(1);
    expect(workers.workers[0]?.available).toBe(false);

    const task = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Unavailable worker check",
      workspace,
    });
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "unavail-1",
        taskId: task.taskId,
        worker: "grok",
        role: "researcher",
        workspace,
        prompt: "Research",
        mode: "read-only",
      }),
      "WORKER_UNAVAILABLE",
    );
  });

  it("executes independent dispatches concurrently and probes workers in parallel while preserving order", async () => {
    const rootDir = makeTempDir("zimo-host-parallel-");
    cleanupDirs.push(rootDir);
    const zimoHome = path.join(rootDir, "zimo-home");
    const workspace = path.join(rootDir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters({
        codex: { delayMs: 260, outputText: "codex done" },
        grok: { delayMs: 260, outputText: "grok done" },
      }),
    });
    activeServices.push(host);

    const listed = await host.listWorkers({ schemaVersion: SCHEMA_VERSION });
    expect(listed.workers.map((w) => w.name)).toEqual([
      "agy",
      "codex",
      "claude",
      "grok",
    ]);

    const t1 = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Parallel codex",
      workspace,
    });
    const t2 = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      runId: t1.runId,
      goal: "Parallel grok",
      workspace,
    });

    const start = Date.now();
    await Promise.all([
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "par-host-1",
        taskId: t1.taskId,
        worker: "codex",
        role: "researcher",
        workspace,
        prompt: "Task 1",
        mode: "read-only",
      }),
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "par-host-2",
        taskId: t2.taskId,
        worker: "grok",
        role: "researcher",
        workspace,
        prompt: "Task 2",
        mode: "read-only",
      }),
    ]);
    await host.waitForAllActive();
    const wallClockMs = Date.now() - start;

    const r1 = await host.readResult({
      schemaVersion: SCHEMA_VERSION,
      taskId: t1.taskId,
    });
    const r2 = await host.readResult({
      schemaVersion: SCHEMA_VERSION,
      taskId: t2.taskId,
    });
    expect(r1.status).toBe("SUCCEEDED");
    expect(r2.status).toBe("SUCCEEDED");
    expect(wallClockMs).toBeLessThan(460);
    expect(host.db.getExecution(r1.dispatchId)?.hostPid).toBe(process.pid);
  });

  it("does not reconcile in-flight executions owned by another live host PID", async () => {
    const rootDir = makeTempDir("zimo-host-livepid-");
    cleanupDirs.push(rootDir);
    const zimoHome = path.join(rootDir, "zimo-home");
    const workspace = path.join(rootDir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const liveOtherHost = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      const otherPid = liveOtherHost.pid!;
      const db = new HostDatabase(path.join(zimoHome, "state.sqlite"));
      const now = new Date().toISOString();
      db.insertRun({
        runId: "run_livepid",
        goal: "Live PID isolation",
        workspace: fs.realpathSync(workspace),
        status: "ACTIVE",
        createdAt: now,
        updatedAt: now,
      });
      db.insertTask({
        taskId: "task_live",
        runId: "run_livepid",
        parentTaskId: null,
        goal: "Live host task",
        constraints: [],
        acceptance: [],
        workspace: fs.realpathSync(workspace),
        planVersion: 0,
        status: "RUNNING",
        version: 1,
        createdAt: now,
        updatedAt: now,
      });
      db.insertTask({
        taskId: "task_dead",
        runId: "run_livepid",
        parentTaskId: null,
        goal: "Dead host task",
        constraints: [],
        acceptance: [],
        workspace: fs.realpathSync(workspace),
        planVersion: 0,
        status: "RUNNING",
        version: 1,
        createdAt: now,
        updatedAt: now,
      });
      db.insertExecution({
        dispatchId: "disp_other_live",
        taskId: "task_live",
        sessionId: null,
        attempt: 1,
        worker: "codex",
        transport: "acp",
        role: "researcher",
        mode: "read-only",
        planVersion: null,
        approvalId: null,
        idempotencyKey: "livepid-1",
        pid: null,
        hostPid: otherPid,
        status: "RUNNING",
        exitCode: null,
        outcome: null,
        outputArtifactId: null,
        usage: null,
        errorMessage: null,
        startedAt: now,
        endedAt: null,
      });
      db.insertExecution({
        dispatchId: "disp_dead",
        taskId: "task_dead",
        sessionId: null,
        attempt: 1,
        worker: "grok",
        transport: "acp",
        role: "researcher",
        mode: "read-only",
        planVersion: null,
        approvalId: null,
        idempotencyKey: "livepid-2",
        pid: null,
        hostPid: 99999999,
        status: "RUNNING",
        exitCode: null,
        outcome: null,
        outputArtifactId: null,
        usage: null,
        errorMessage: null,
        startedAt: now,
        endedAt: null,
      });
      db.close();

      const host = createHostService({
        zimoHome,
        allowedWorkspaces: [workspace],
        adapters: createMockWorkerAdapters(),
      });
      activeServices.push(host);

      expect(host.db.getExecution("disp_other_live")?.status).toBe("RUNNING");
      expect(host.db.getTask("task_live")?.status).toBe("RUNNING");
      expect(host.db.getExecution("disp_dead")?.status).toBe("UNKNOWN");
      expect(host.db.getTask("task_dead")?.status).toBe("UNKNOWN");
    } finally {
      try {
        liveOtherHost.kill();
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  it("enforces strict 1-layer delegation and preserves verbatim originalPrompt in handoffs (P1-1)", async () => {
    const zimoHome = makeTempDir("zimo-home-p1-1-");
    const workspace = makeTempDir("zimo-ws-p1-1-");
    const seenPrompts: string[] = [];
    const adapters = createMockWorkerAdapters().map((adapter) => {
      if (adapter.name !== "codex") {
        return adapter;
      }
      return {
        name: adapter.name,
        defaultRoles: adapter.defaultRoles,
        transport: adapter.transport,
        probe: () => adapter.probe(),
        dispatch: async (req: Parameters<typeof adapter.dispatch>[0], hooks: Parameters<typeof adapter.dispatch>[1]) => {
          seenPrompts.push(req.prompt);
          return adapter.dispatch(req, hooks);
        },
        ...(adapter.resume
          ? { resume: adapter.resume.bind(adapter) }
          : {}),
        cancel: (handle: Parameters<typeof adapter.cancel>[0], gracePeriodMs?: number) =>
          adapter.cancel(handle, gracePeriodMs),
      };
    });
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters,
    });
    activeServices.push(host);

    const verbatim = "Please keep exact error code ERR_EXACT_42 and touch only math.ts";
    const root = await host.createTask({
      schemaVersion: 1,
      goal: "Root task",
      originalPrompt: verbatim,
      workspace,
    });
    const child = await host.createTask({
      schemaVersion: 1,
      runId: root.runId,
      parentTaskId: root.taskId,
      goal: "Implement math fix",
      workspace,
    });
    expect(host.db.getTask(child.taskId)?.originalPrompt).toBe(verbatim);

    await expectRpcError(
      host.createTask({
        schemaVersion: 1,
        runId: root.runId,
        parentTaskId: child.taskId,
        goal: "Illegal depth-2 child",
        workspace,
      }),
      "INVALID_STATE_TRANSITION",
    );

    const disp = await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p1-1-handoff-1",
      taskId: child.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      mode: "read-only",
      handoff: {
        goal: "Condensed goal summary",
      },
    });
    await host.waitForAllActive();
    expect(disp.status).toBe("RUNNING");
    expect(seenPrompts[0]).toContain("Original User Request (verbatim):");
    expect(seenPrompts[0]).toContain(verbatim);
    expect(seenPrompts[0]).toContain("Condensed goal summary");
  });

  it("P0-C: rejects stale evidence and mismatched dispatches within one plan", async () => {
    const workspace = makeTempDir("zimo-evidence-ws-");
    const host = createHostService({
      zimoHome: makeTempDir("zimo-evidence-home-"),
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters(),
    });
    activeServices.push(host);
    const { taskId } = await host.createTask({ schemaVersion: 1, goal: "Fix", workspace });
    const execute = async (mode: "read-only" | "workspace-write") => {
      const { dispatchId } = await host.dispatchTask({
        schemaVersion: 1, taskId, workspace, mode, worker: "codex", role: "developer",
        idempotencyKey: mode, prompt: "check", requireApproval: false,
      });
      await host.waitForAllActive();
      return host.readResult({ schemaVersion: 1, dispatchId });
    };
    const before = await execute("read-only");
    const write = await execute("workspace-write");
    const result = await host.completeTask({
      schemaVersion: 1, taskId,
      checks: [
        { criterion: "old", passed: true, evidenceArtifactId: before.outputRef!.artifactId },
        { criterion: "mixed", passed: true, dispatchId: write.dispatchId, evidenceArtifactId: before.outputRef!.artifactId },
      ],
    });
    expect(result.failedCriteria).toEqual(["old", "mixed"]);
    expect(result.acceptanceResults[0]?.evidenceSummary).toContain("dispatch_stale");
    expect(result.acceptanceResults[1]?.evidenceSummary).toContain("artifact_dispatch_mismatch");
  });

  it("P0-C: requires verified per-criterion evidence for DONE, invalidates old evidence on new plan/write, and rolls up Run status", async () => {
    const zimoHome = makeTempDir("zimo-p0c-home-");
    const workspace = makeTempDir("zimo-p0c-ws-");
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters(),
    });
    activeServices.push(host);

    const t1 = await host.createTask({
      schemaVersion: 1,
      goal: "Implement feature",
      workspace,
      acceptance: ["unit tests pass", "typecheck passes"],
    });
    const t2 = await host.createTask({
      schemaVersion: 1,
      runId: t1.runId,
      goal: "Verify docs",
      workspace,
      acceptance: ["docs updated"],
    });

    const apr1 = await host.requestApproval({
      schemaVersion: 1,
      taskId: t1.taskId,
      planContent: "# Plan v1",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: apr1.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const d1 = await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p0c-write-1",
      taskId: t1.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "do work",
      mode: "workspace-write",
      approvalId: apr1.approvalId,
      planVersion: 1,
    });
    await host.waitForAllActive();
    const res1 = await host.readResult({ schemaVersion: 1, dispatchId: d1.dispatchId });
    expect((await host.queryTask({ schemaVersion: 1, taskId: t1.taskId })).task?.status).toBe("REVIEW");
    expect((await host.queryTask({ schemaVersion: 1, taskId: t1.taskId })).runStatus).toBe("ACTIVE");

    // Partial evidence -> stays REVIEW
    const partial = await host.completeTask({
      schemaVersion: 1,
      taskId: t1.taskId,
      checks: [
        {
          criterion: "unit tests pass",
          passed: true,
          evidenceArtifactId: res1.outputRef!.artifactId,
          dispatchId: d1.dispatchId,
          verifiedBy: "host",
        },
      ],
    });
    expect(partial.completed).toBe(false);
    expect(partial.taskStatus).toBe("REVIEW");
    expect(partial.missingCriteria).toEqual(["typecheck passes"]);

    const foreign = await host.completeTask({
      schemaVersion: 1,
      taskId: t2.taskId,
      checks: [{
        criterion: "docs updated", passed: true, verifiedBy: "host",
        evidenceArtifactId: res1.outputRef!.artifactId,
      }],
    });
    expect(foreign.failedCriteria).toEqual(["docs updated"]);

    // Tampered artifact hash -> rejected and recorded as failed
    const tamperedPath = res1.outputRef!.locator;
    const origContent = fs.readFileSync(tamperedPath, "utf8");
    fs.writeFileSync(tamperedPath, `${origContent}\nTAMPERED`, "utf8");
    const tampered = await host.completeTask({
      schemaVersion: 1,
      taskId: t1.taskId,
      checks: [
        {
          criterion: "typecheck passes",
          passed: true,
          evidenceArtifactId: res1.outputRef!.artifactId,
          verifiedBy: "host",
        },
      ],
    });
    expect(tampered.completed).toBe(false);
    expect(tampered.failedCriteria).toEqual(["unit tests pass", "typecheck passes"]);
    fs.writeFileSync(tamperedPath, origContent, "utf8");

    // Publishing plan v2 while in REVIEW invalidates v1 acceptance evidence.
    const apr2 = await host.requestApproval({
      schemaVersion: 1,
      taskId: t1.taskId,
      planContent: "# Plan v2",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: apr2.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const staleComplete = await host.completeTask({
      schemaVersion: 1,
      taskId: t1.taskId,
      checks: [],
    });
    expect(staleComplete.completed).toBe(false);
    expect(staleComplete.missingCriteria).toEqual(["unit tests pass", "typecheck passes"]);

    const replay = await host.completeTask({
      schemaVersion: 1,
      taskId: t1.taskId,
      checks: [
        {
          criterion: "unit tests pass",
          passed: true,
          evidenceArtifactId: res1.outputRef!.artifactId,
          verifiedBy: "host",
        },
        {
          criterion: "typecheck passes",
          passed: true,
          dispatchId: d1.dispatchId,
          verifiedBy: "host",
        },
      ],
    });
    expect(replay.failedCriteria).toEqual(["unit tests pass", "typecheck passes"]);

    const d2 = await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p0c-write-2",
      taskId: t1.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "implement v2",
      mode: "workspace-write",
      approvalId: apr2.approvalId,
      planVersion: 2,
    });
    await host.waitForAllActive();
    const done1 = await host.completeTask({
      schemaVersion: 1,
      taskId: t1.taskId,
      checks: [
        { criterion: "unit tests pass", passed: true, dispatchId: d2.dispatchId, verifiedBy: "host" },
        { criterion: "typecheck passes", passed: true, evidenceSummary: "tsc --noEmit exit 0", verifiedBy: "host" },
      ],
    });
    expect(done1.completed).toBe(true);
    expect(done1.taskStatus).toBe("DONE");
    expect(done1.runStatus).toBe("ACTIVE");

    // Verify t2 -> Run becomes COMPLETED.
    const done2 = await host.completeTask({
      schemaVersion: 1,
      taskId: t2.taskId,
      checks: [
        { criterion: "docs updated", passed: true, evidenceSummary: "README updated", verifiedBy: "host" },
      ],
    });
    expect(done2.completed).toBe(true);
    expect(done2.runStatus).toBe("COMPLETED");

    // Adding a failed task flips Run back to ACTIVE, then FAILED once cancelled/rejected.
    const t3 = await host.createTask({
      schemaVersion: 1,
      runId: t1.runId,
      goal: "Blocked task",
      workspace,
    });
    expect(host.db.getRun(t1.runId)?.status).toBe("ACTIVE");
    const apr3 = await host.requestApproval({
      schemaVersion: 1,
      taskId: t3.taskId,
      planContent: "# Rejected plan",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: apr3.approvalId,
      decision: "REJECTED",
      decidedBy: "cli-user",
    });
    expect(host.db.getTask(t3.taskId)?.stopReason).toBe("approval_rejected");
    expect(host.db.getRun(t1.runId)?.status).toBe("FAILED");
  });

  it("P0-D: enforces approval workspace/action/hash scope and stops on budget/no-progress without consuming approval", async () => {
    const zimoHome = makeTempDir("zimo-p0d-home-");
    const wsA = makeTempDir("zimo-p0d-wsa-");
    const wsB = makeTempDir("zimo-p0d-wsb-");
    const failingAdapters = createMockWorkerAdapters({
      codex: {
        handler: async (req) => ({
          dispatchId: req.dispatchId,
          worker: "codex",
          transport: "mock",
          status: "FAILED",
          nativeSessionId: null,
          stdout: "",
          stderr: "mock failure",
          outputText: "",
          outcome: "failed",
          usage: {
            inputTokens: null,
            outputTokens: null,
            cacheTokens: null,
            costUsd: null,
            source: "unavailable",
            reason: "mock_failure",
          },
          exitCode: 1,
          timedOut: false,
          cancelled: false,
          durationMs: 5,
          errorMessage: "mock failure",
        }),
      },
    });
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [wsA, wsB],
      adapters: failingAdapters,
    });
    activeServices.push(host);

    // 1. Action scope mismatch ("review_only" cannot authorize workspace-write).
    const tScope = await host.createTask({
      schemaVersion: 1,
      goal: "Scope test",
      workspace: wsA,
    });
    const aprReviewOnly = await host.requestApproval({
      schemaVersion: 1,
      taskId: tScope.taskId,
      planContent: "# Review only",
      action: "review_only",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: aprReviewOnly.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "p0d-wrong-action",
        taskId: tScope.taskId,
        worker: "codex",
        role: "developer",
        workspace: wsA,
        prompt: "write",
        mode: "workspace-write",
        approvalId: aprReviewOnly.approvalId,
        planVersion: 1,
      }),
      "APPROVAL_MISMATCH",
    );

    // 2. Workspace scope mismatch + plan artifact tamper check.
    const aprWrite = await host.requestApproval({
      schemaVersion: 1,
      taskId: tScope.taskId,
      planContent: "# Legit plan v2",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: aprWrite.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "p0d-wrong-ws",
        taskId: tScope.taskId,
        worker: "codex",
        role: "developer",
        workspace: wsB,
        prompt: "write wrong repo",
        mode: "workspace-write",
        approvalId: aprWrite.approvalId,
        planVersion: 2,
      }),
      "APPROVAL_MISMATCH",
    );
    const origPlan = fs.readFileSync(aprWrite.planPath, "utf8");
    fs.writeFileSync(aprWrite.planPath, "# TAMPERED", "utf8");
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "p0d-tampered-plan",
        taskId: tScope.taskId,
        worker: "codex",
        role: "developer",
        workspace: wsA,
        prompt: "write tampered",
        mode: "workspace-write",
        approvalId: aprWrite.approvalId,
        planVersion: 2,
      }),
      "APPROVAL_MISMATCH",
    );
    fs.writeFileSync(aprWrite.planPath, origPlan, "utf8");

    // 3. Budget stop: maxAttempts + no-progress block dispatch WITHOUT consuming approval.
    const tBudget = await host.createTask({
      schemaVersion: 1,
      goal: "Budgeted task",
      workspace: wsA,
      budget: { maxAttempts: 2, maxConsecutiveNoProgress: 2 },
    });
    const aprBudget = await host.requestApproval({
      schemaVersion: 1,
      taskId: tBudget.taskId,
      planContent: "# Retry plan",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: aprBudget.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p0d-fail-1",
      taskId: tBudget.taskId,
      worker: "codex",
      role: "developer",
      workspace: wsA,
      prompt: "try 1",
      mode: "read-only",
    });
    await host.waitForAllActive();
    await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p0d-fail-2",
      taskId: tBudget.taskId,
      worker: "codex",
      role: "developer",
      workspace: wsA,
      prompt: "try 2",
      mode: "read-only",
    });
    await host.waitForAllActive();
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "p0d-over-budget",
        taskId: tBudget.taskId,
        worker: "codex",
        role: "developer",
        workspace: wsA,
        prompt: "try 3",
        mode: "workspace-write",
        approvalId: aprBudget.approvalId,
        planVersion: 1,
      }),
      "INVALID_STATE_TRANSITION",
    );
    const afterBudget = await host.queryTask({ schemaVersion: 1, taskId: tBudget.taskId });
    expect(afterBudget.task?.status).toBe("FAILED");
    expect(afterBudget.task?.stopReason).toBe("budget_exceeded:max_attempts");
    expect(afterBudget.latestApproval?.status).toBe("APPROVED");
    expect(afterBudget.budgetUsage?.attempts).toBe(2);
    expect(afterBudget.budgetUsage?.consecutiveNoProgress).toBe(2);
  });

  it("P0-D: stops on maxDurationMs and maxCostUsd budgets without consuming pending approvals", async () => {
    const zimoHome = makeTempDir("zimo-p0d-dc-home-");
    const workspace = makeTempDir("zimo-p0d-dc-ws-");
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            await new Promise((r) => setTimeout(r, 40));
            return {
              dispatchId: req.dispatchId,
              worker: "codex",
              transport: "mock",
              status: "SUCCEEDED",
              nativeSessionId: null,
              stdout: "ok",
              stderr: "",
              outputText: "ok",
              outcome: "completed",
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                cacheTokens: null,
                costUsd: 0.25,
                source: "worker_cli",
                reason: null,
              },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 40,
              errorMessage: null,
            };
          },
        },
      }),
    });
    activeServices.push(host);

    // maxCostUsd check
    const tCost = await host.createTask({
      schemaVersion: 1,
      goal: "Cost-capped task",
      workspace,
      budget: { maxCostUsd: 0.2 },
    });
    const aprCost = await host.requestApproval({
      schemaVersion: 1,
      taskId: tCost.taskId,
      planContent: "# Cost plan",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: aprCost.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p0d-cost-1",
      taskId: tCost.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "run 1",
      mode: "read-only",
    });
    await host.waitForAllActive();
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "p0d-cost-2",
        taskId: tCost.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "run 2",
        mode: "workspace-write",
        approvalId: aprCost.approvalId,
        planVersion: 1,
      }),
      "INVALID_STATE_TRANSITION",
    );
    const qCost = await host.queryTask({ schemaVersion: 1, taskId: tCost.taskId });
    expect(qCost.task?.status).toBe("BLOCKED");
    expect(qCost.task?.stopReason).toBe("budget_exceeded:max_cost_usd");
    expect(qCost.latestApproval?.status).toBe("APPROVED");
    expect(qCost.budgetUsage?.knownCostUsd).toBeCloseTo(0.25, 6);
    expect(qCost.runStatus).toBe("FAILED");

    // maxDurationMs check
    const tDur = await host.createTask({
      schemaVersion: 1,
      goal: "Duration-capped task",
      workspace,
      budget: { maxDurationMs: 10 },
    });
    const aprDur = await host.requestApproval({
      schemaVersion: 1,
      taskId: tDur.taskId,
      planContent: "# Duration plan",
    });
    await host.decideApproval({
      schemaVersion: 1,
      approvalId: aprDur.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "p0d-dur-1",
      taskId: tDur.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "run 1",
      mode: "read-only",
    });
    await host.waitForAllActive();
    await expectRpcError(
      host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "p0d-dur-2",
        taskId: tDur.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "run 2",
        mode: "workspace-write",
        approvalId: aprDur.approvalId,
        planVersion: 1,
      }),
      "INVALID_STATE_TRANSITION",
    );
    const qDur = await host.queryTask({ schemaVersion: 1, taskId: tDur.taskId });
    expect(qDur.task?.status).toBe("BLOCKED");
    expect(qDur.task?.stopReason).toBe("budget_exceeded:max_duration_ms");
    expect(qDur.latestApproval?.status).toBe("APPROVED");
    expect(qDur.budgetUsage?.activeDurationMs).toBeGreaterThanOrEqual(10);
  });
});

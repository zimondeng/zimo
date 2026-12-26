import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SCHEMA_VERSION as schemaVersion } from "@zimo/protocol";
import { expect, it } from "vitest";
import {
  createHostService,
  createMockWorkerAdapters,
  isProcessAlive,
  readWorkspaceStatus,
  type TokenOptimizerTelemetry,
} from "../index.js";

it("reaps the git process tree when workspace status is aborted", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-git-abort-"));
  const workspace = path.join(root, "repo");
  const pidFile = path.join(workspace, ".git", "monitor.pid");
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["config", "core.fsmonitor", "node .git/monitor.cjs"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, ".git", "monitor.cjs"), `
    const fs = require("node:fs");
    fs.writeFileSync(".git/monitor.pid", String(process.pid));
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const pending = readWorkspaceStatus(workspace, 30_000, controller.signal);
  try {
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await delay(10);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(isProcessAlive(pid)).toBe(true);
    controller.abort();
    const settled = await Promise.race([
      pending.then((value) => ({ done: true as const, value })),
      delay(800).then(() => ({ done: false as const })),
    ]);
    expect(settled.done).toBe(true);
    if (settled.done) expect(settled.value.gitChecked).toBe(false);
    const deadDeadline = Date.now() + 3_000;
    while (isProcessAlive(pid) && Date.now() < deadDeadline) await delay(20);
    expect(isProcessAlive(pid)).toBe(false);
  } finally {
    controller.abort();
    await Promise.race([pending, delay(1_000)]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("treats a failed, oversized, or timed-out git status as unchecked", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-git-status-"));
  const plain = path.join(root, "plain");
  const workspace = path.join(root, "repo");
  fs.mkdirSync(plain);
  execFileSync("git", ["init", "-q", workspace]);
  fs.writeFileSync(path.join(workspace, "note.txt"), "x\n");
  const pidFile = path.join(workspace, ".git", "monitor.pid");
  try {
    const failed = await readWorkspaceStatus(plain, 5_000);
    expect(failed).toEqual({ gitChecked: false, changedFiles: [], untrackedFiles: [] });

    const oversized = await readWorkspaceStatus(workspace, 5_000, undefined, 8);
    expect(oversized.gitChecked).toBe(false);

    execFileSync("git", ["config", "core.fsmonitor", "node .git/monitor.cjs"], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, ".git", "monitor.cjs"), `
      const fs = require("node:fs");
      fs.writeFileSync(".git/monitor.pid", String(process.pid));
      setInterval(() => {}, 1000);
    `);
    const pending = readWorkspaceStatus(workspace, 200);
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await delay(10);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    const timedOut = await pending;
    expect(timedOut.gitChecked).toBe(false);
    const deadDeadline = Date.now() + 3_000;
    while (isProcessAlive(pid) && Date.now() < deadDeadline) await delay(20);
    expect(isProcessAlive(pid)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function slowGitRepo(root: string): { workspace: string; pidFile: string } {
  const workspace = path.join(root, "repo");
  const pidFile = path.join(workspace, ".git", "monitor.pid");
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["config", "core.fsmonitor", "node .git/monitor.cjs"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, ".git", "monitor.cjs"), `
    const fs = require("node:fs");
    fs.writeFileSync(".git/monitor.pid", String(process.pid));
    setInterval(() => {}, 1000);
  `);
  return { workspace, pidFile };
}

async function waitForPid(pidFile: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) await delay(10);
  expect(fs.existsSync(pidFile)).toBe(true);
  return Number(fs.readFileSync(pidFile, "utf8"));
}

it("cancels a launch during git baseline without consuming approval or leaving git running", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-cancel-baseline-"));
  const { workspace, pidFile } = slowGitRepo(root);
  let started = 0;
  const host = createHostService({
    zimoHome: path.join(root, "home"),
    allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({ codex: { handler: async () => { started += 1; } } }),
  });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "write" });
    const approval = await host.requestApproval({
      schemaVersion, taskId, planContent: "# plan\n", summary: "plan", action: "approve_plan",
    });
    await host.decideApproval({
      schemaVersion, approvalId: approval.approvalId, decision: "APPROVED", decidedBy: "test",
    });
    const write = host.dispatchTask({
      schemaVersion, taskId, workspace, worker: "codex", role: "developer",
      mode: "workspace-write", useWorktree: false, prompt: "edit", idempotencyKey: "write",
      approvalId: approval.approvalId, planVersion: approval.planVersion,
    });
    const pid = await waitForPid(pidFile);
    const cancel = await host.invoke("cancel_task", { schemaVersion, taskId });
    expect(cancel.cancelled).toBe(true);
    const settled = await Promise.race([
      write.then(() => "ok", (error: unknown) => error),
      delay(800).then(() => "pending"),
    ]);
    expect(settled).toMatchObject({ errorCode: "INVALID_STATE_TRANSITION" });
    expect(started).toBe(0);
    expect(host.db.getApproval(approval.approvalId)?.status).toBe("APPROVED");
    expect(host.db.listInFlightExecutions()).toEqual([]);
    const deadDeadline = Date.now() + 3_000;
    while (isProcessAlive(pid) && Date.now() < deadDeadline) await delay(20);
    expect(isProcessAlive(pid)).toBe(false);
  } finally {
    await host.close().catch(() => undefined);
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A leaked git child can lock the temp dir. The assertions above are the result.
    }
  }
});

it("aborts baseline git when the host closes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-close-baseline-"));
  const { workspace, pidFile } = slowGitRepo(root);
  const host = createHostService({
    zimoHome: path.join(root, "home"),
    allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({ codex: { handler: async () => {} } }),
  });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "write" });
    const pending = host.dispatchTask({
      schemaVersion, taskId, workspace, worker: "codex", role: "developer",
      mode: "workspace-write", useWorktree: false, prompt: "edit", idempotencyKey: "write",
    });
    const pid = await waitForPid(pidFile);
    const closed = await Promise.race([
      host.close().then(() => "closed", () => "threw"),
      delay(2_000).then(() => "hung"),
    ]);
    expect(closed).toBe("closed");
    await expect(pending).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION" });
    const deadDeadline = Date.now() + 3_000;
    while (isProcessAlive(pid) && Date.now() < deadDeadline) await delay(20);
    expect(isProcessAlive(pid)).toBe(false);
  } finally {
    await host.close().catch(() => undefined);
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A leaked git child can lock the temp dir. The assertions above are the result.
    }
  }
});

it("joins a repeated dispatch during git baseline into one execution", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-idem-baseline-"));
  const { workspace, pidFile } = slowGitRepo(root);
  let started = 0;
  const host = createHostService({
    zimoHome: path.join(root, "home"),
    allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({ codex: { handler: async () => { started += 1; } } }),
  });
  const release = path.join(workspace, ".git", "release");
  fs.writeFileSync(path.join(workspace, ".git", "monitor.cjs"), `
    const fs = require("node:fs");
    fs.writeFileSync(".git/monitor.pid", String(process.pid));
    const deadline = Date.now() + 8000;
    const timer = setInterval(() => {
      if (!fs.existsSync(".git/release") && Date.now() < deadline) return;
      clearInterval(timer);
      process.stdout.write("token\\0/\\0");
    }, 10);
  `);
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "write" });
    const params = {
      schemaVersion, taskId, workspace, worker: "codex" as const, role: "developer" as const,
      mode: "workspace-write" as const, useWorktree: false, prompt: "edit", idempotencyKey: "same",
    };
    const first = host.dispatchTask(params);
    await waitForPid(pidFile);
    const second = host.dispatchTask(params);
    fs.writeFileSync(release, "");
    const [a, b] = await Promise.all([first, second]);
    expect(b.dispatchId).toBe(a.dispatchId);
    expect([a.idempotentHit, b.idempotentHit].filter(Boolean)).toHaveLength(1);
    await host.waitForAllActive();
    expect(started).toBe(1);
    expect(host.db.listExecutionsByTask(taskId)).toHaveLength(1);
  } finally {
    fs.writeFileSync(release, "");
    await host.close().catch(() => undefined);
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A leaked git child can lock the temp dir. The assertions above are the result.
    }
  }
});

it("still records a terminal result when telemetry throws", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-telemetry-throw-"));
  const workspace = path.join(root, "repo");
  fs.mkdirSync(workspace);
  const host = createHostService({
    zimoHome: path.join(root, "home"),
    allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({
      codex: { transport: "acp", nativeSessionId: "acp-id", handler: async () => ({ outputText: "done" }) },
    }),
    tokenOptimizer: {
      isEnabled: () => true,
      enrichOnFinish: true,
      inspectSessions: async () => new Map(),
      enrichExecution: async () => { throw new Error("telemetry down"); },
    } as unknown as TokenOptimizerTelemetry,
  });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "write" });
    await host.dispatchTask({
      schemaVersion, taskId, workspace, worker: "codex", role: "developer",
      mode: "workspace-write", prompt: "edit", idempotencyKey: "write",
    });
    await host.waitForAllActive();
    const state = await host.invoke("query_task", { schemaVersion, taskId });
    expect(state.executions[0]?.status).toBe("SUCCEEDED");
    expect(state.task?.status).not.toBe("DONE");
    const other = await host.createTask({ schemaVersion, workspace, goal: "next" });
    await expect(host.dispatchTask({
      schemaVersion, taskId: other.taskId, workspace, worker: "codex", role: "developer",
      mode: "workspace-write", prompt: "edit", idempotencyKey: "next",
    })).resolves.toMatchObject({ taskId: other.taskId });
  } finally {
    await host.close().catch(() => undefined);
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A leaked git child can lock the temp dir. The assertions above are the result.
    }
  }
});

it("does not publish file evidence or complete the task when final git status fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-git-final-"));
  const workspace = path.join(root, "repo");
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["config", "core.fsmonitor", "node .git/monitor.cjs"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, ".git", "monitor.cjs"), `
    const fs = require("node:fs");
    const seen = fs.existsSync(".git/seen");
    fs.writeFileSync(".git/seen", "");
    if (seen) process.exit(2);
    process.stdout.write("token\\0/\\0");
  `);
  const finished: Array<Record<string, unknown>> = [];
  const host = createHostService({
    zimoHome: path.join(root, "home"),
    allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({
      codex: {
        handler: async () => {
          fs.rmSync(path.join(workspace, ".git"), { recursive: true, force: true });
          fs.writeFileSync(path.join(workspace, "out.txt"), "x");
        },
      },
    }),
  });
  host.onEvent((event) => {
    if (event.eventType === "worker.finished" && event.payload) finished.push(event.payload);
  });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "write" });
    await host.dispatchTask({
      schemaVersion, taskId, workspace, worker: "codex", role: "developer",
      mode: "workspace-write", useWorktree: false, prompt: "edit", idempotencyKey: "write",
    });
    await host.waitForAllActive();
    const state = await host.invoke("query_task", { schemaVersion, taskId });
    expect(state.executions[0]?.status).toBe("SUCCEEDED");
    expect(state.task?.status).not.toBe("DONE");
    expect(finished).toHaveLength(1);
    const verification = finished[0]?.["verification"] as Record<string, unknown>;
    expect(verification?.["gitChecked"]).toBe(false);
    expect(verification).not.toHaveProperty("changedFiles");
    expect(verification).not.toHaveProperty("baselineDeltaFiles");
  } finally {
    await host.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("accepts cancellation during telemetry and cannot publish a late success", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-slow-telemetry-"));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<null>();
  const host = createHostService({
    zimoHome: root, allowedWorkspaces: [root],
    adapters: createMockWorkerAdapters({ codex: { transport: "acp", nativeSessionId: "acp-id" } }),
    tokenOptimizer: {
      isEnabled: () => true, enrichOnFinish: true, inspectSessions: async () => new Map(),
      enrichExecution: async () => { started.resolve(); return release.promise; },
    } as unknown as TokenOptimizerTelemetry,
  });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace: root, goal: "test" });
    const { dispatchId } = await host.dispatchTask({ schemaVersion, taskId, workspace: root,
      worker: "codex", role: "developer", mode: "read-only", prompt: "test", idempotencyKey: "test" });
    await started.promise;
    const state = await host.invoke("query_task", { schemaVersion, taskId });
    expect(state.executions[0]?.status).toBe("RUNNING");
    const stale = await host.invoke("cancel_task", { schemaVersion, taskId, dispatchId: "stale" });
    expect(stale).toMatchObject({ cancelled: false, taskStatus: "RUNNING" });
    const cancel = await host.invoke("cancel_task", { schemaVersion, taskId, dispatchId });
    expect(cancel.cancelled).toBe(true);
    release.resolve(null);
    await host.waitForAllActive();
    const done = await host.invoke("query_task", { schemaVersion, taskId });
    expect(done.executions[0]?.status).toBe("CANCELLED");
    expect(done.task?.status).toBe("CANCELLED");
  } finally {
    release.resolve(null);
    await host.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(["cancel", "finish"])("keeps RPC responsive during Git checks (%s)", async (action) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-slow-git-"));
  const workspace = path.join(root, "repo");
  const marker = (name: string) => path.join(workspace, ".git", name);
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["config", "core.fsmonitor", "node .git/monitor.cjs"], { cwd: workspace });
  fs.writeFileSync(marker("monitor.cjs"), `
    const fs = require("node:fs");
    const phase = fs.existsSync("output.txt") ? "after" : "before";
    fs.writeFileSync(".git/" + phase, "");
    const deadline = Date.now() + 30_000;
    const timer = setInterval(() => {
      if (!fs.existsSync(".git/" + phase + ".release") && Date.now() < deadline) return;
      clearInterval(timer);
      fs.writeFileSync(".git/" + phase + ".done", "");
      process.stdout.write("token\\0/\\0");
    }, 10);
  `);
  const host = createHostService({
    zimoHome: path.join(root, "home"), allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({
      agy: { shouldTimeout: true },
      codex: { handler: async () => { fs.writeFileSync(path.join(workspace, "output.txt"), "ok"); } },
    }),
  });
  const task = { schemaVersion, workspace, goal: "test" };
  const writer = await host.createTask(task);
  const reader = await host.createTask(task);
  const params = { schemaVersion, workspace, prompt: "test" };
  await host.dispatchTask({ ...params, taskId: reader.taskId, worker: "agy", role: "planner",
    mode: "read-only", idempotencyKey: "read" });
  const write = host.dispatchTask({ ...params, taskId: writer.taskId, worker: "codex",
    role: "developer", mode: "workspace-write", useWorktree: false, idempotencyKey: "write" });
  try {
    for (const phase of ["before", "after"]) {
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(marker(phase)) && Date.now() < deadline) await delay(10);
      expect(fs.existsSync(marker(phase))).toBe(true);
      const state = await host.invoke("query_task", { schemaVersion, taskId: writer.taskId });
      if (phase === "before") {
        expect(state.executions).toHaveLength(0);
        if (action === "cancel") {
          const cancel = await host.invoke("cancel_task", { schemaVersion, taskId: writer.taskId });
          expect(cancel).toMatchObject({ cancelled: true, taskStatus: "CANCELLED" });
          fs.writeFileSync(marker("before.release"), "");
          await expect(write).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION" });
          expect(fs.existsSync(path.join(workspace, "output.txt"))).toBe(false);
          return;
        }
      } else {
        expect(state.executions[0]?.status).toBe("RUNNING");
        const conflict = await host.createTask(task);
        await expect(host.dispatchTask({ ...params, taskId: conflict.taskId, worker: "codex",
          role: "developer", mode: "workspace-write", useWorktree: false, idempotencyKey: "conflict" }))
          .rejects.toMatchObject({ errorCode: "WORKSPACE_WRITE_CONFLICT" });
        const cancel = await host.invoke("cancel_task", { schemaVersion, taskId: reader.taskId });
        expect(cancel.status).toBe("CANCELLED");
      }
      expect(fs.existsSync(marker(phase + ".done"))).toBe(false);
      fs.writeFileSync(marker(phase + ".release"), "");
    }
    await write;
    await host.waitForAllActive();
  } finally {
    for (const phase of ["before", "after"]) fs.writeFileSync(marker(phase + ".release"), "");
    await Promise.allSettled([write]);
    await host.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10000);

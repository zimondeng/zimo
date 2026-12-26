import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "@zimo/protocol";
import {
  GitWorktreeManager,
  TaskScheduler,
  WorkspaceGuard,
  createHostService,
  createMockWorkerAdapters,
  detectQuotaCooldown,
  inspectRecoveryState,
  parseWorktreeListPorcelainZ,
  sortReadyQueue,
  type HostService,
} from "../index.js";

const tempDirs: string[] = [];
const hosts: HostService[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  const run = (args: string[]) => {
    const res = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };
  run(["init"]);
  run(["config", "user.email", "zimo-test@example.com"]);
  run(["config", "user.name", "Zimo Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# baseline\n", "utf8");
  run(["add", "README.md"]);
  run(["commit", "-m", "init"]);
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P1-1: TaskScheduler priority, dependency, insertion, cancellation, and conflict queueing", () => {
  it("orders deterministically, supports urgent insertion, cancels cleanly, blocks failed deps, and separates worktree writes", () => {
    const ws = makeTempDir("zimo-sched-ws-");
    const wt1 = makeTempDir("zimo-sched-wt1-");
    const wt2 = makeTempDir("zimo-sched-wt2-");
    const guard = new WorkspaceGuard([ws, wt1, wt2]);
    const scheduler = new TaskScheduler();

    scheduler.enqueue({
      taskId: "t_b",
      runId: "r1",
      priority: 1,
      createdAt: "2026-12-26T01:00:00.000Z",
      dependsOn: [],
      workspace: ws,
      mode: "workspace-write",
      worker: "codex",
    });
    scheduler.enqueue({
      taskId: "t_a",
      runId: "r1",
      priority: 1,
      createdAt: "2026-12-26T01:00:00.000Z",
      dependsOn: [],
      workspace: ws,
      mode: "workspace-write",
      worker: "codex",
    });
    // Urgent insertion with higher priority jumps ahead
    scheduler.enqueue({
      taskId: "t_urgent",
      runId: "r1",
      priority: 10,
      createdAt: "2026-12-26T02:00:00.000Z",
      dependsOn: [],
      workspace: ws,
      mode: "workspace-write",
      worker: "codex",
    });
    // Dependent task blocked on failed upstream
    scheduler.enqueue({
      taskId: "t_dep_fail",
      runId: "r1",
      priority: 5,
      createdAt: "2026-12-26T01:00:00.000Z",
      dependsOn: ["t_failed"],
      workspace: ws,
      mode: "read-only",
      worker: "agy",
    });
    // Cancelled task excluded
    scheduler.enqueue({
      taskId: "t_cancel",
      runId: "r1",
      priority: 100,
      createdAt: "2026-12-26T00:00:00.000Z",
      dependsOn: [],
      workspace: ws,
      mode: "read-only",
      worker: "grok",
    });
    expect(scheduler.cancel("t_cancel")).toBe(true);

    expect(sortReadyQueue(scheduler.list()).map((t) => t.taskId)[0]).toBe("t_cancel");

    const step1 = scheduler.selectReady({
      maxConcurrent: 2,
      activeExecutions: [],
      taskStatuses: new Map([["t_failed", "FAILED"]]),
      workspaceGuard: guard,
    });
    expect(step1.dispatchable.map((t) => t.taskId)).toEqual(["t_urgent"]);
    expect(step1.blocked).toEqual([
      { taskId: "t_dep_fail", reason: "dependency_failed:t_failed" },
    ]);
    expect(step1.waiting.every((w) => w.reason === "workspace_write_conflict")).toBe(true);

    // Assigning distinct worktrees allows parallel workspace-write for the same repo.
    const wtSched = new TaskScheduler();
    wtSched.enqueue({
      taskId: "w1",
      runId: "r2",
      priority: 1,
      createdAt: "2026-12-26T01:00:00.000Z",
      dependsOn: [],
      workspace: ws,
      worktreePath: wt1,
      mode: "workspace-write",
      worker: "codex",
    });
    wtSched.enqueue({
      taskId: "w2",
      runId: "r2",
      priority: 1,
      createdAt: "2026-12-26T01:00:00.000Z",
      dependsOn: [],
      workspace: ws,
      worktreePath: wt2,
      mode: "workspace-write",
      worker: "claude",
    });
    const parallel = wtSched.selectReady({
      maxConcurrent: 2,
      activeExecutions: [],
      taskStatuses: new Map(),
      workspaceGuard: guard,
    });
    expect(parallel.dispatchable.map((t) => t.taskId)).toEqual(["w1", "w2"]);
  });
});

describe("P1-1: GitWorktreeManager isolation and preservation safeguards", () => {
  it("parses porcelain -z output including spaces and locked reason", () => {
    const raw =
      "worktree C:/repo with spaces/main\0HEAD abc123\0branch refs/heads/main\0\0" +
      "worktree C:/repo with spaces/wt1\0HEAD def456\0branch refs/heads/zimo/t1\0locked active task\0\0";
    const parsed = parseWorktreeListPorcelainZ(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.path).toBe("C:/repo with spaces/main");
    expect(parsed[1]?.locked).toBe(true);
    expect(parsed[1]?.lockReason).toBe("active task");
  });

  it("isolates parallel writes, preserves dirty/locked/unmanaged worktrees, and removes only clean managed ones", () => {
    const repo = makeTempDir("zimo-wt-repo-");
    const managedRoot = makeTempDir("zimo-wt-managed-");
    const userWt = path.join(makeTempDir("zimo-wt-user-"), "manual");
    initGitRepo(repo);

    // Pre-existing user modification on main repo must stay untouched.
    fs.writeFileSync(path.join(repo, "USER_NOTE.txt"), "keep me\n", "utf8");
    // Unmanaged worktree created by user directly.
    const addUserWt = spawnSync(
      "git",
      ["worktree", "add", "-b", "user-branch", userWt, "HEAD"],
      { cwd: repo, encoding: "utf8", windowsHide: true },
    );
    expect(addUserWt.status).toBe(0);

    const mgr = new GitWorktreeManager(managedRoot);
    const wtA = mgr.createForTask({ repoRoot: repo, taskId: "task_wt_a" });
    const wtB = mgr.createForTask({ repoRoot: repo, taskId: "task_wt_b" });
    expect(wtA.path).not.toBe(wtB.path);
    expect(wtA.branch).toBe("zimo/task_wt_a");

    // Unmanaged worktree is never removed.
    expect(mgr.removeForTask("manual")).toEqual({
      removed: false,
      reason: "not_managed",
    });

    // Dirty worktree is preserved with dirtyPaths reported.
    fs.writeFileSync(path.join(wtA.path, "dirty.ts"), "export const x = 1;\n", "utf8");
    const dirtyRm = mgr.removeForTask("task_wt_a");
    expect(dirtyRm.removed).toBe(false);
    expect(dirtyRm.reason).toBe("dirty_worktree");
    expect(dirtyRm.dirtyPaths).toContain("dirty.ts");
    expect(fs.existsSync(path.join(wtA.path, "dirty.ts"))).toBe(true);

    // Locked worktree is preserved.
    const lockRes = spawnSync(
      "git",
      ["worktree", "lock", "--reason", "in progress", wtB.path],
      { cwd: repo, encoding: "utf8", windowsHide: true },
    );
    expect(lockRes.status).toBe(0);
    const lockedRm = mgr.removeForTask("task_wt_b");
    expect(lockedRm.removed).toBe(false);
    expect(lockedRm.reason).toBe("locked_worktree");

    // Unlock wtB and remove clean managed worktree; branch & user files stay intact.
    const unlockRes = spawnSync("git", ["worktree", "unlock", wtB.path], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(unlockRes.status).toBe(0);
    expect(mgr.removeForTask("task_wt_b")).toEqual({
      removed: true,
      reason: "removed",
    });
    expect(fs.existsSync(path.join(repo, "USER_NOTE.txt"))).toBe(true);
    expect(fs.existsSync(userWt)).toBe(true);
  });
});

describe("P1-2: restart recovery state inspection", () => {
  it("distinguishes UNKNOWN crash items, pending/approved approvals, cancelled tasks, and live external PIDs without auto-retrying", async () => {
    const zimoHome = makeTempDir("zimo-rec-home-");
    const ws = makeTempDir("zimo-rec-ws-");
    const host1 = createHostService({
      zimoHome,
      allowedWorkspaces: [ws],
      adapters: createMockWorkerAdapters(),
    });
    hosts.push(host1);

    const tUnknown = await host1.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Crashed execution",
      workspace: ws,
    });
    const tCancelled = await host1.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "User cancelled",
      workspace: ws,
    });
    const tPending = await host1.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Awaiting human",
      workspace: ws,
    });
    const tApproved = await host1.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Approved not yet run",
      workspace: ws,
    });

    // Seed leftover crashed RUNNING execution with a dead PID
    const now = new Date().toISOString();
    host1.db.insertExecution({
      dispatchId: "disp_crashed",
      taskId: tUnknown.taskId,
      sessionId: null,
      attempt: 1,
      worker: "codex",
      transport: "mock",
      role: "developer",
      mode: "workspace-write",
      planVersion: 0,
      approvalId: null,
      idempotencyKey: "k_crashed",
      pid: null,
      hostPid: 99999999,
      workspace: ws,
      status: "RUNNING",
      exitCode: null,
      outcome: null,
      outputArtifactId: null,
      usage: null,
      errorMessage: null,
      startedAt: now,
      endedAt: null,
    });
    host1.db.updateTaskStatus(tUnknown.taskId, "RUNNING", now);

    await host1.cancelTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tCancelled.taskId,
      reason: "user_stopped",
    });
    await host1.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId: tPending.taskId,
      planContent: "# Pending plan",
    });
    const apr = await host1.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId: tApproved.taskId,
      planContent: "# Approved plan",
    });
    await host1.decideApproval({
      schemaVersion: SCHEMA_VERSION,
      approvalId: apr.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    // A long-running Host must still reconcile work older than the latest 500 tasks.
    const seed = host1.db.getTask(tApproved.taskId)!;
    host1.db.transaction(() => {
      for (let i = 0; i < 501; i++) {
        host1.db.insertTask({
          ...seed, taskId: `newer_${i}`, status: "DONE",
          createdAt: new Date(Date.parse(seed.createdAt) + i + 1).toISOString(),
        });
      }
    });
    await host1.close();
    hosts.pop();

    // Restart Host -> reconciles dead-PID RUNNING to UNKNOWN, never auto-redispatches.
    const host2 = createHostService({
      zimoHome,
      allowedWorkspaces: [ws],
      adapters: createMockWorkerAdapters(),
    });
    hosts.push(host2);

    const summary = inspectRecoveryState(host2.db);
    expect(summary.unknownExecutions.map((e) => e.dispatchId)).toEqual(["disp_crashed"]);
    expect(summary.explicitlyCancelledTasks.map((t) => t.taskId)).toEqual([tCancelled.taskId]);
    expect(summary.pendingApprovals.map((a) => a.taskId)).toEqual([tPending.taskId]);
    expect(summary.approvedUnconsumed.map((a) => a.approvalId)).toEqual([apr.approvalId]);
    expect(host2.db.getExecution("disp_crashed")?.status).toBe("UNKNOWN");
    expect(host2.db.listExecutionsByTask(tApproved.taskId)).toHaveLength(0);

    const rpcRecovery = await host2.recoveryStatus({ schemaVersion: SCHEMA_VERSION });
    expect(rpcRecovery.unknownExecutions).toHaveLength(1);
    expect(rpcRecovery.pendingApprovals).toHaveLength(1);
    expect(rpcRecovery.approvedUnconsumed).toHaveLength(1);
    expect(rpcRecovery.explicitlyCancelledTasks).toHaveLength(1);
  });

  it("allows parallel workspace-write dispatches on the same repo via useWorktree without creating orphan worktrees on rejected approvals", async () => {
    const zimoHome = makeTempDir("zimo-wt-host-home-");
    const repo = makeTempDir("zimo-wt-host-repo-");
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "USER_NOTE.txt"), "untouched\n", "utf8");

    const seenWorkspaces = new Map<string, string>();
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            seenWorkspaces.set(req.taskId, req.workspace);
            await new Promise((r) => setTimeout(r, 150));
            fs.writeFileSync(path.join(req.workspace, `${req.taskId}.txt`), "written\n", "utf8");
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
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 150,
              errorMessage: null,
            };
          },
        },
        claude: {
          handler: async (req) => {
            seenWorkspaces.set(req.taskId, req.workspace);
            await new Promise((r) => setTimeout(r, 150));
            return {
              dispatchId: req.dispatchId,
              worker: "claude",
              transport: "mock",
              status: "SUCCEEDED",
              nativeSessionId: null,
              stdout: "clean",
              stderr: "",
              outputText: "clean",
              outcome: "completed",
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 150,
              errorMessage: null,
            };
          },
        },
      }),
    });
    hosts.push(host);

    const tNoApr = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "No approval", workspace: repo });
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "wt-no-apr",
        taskId: tNoApr.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        useWorktree: true,
        requireApproval: true,
        prompt: "should fail gate",
      }),
    ).rejects.toMatchObject({ errorCode: "APPROVAL_REQUIRED" });
    expect((await host.worktreeManage({ schemaVersion: SCHEMA_VERSION, action: "list" })).worktrees).toHaveLength(0);

    const t1 = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "WT 1", workspace: repo });
    const t2 = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "WT 2", workspace: repo });
    const [d1, d2] = await Promise.all([
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "wt-par-1",
        taskId: t1.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        useWorktree: true,
        prompt: "dirty work",
      }),
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "wt-par-2",
        taskId: t2.taskId,
        worker: "claude",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        useWorktree: true,
        prompt: "clean work",
      }),
    ]);
    await host.waitForAllActive();

    expect(d1.worktreePath).toBeTruthy();
    expect(d2.worktreePath).toBeTruthy();
    expect(d1.worktreePath).not.toBe(d2.worktreePath);
    expect(seenWorkspaces.get(t1.taskId)).toBe(d1.worktreePath);
    expect(seenWorkspaces.get(t2.taskId)).toBe(d2.worktreePath);
    expect(fs.existsSync(path.join(repo, `${t1.taskId}.txt`))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "USER_NOTE.txt"), "utf8")).toBe("untouched\n");

    const dirtyRm = await host.worktreeManage({
      schemaVersion: SCHEMA_VERSION,
      action: "remove",
      taskId: t1.taskId,
    });
    expect(dirtyRm.removed).toBe(false);
    expect(dirtyRm.reason).toBe("dirty_worktree");

    const cleanRm = await host.worktreeManage({
      schemaVersion: SCHEMA_VERSION,
      action: "remove",
      taskId: t2.taskId,
    });
    expect(cleanRm.removed).toBe(true);
    expect((await host.worktreeManage({ schemaVersion: SCHEMA_VERSION, action: "list" })).worktrees).toHaveLength(1);
  });

  it("queues conflicting writes by priority, supports queued cancel, keeps approvals unconsumed while queued, and drains automatically", async () => {
    const zimoHome = makeTempDir("zimo-q-home-");
    const repo = makeTempDir("zimo-q-repo-");
    initGitRepo(repo);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    const order: string[] = [];

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            order.push(req.prompt);
            if (req.prompt === "first") {
              firstStarted();
              await firstGate;
            } else {
              await new Promise((r) => setTimeout(r, 20));
            }
            return {
              dispatchId: req.dispatchId,
              worker: "codex",
              transport: "mock",
              status: "SUCCEEDED",
              nativeSessionId: null,
              stdout: req.prompt,
              stderr: "",
              outputText: req.prompt,
              outcome: "completed",
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 20,
              errorMessage: null,
            };
          },
        },
      }),
    });
    hosts.push(host);

    const makeApproved = async (goal: string) => {
      const t = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal, workspace: repo });
      const a = await host.requestApproval({ schemaVersion: SCHEMA_VERSION, taskId: t.taskId, planContent: `# ${goal}` });
      await host.decideApproval({ schemaVersion: SCHEMA_VERSION, approvalId: a.approvalId, decision: "APPROVED", decidedBy: "cli-user" });
      return { taskId: t.taskId, approvalId: a.approvalId, planVersion: a.planVersion };
    };

    const tFirst = await makeApproved("first");
    const tLow = await makeApproved("low");
    const tHigh = await makeApproved("high");
    const tCancel = await makeApproved("cancel");

    const dFirst = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "q-first",
      taskId: tFirst.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      approvalId: tFirst.approvalId,
      planVersion: tFirst.planVersion,
      prompt: "first",
    });
    expect(["STARTING", "RUNNING"]).toContain(dFirst.status);
    await firstStartedPromise;

    const dLow = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "q-low",
      taskId: tLow.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      priority: 1,
      approvalId: tLow.approvalId,
      planVersion: tLow.planVersion,
      prompt: "low",
    });
    const dHigh = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "q-high",
      taskId: tHigh.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      priority: 10,
      approvalId: tHigh.approvalId,
      planVersion: tHigh.planVersion,
      prompt: "high",
    });
    const dCancel = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "q-cancel",
      taskId: tCancel.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      priority: 20,
      approvalId: tCancel.approvalId,
      planVersion: tCancel.planVersion,
      prompt: "cancel",
    });
    expect(dLow.status).toBe("QUEUED");
    expect(dHigh.status).toBe("QUEUED");
    expect(dCancel.status).toBe("QUEUED");

    // Idempotent retry hits queued entry cleanly.
    const dHighDup = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "q-high",
      taskId: tHigh.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      priority: 10,
      approvalId: tHigh.approvalId,
      planVersion: tHigh.planVersion,
      prompt: "high",
    });
    expect(dHighDup).toMatchObject({ dispatchId: dHigh.dispatchId, status: "QUEUED", idempotentHit: true });

    // Approvals remain APPROVED (not consumed) while queued.
    expect(host.db.getApproval(tLow.approvalId)?.status).toBe("APPROVED");
    expect(host.db.getApproval(tHigh.approvalId)?.status).toBe("APPROVED");
    expect(host.db.getApproval(tCancel.approvalId)?.status).toBe("APPROVED");

    const cancelRes = await host.cancelTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tCancel.taskId,
      reason: "user_dropped",
    });
    expect(cancelRes).toMatchObject({ cancelled: true, taskStatus: "CANCELLED", dispatchId: dCancel.dispatchId });
    expect(host.db.getApproval(tCancel.approvalId)?.status).toBe("APPROVED");

    releaseFirst();
    // Wait for drain loop to dispatch and settle high then low.
    const deadline = Date.now() + 5_000;
    while (order.length < 3 && Date.now() < deadline) {
      await host.waitForAllActive();
      await new Promise((r) => setTimeout(r, 15));
    }
    await host.waitForAllActive();

    expect(order).toEqual(["first", "high", "low"]);
    expect(host.db.getTask(tHigh.taskId)?.status).toBe("REVIEW");
    expect(host.db.getTask(tLow.taskId)?.status).toBe("REVIEW");
    expect(host.db.getTask(tCancel.taskId)?.status).toBe("CANCELLED");
    expect(host.db.getApproval(tHigh.approvalId)?.status).toBe("CONSUMED");
    expect(host.db.getApproval(tLow.approvalId)?.status).toBe("CONSUMED");
  });

  it("blocks queued dependent tasks when upstream dependency fails or is cancelled", async () => {
    const zimoHome = makeTempDir("zimo-dep-home-");
    const repo = makeTempDir("zimo-dep-repo-");
    initGitRepo(repo);

    let failFirst!: () => void;
    const gate = new Promise<void>((r) => {
      failFirst = r;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((r) => {
      started = r;
    });

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            if (req.prompt === "upstream") {
              started();
              await gate;
              return {
                dispatchId: req.dispatchId,
                worker: "codex",
                transport: "mock",
                status: "FAILED",
                nativeSessionId: null,
                stdout: "",
                stderr: "boom",
                outputText: "",
                outcome: "failed",
                usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
                exitCode: 1,
                timedOut: false,
                cancelled: false,
                durationMs: 10,
                errorMessage: "boom",
              };
            }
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
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 10,
              errorMessage: null,
            };
          },
        },
      }),
    });
    hosts.push(host);

    const tUp = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "upstream", workspace: repo });
    const tDown = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "downstream", workspace: repo });
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "dep-up",
      taskId: tUp.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "read-only",
      prompt: "upstream",
    });
    await startedPromise;
    const dDown = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "dep-down",
      taskId: tDown.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "read-only",
      dependsOn: [tUp.taskId],
      prompt: "downstream",
    });
    expect(dDown.status).toBe("QUEUED");

    failFirst();
    const deadline = Date.now() + 3_000;
    while (host.db.getTask(tDown.taskId)?.status !== "BLOCKED" && Date.now() < deadline) {
      await host.waitForAllActive();
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(host.db.getTask(tDown.taskId)?.status).toBe("BLOCKED");
    expect(host.db.getTask(tDown.taskId)?.stopReason).toBe(`dependency_failed:${tUp.taskId}`);
    expect(host.db.listExecutionsByTask(tDown.taskId)).toHaveLength(0);
  });

  it("auto-records decision and pitfall lifecycle notes and supersedes stale notes upon resolution", async () => {
    const zimoHome = makeTempDir("zimo-mem-life-home-");
    const repo = makeTempDir("zimo-mem-life-repo-");
    initGitRepo(repo);

    let shouldFail = true;
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => ({
            dispatchId: req.dispatchId,
            worker: "codex",
            transport: "mock",
            status: shouldFail ? "FAILED" : "SUCCEEDED",
            nativeSessionId: null,
            stdout: shouldFail ? "" : "fixed",
            stderr: shouldFail ? "missing fixture" : "",
            outputText: shouldFail ? "" : "fixed",
            outcome: shouldFail ? "failed" : "completed",
            usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
            exitCode: shouldFail ? 1 : 0,
            timedOut: false,
            cancelled: false,
            durationMs: 10,
            errorMessage: shouldFail ? "missing fixture" : null,
          }),
        },
      }),
    });
    hosts.push(host);

    const task = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "Lifecycle memory", workspace: repo });
    const a1 = await host.requestApproval({ schemaVersion: SCHEMA_VERSION, taskId: task.taskId, planContent: "# v1" });
    await host.decideApproval({
      schemaVersion: SCHEMA_VERSION,
      approvalId: a1.approvalId,
      decision: "REJECTED",
      decidedBy: "cli-user",
      comment: "narrow scope first",
    });

    const briefAfterReject = await host.invoke("memory_get_brief", {
      schemaVersion: SCHEMA_VERSION,
      scopeType: "workspace",
      scopeId: repo,
      includeGlobalRules: true,
      includeRecentEntries: false,
      maxChars: 2000,
    });
    expect(briefAfterReject.contentMd).toContain("narrow scope first");

    const a2 = await host.requestApproval({ schemaVersion: SCHEMA_VERSION, taskId: task.taskId, planContent: "# v2" });
    await host.decideApproval({
      schemaVersion: SCHEMA_VERSION,
      approvalId: a2.approvalId,
      decision: "APPROVED",
      decidedBy: "cli-user",
    });
    const activeDecisions = await host.invoke("memory_search", {
      schemaVersion: SCHEMA_VERSION,
      workspace: repo,
      query: "Plan v2 APPROVED",
      layer: "l1",
      status: "active",
      limit: 10,
    });
    const supersededDecisions = await host.invoke("memory_search", {
      schemaVersion: SCHEMA_VERSION,
      workspace: repo,
      query: "narrow scope first",
      layer: "l1",
      status: "superseded",
      limit: 10,
    });
    expect(activeDecisions.hits.some((h) => h.title.includes("Plan v2 APPROVED"))).toBe(true);
    expect(supersededDecisions.hits.some((h) => h.title.includes("Plan v1 REJECTED"))).toBe(true);

    // Failed execution creates active pitfall note recalled in L0 brief.
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "life-fail",
      taskId: task.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      approvalId: a2.approvalId,
      planVersion: a2.planVersion,
      prompt: "attempt 1",
    });
    await host.waitForAllActive();
    const briefAfterFail = await host.invoke("memory_get_brief", {
      schemaVersion: SCHEMA_VERSION,
      scopeType: "workspace",
      scopeId: repo,
      includeGlobalRules: true,
      includeRecentEntries: false,
      maxChars: 2000,
    });
    expect(briefAfterFail.contentMd).toContain("missing fixture");

    // Subsequent success supersedes the stale pitfall note.
    shouldFail = false;
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "life-pass",
      taskId: task.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "read-only",
      prompt: "attempt 2",
    });
    await host.waitForAllActive();
    const briefAfterPass = await host.invoke("memory_get_brief", {
      schemaVersion: SCHEMA_VERSION,
      scopeType: "workspace",
      scopeId: repo,
      includeGlobalRules: true,
      includeRecentEntries: false,
      maxChars: 2000,
    });
    expect(briefAfterPass.contentMd).not.toContain("missing fixture");
    const supersededPitfalls = await host.invoke("memory_search", {
      schemaVersion: SCHEMA_VERSION,
      workspace: repo,
      query: "missing fixture",
      layer: "l1",
      status: "superseded",
      limit: 10,
    });
    expect(supersededPitfalls.hits.some((h) => h.category === "pitfall")).toBe(true);
  });

  it("allows re-queueing the same task after a failed queued launch, rejects invalid deps, and cancels queued work cleanly on close", async () => {
    const zimoHome = makeTempDir("zimo-requeue-home-");
    const repo = makeTempDir("zimo-requeue-repo-");
    initGitRepo(repo);

    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    let blockerStarted!: () => void;
    const blockerStartedPromise = new Promise<void>((r) => {
      blockerStarted = r;
    });
    let failRetry = true;
    const promptsSeen: string[] = [];

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            promptsSeen.push(req.prompt);
            if (req.prompt === "blocker") {
              blockerStarted();
              await blockerGate;
            }
            const shouldFail = req.prompt === "retry-1" && failRetry;
            return {
              dispatchId: req.dispatchId,
              worker: "codex",
              transport: "mock",
              status: shouldFail ? "FAILED" : "SUCCEEDED",
              nativeSessionId: null,
              stdout: req.prompt,
              stderr: "",
              outputText: req.prompt,
              outcome: shouldFail ? "failed" : "completed",
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: shouldFail ? 1 : 0,
              timedOut: false,
              cancelled: false,
              durationMs: 10,
              errorMessage: shouldFail ? "transient" : null,
            };
          },
        },
      }),
    });
    hosts.push(host);

    const tBlocker = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "blocker", workspace: repo });
    const tRetry = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "retry", workspace: repo });

    // Self-dependency and missing dependency fail immediately.
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "bad-self-dep",
        taskId: tRetry.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "read-only",
        dependsOn: [tRetry.taskId],
        prompt: "self",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_PARAMS" });
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "bad-missing-dep",
        taskId: tRetry.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "read-only",
        dependsOn: ["task_does_not_exist"],
        prompt: "missing",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_PARAMS" });

    // Hold workspace with blocker, queue retry-1 (fails), then queue retry-2 on the same taskId.
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "rq-blocker",
      taskId: tBlocker.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      prompt: "blocker",
    });
    await blockerStartedPromise;

    const q1 = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "rq-1",
      taskId: tRetry.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      prompt: "retry-1",
    });
    expect(q1.status).toBe("QUEUED");
    releaseBlocker();
    const deadline1 = Date.now() + 3_000;
    while (!promptsSeen.includes("retry-1") && Date.now() < deadline1) {
      await host.waitForAllActive();
      await new Promise((r) => setTimeout(r, 15));
    }
    await host.waitForAllActive();
    expect(host.db.getTask(tRetry.taskId)?.status).toBe("FAILED");

    // Queue same taskId a second time against a new blocker; verify it actually runs (Grok #1).
    let releaseBlocker2!: () => void;
    const blocker2Gate = new Promise<void>((r) => {
      releaseBlocker2 = r;
    });
    let blocker2Started!: () => void;
    const blocker2StartedPromise = new Promise<void>((r) => {
      blocker2Started = r;
    });
    const host2Home = makeTempDir("zimo-closeq-home-");
    const host2 = createHostService({
      zimoHome: host2Home,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            if (req.prompt === "blocker-2") {
              blocker2Started();
              await blocker2Gate;
            }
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
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 10,
              errorMessage: null,
            };
          },
        },
      }),
    });
    hosts.push(host2);

    const tB2 = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "b2", workspace: repo });
    failRetry = false;
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "rq-b2",
      taskId: tB2.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      prompt: "retry-2-blocker",
    });
    const q2 = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "rq-2",
      taskId: tRetry.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      prompt: "retry-2",
    });
    expect(q2.status).toBe("QUEUED");
    const deadline2 = Date.now() + 3_000;
    while (!promptsSeen.some((p) => p.includes("retry-2") && !p.includes("retry-2-blocker")) && Date.now() < deadline2) {
      await host.waitForAllActive();
      await new Promise((r) => setTimeout(r, 15));
    }
    await host.waitForAllActive();
    expect(promptsSeen.some((p) => p.includes("retry-2") && !p.includes("retry-2-blocker"))).toBe(true);
    expect(host.db.getTask(tRetry.taskId)?.status).toBe("REVIEW");

    // Verify Host.close() cancels remaining queued task durably without consuming approval (Grok #3).
    const tHold = await host2.createTask({ schemaVersion: SCHEMA_VERSION, goal: "hold", workspace: repo });
    const tDrop = await host2.createTask({ schemaVersion: SCHEMA_VERSION, goal: "drop", workspace: repo });
    const aDrop = await host2.requestApproval({ schemaVersion: SCHEMA_VERSION, taskId: tDrop.taskId, planContent: "# drop" });
    await host2.decideApproval({ schemaVersion: SCHEMA_VERSION, approvalId: aDrop.approvalId, decision: "APPROVED", decidedBy: "cli-user" });
    await host2.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cl-hold",
      taskId: tHold.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      prompt: "blocker-2",
    });
    await blocker2StartedPromise;
    await host2.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cl-drop",
      taskId: tDrop.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      useWorktree: false,
      queueOnConflict: true,
      approvalId: aDrop.approvalId,
      planVersion: aDrop.planVersion,
      prompt: "never-runs",
    });
    const closePromise = host2.close();
    releaseBlocker2();
    hosts.pop();
    await closePromise;

    const reopened = createHostService({
      zimoHome: host2Home,
      allowedWorkspaces: [repo],
      adapters: createMockWorkerAdapters(),
    });
    hosts.push(reopened);
    expect(reopened.db.getTask(tDrop.taskId)?.status).toBe("CANCELLED");
    expect(reopened.db.getTask(tDrop.taskId)?.stopReason).toBe("host_closed_before_dispatch");
    expect(reopened.db.getApproval(aDrop.approvalId)?.status).toBe("APPROVED");
  });

  it("enforces unified maxConcurrentExecutions across direct and queued dispatches (Grok #6)", async () => {
    const zimoHome = makeTempDir("zimo-cap-home-");
    const ws1 = makeTempDir("zimo-cap-ws1-");
    const ws2 = makeTempDir("zimo-cap-ws2-");

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    const order: string[] = [];

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [ws1, ws2],
      maxConcurrentExecutions: 1,
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            order.push(req.prompt);
            if (req.prompt === "cap-1") {
              firstStarted();
              await firstGate;
            }
            return {
              dispatchId: req.dispatchId,
              worker: "codex",
              transport: "mock",
              status: "SUCCEEDED",
              nativeSessionId: null,
              stdout: req.prompt,
              stderr: "",
              outputText: req.prompt,
              outcome: "completed",
              usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 10,
              errorMessage: null,
            };
          },
        },
      }),
    });
    hosts.push(host);

    const t1 = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "cap 1", workspace: ws1 });
    const t2 = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "cap 2", workspace: ws2 });
    const a2 = await host.requestApproval({ schemaVersion: SCHEMA_VERSION, taskId: t2.taskId, planContent: "# cap 2" });
    await host.decideApproval({ schemaVersion: SCHEMA_VERSION, approvalId: a2.approvalId, decision: "APPROVED", decidedBy: "cli-user" });

    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cap-run-1",
      taskId: t1.taskId,
      worker: "codex",
      role: "developer",
      workspace: ws1,
      mode: "read-only",
      prompt: "cap-1",
    });
    await firstStartedPromise;

    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "cap-run-2-direct",
        taskId: t2.taskId,
        worker: "codex",
        role: "developer",
        workspace: ws2,
        mode: "workspace-write",
        approvalId: a2.approvalId,
        planVersion: a2.planVersion,
        prompt: "cap-2",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION" });
    expect(host.db.getApproval(a2.approvalId)?.status).toBe("APPROVED");

    const d2q = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cap-run-2-queued",
      taskId: t2.taskId,
      worker: "codex",
      role: "developer",
      workspace: ws2,
      mode: "workspace-write",
      queueOnConflict: true,
      approvalId: a2.approvalId,
      planVersion: a2.planVersion,
      prompt: "cap-2",
    });
    expect(d2q.status).toBe("QUEUED");
    expect(host.db.getApproval(a2.approvalId)?.status).toBe("APPROVED");

    releaseFirst();
    const deadline = Date.now() + 3_000;
    while (order.length < 2 && Date.now() < deadline) {
      await host.waitForAllActive();
      await new Promise((r) => setTimeout(r, 15));
    }
    await host.waitForAllActive();
    expect(order).toEqual(["cap-1", "cap-2"]);
    expect(host.db.getApproval(a2.approvalId)?.status).toBe("CONSUMED");
    expect(host.db.getTask(t2.taskId)?.status).toBe("REVIEW");
  });

  it("detects upstream quota/429 cooldowns accurately and returns null for normal errors", () => {
    const nowMs = Date.parse("2026-12-26T03:44:06.000Z");
    const codexHit = detectQuotaCooldown(
      'You’ve hit your usage limit. usage limit reached: every account that serves "codex/gpt-6.3-astra" has used up its allowance, until 03:53:35 UTC+0.',
      nowMs,
    );
    expect(codexHit).not.toBeNull();
    expect(codexHit!.retryAfterMs).toBe(569_000);
    expect(codexHit!.cooldownUntilIso).toBe("2026-12-26T03:53:35.000Z");

    const claudeHit = detectQuotaCooldown(
      "Internal error: API Error: Request rejected (429) · All credentials for model gpt-5.6-luna are cooling down via provider codex (last error: usage_limit_reached: The usage limit has been reached) (retry after 9m24s)",
      nowMs,
    );
    expect(claudeHit).not.toBeNull();
    expect(claudeHit!.retryAfterMs).toBe(564_000);

    expect(detectQuotaCooldown("SyntaxError: unexpected token", nowMs)).toBeNull();
    expect(detectQuotaCooldown("test failed: expected 1 to be 2", nowMs)).toBeNull();
  });

  it("trips worker cooldown on 429/quota failure, preserves unconsumed approvals, steers retries to healthy workers, and recovers after expiry", async () => {
    const zimoHome = makeTempDir("zimo-cd-home-");
    const ws = makeTempDir("zimo-cd-ws-");
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [ws],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => ({
            dispatchId: req.dispatchId,
            worker: "codex",
            transport: "mock",
            status: "FAILED",
            nativeSessionId: null,
            stdout: "",
            stderr: "",
            outputText: "",
            outcome: "error",
            usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
            exitCode: 1,
            timedOut: false,
            cancelled: false,
            durationMs: 10,
            errorMessage: "API Error: Request rejected (429) cooling down (retry after 9m24s)",
          }),
        },
        grok: {
          handler: async (req) => ({
            dispatchId: req.dispatchId,
            worker: "grok",
            transport: "mock",
            status: "SUCCEEDED",
            nativeSessionId: null,
            stdout: "fixed",
            stderr: "",
            outputText: "fixed",
            outcome: "completed",
            usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, source: "unavailable", reason: "mock" },
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            durationMs: 10,
            errorMessage: null,
          }),
        },
      }),
    });
    hosts.push(host);

    const tFail = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "codex quota hit", workspace: ws });
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cd-1",
      taskId: tFail.taskId,
      worker: "codex",
      role: "developer",
      workspace: ws,
      mode: "read-only",
      prompt: "probe codex",
    });
    await host.waitForAllActive();

    const afterFail = await host.listWorkers({ schemaVersion: SCHEMA_VERSION });
    const codexProbe = afterFail.workers.find((w) => w.name === "codex");
    const grokProbe = afterFail.workers.find((w) => w.name === "grok");
    expect(codexProbe?.available).toBe(false);
    expect(codexProbe?.reason).toContain("quota_cooldown_until:");
    expect(grokProbe?.available).toBe(true);

    const tFallback = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "fallback write", workspace: ws });
    const apr = await host.requestApproval({ schemaVersion: SCHEMA_VERSION, taskId: tFallback.taskId, planContent: "# plan" });
    await host.decideApproval({ schemaVersion: SCHEMA_VERSION, approvalId: apr.approvalId, decision: "APPROVED", decidedBy: "cli-user" });

    // Dispatching to cooled-down codex fails fast without consuming approval.
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "cd-codex-blocked",
        taskId: tFallback.taskId,
        worker: "codex",
        role: "developer",
        workspace: ws,
        mode: "workspace-write",
        approvalId: apr.approvalId,
        planVersion: apr.planVersion,
        prompt: "should block before consuming approval",
      }),
    ).rejects.toMatchObject({ errorCode: "WORKER_UNAVAILABLE" });
    expect(host.db.getApproval(apr.approvalId)?.status).toBe("APPROVED");

    // Re-dispatching to healthy grok succeeds using the exact unconsumed approval.
    const dGrok = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "cd-grok-fallback",
      taskId: tFallback.taskId,
      worker: "grok",
      role: "developer",
      workspace: ws,
      mode: "workspace-write",
      approvalId: apr.approvalId,
      planVersion: apr.planVersion,
      prompt: "apply fix via grok",
    });
    expect(dGrok.worker).toBe("grok");
    await host.waitForAllActive();
    expect(host.db.getApproval(apr.approvalId)?.status).toBe("CONSUMED");
    expect(host.db.getTask(tFallback.taskId)?.status).toBe("REVIEW");

    // Clearing cooldown restores codex availability without restarting Host.
    host.workerCooldowns.recordSuccess("codex");
    const recovered = await host.listWorkers({ schemaVersion: SCHEMA_VERSION });
    expect(recovered.workers.find((w) => w.name === "codex")?.available).toBe(true);
  });
});

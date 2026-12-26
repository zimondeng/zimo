import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION, type WorkerExecutionResult } from "@zimo/protocol";
import {
  GitWorktreeManager,
  createHostService,
  createMockWorkerAdapters,
  getCurrentBranchName,
  getHeadCommit,
  isCommitAncestor,
  normalizePathCmp,
  resolveBranchCommit,
  type HostService,
} from "../index.js";

const tempDirs: string[] = [];
const hosts: HostService[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if ((res.status ?? 1) !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function initGitRepo(dir: string, branch = "trunk"): string {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", branch]);
  runGit(dir, ["config", "user.email", "zimo-test@example.com"]);
  runGit(dir, ["config", "user.name", "Zimo Test"]);
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n", "utf8");
  fs.mkdirSync(path.join(dir, "packages", "app"), { recursive: true });
  fs.writeFileSync(path.join(dir, "packages", "app", "index.ts"), "export const app = 1;\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "initial baseline"]);
  return getHeadCommit(dir)!;
}

function commitFile(cwd: string, relPath: string, content: string, message: string): string {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  runGit(cwd, ["add", relPath]);
  runGit(cwd, ["commit", "-m", message]);
  return getHeadCommit(cwd)!;
}

function okResult(dispatchId: string, worker: "codex" | "claude" | "agy" | "grok", outputText = "ok"): WorkerExecutionResult {
  return {
    dispatchId,
    worker,
    transport: "mock",
    status: "SUCCEEDED",
    nativeSessionId: null,
    stdout: outputText,
    stderr: "",
    outputText,
    outcome: "completed",
    usage: {
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
      costUsd: null,
      source: "unavailable",
      reason: "mock",
    },
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    durationMs: 10,
    errorMessage: null,
  };
}

function makeHost(
  zimoHome: string,
  allowedWorkspaces: string[],
  adapters = createMockWorkerAdapters(),
  extra?: { maxConcurrentExecutions?: number },
): HostService {
  const host = createHostService({
    zimoHome,
    allowedWorkspaces,
    adapters,
    maxConcurrentExecutions: extra?.maxConcurrentExecutions,
    tokenOptimizer: false,
  });
  hosts.push(host);
  return host;
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Worktree auto-merge: dispatch, isolation, dependency, and gates", () => {
  it("runs A and B in parallel by default without useWorktree, keeps C queued without a worktree until A merges, and lets C read A's commit", async () => {
    const zimoHome = makeTempDir("zimo-wam-home-");
    const repo = path.join(makeTempDir("zimo-wam-repo "), "my project");
    const initialCommit = initGitRepo(repo, "develop");

    const startedAt = new Map<string, number>();
    const activeSet = new Set<string>();
    let maxParallel = 0;
    let cSawA = false;
    const seenDirs = new Map<string, string>();

    const host = makeHost(
      zimoHome,
      [repo],
      createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            seenDirs.set(req.taskId, req.workspace);
            startedAt.set(req.taskId, Date.now());
            activeSet.add(req.taskId);
            maxParallel = Math.max(maxParallel, activeSet.size);
            try {
              if (req.prompt.includes("TASK_A")) {
                await new Promise((r) => setTimeout(r, 120));
                commitFile(req.workspace, "a.txt", "from A\n", "feat A");
              } else if (req.prompt.includes("TASK_C")) {
                cSawA = fs.existsSync(path.join(req.workspace, "a.txt"));
                commitFile(req.workspace, "c.txt", "from C after A\n", "feat C");
              }
              return okResult(req.dispatchId, "codex", req.prompt);
            } finally {
              activeSet.delete(req.taskId);
            }
          },
        },
        claude: {
          handler: async (req) => {
            seenDirs.set(req.taskId, req.workspace);
            startedAt.set(req.taskId, Date.now());
            activeSet.add(req.taskId);
            maxParallel = Math.max(maxParallel, activeSet.size);
            try {
              await new Promise((r) => setTimeout(r, 120));
              commitFile(req.workspace, "b.txt", "from B\n", "feat B");
              return okResult(req.dispatchId, "claude", req.prompt);
            } finally {
              activeSet.delete(req.taskId);
            }
          },
        },
      }),
    );

    const tA = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "Task A", workspace: repo, acceptance: ["a ok"] });
    const tB = await host.createTask({ schemaVersion: SCHEMA_VERSION, runId: tA.runId, goal: "Task B", workspace: repo, acceptance: ["b ok"] });
    const tC = await host.createTask({ schemaVersion: SCHEMA_VERSION, runId: tA.runId, goal: "Task C", workspace: repo, acceptance: ["c ok"] });

    // Authorize run-scoped local squash auto-merge onto non-main branch "develop".
    await host.mergeAuthorize({
      schemaVersion: SCHEMA_VERSION,
      action: "grant",
      workspace: repo,
      targetBranch: "develop",
      scope: "run",
      runId: tA.runId,
      authorizedBy: "cli-user",
    });

    // Omit useWorktree on all three!
    const [dA, dB, dC] = await Promise.all([
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "k-a",
        taskId: tA.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        prompt: "TASK_A",
      }),
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "k-b",
        taskId: tB.taskId,
        worker: "claude",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        prompt: "TASK_B",
      }),
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "k-c",
        taskId: tC.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        dependsOn: [tA.taskId],
        prompt: "TASK_C",
      }),
    ]);

    expect(dA.worktreePath).toBeTruthy();
    expect(dB.worktreePath).toBeTruthy();
    expect(dA.worktreePath).not.toBe(dB.worktreePath);
    expect(dA.targetBranch).toBe("develop");
    expect(dB.targetBranch).toBe("develop");
    expect(dC.status).toBe("QUEUED");
    expect(dC.worktreePath).toBeUndefined();
    expect(host.db.getTaskWorktree(tC.taskId)).toBeNull();

    await host.waitForAllActive();
    expect(maxParallel).toBe(2);
    expect(host.db.getTask(tA.taskId)?.status).toBe("REVIEW");
    expect(host.db.getTask(tB.taskId)?.status).toBe("REVIEW");
    // C must STILL have no worktree before A merges!
    expect(host.db.getTaskWorktree(tC.taskId)).toBeNull();

    // Complete B first, then A -> A must integrate on top of B!
    const doneB = await host.completeTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tB.taskId,
      checks: [{ criterion: "b ok", passed: true, evidenceSummary: "b verified", verifiedBy: "reviewer" }],
    });
    expect(doneB.completed).toBe(true);
    expect(doneB.integrationStage).toBe("MERGED");
    expect(doneB.mergedCommit).toBeTruthy();
    expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(true);
    expect(host.db.getTaskWorktree(tC.taskId)).toBeNull();

    const doneA = await host.completeTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tA.taskId,
      checks: [{ criterion: "a ok", passed: true, evidenceSummary: "a verified", verifiedBy: "reviewer" }],
    });
    expect(doneA.completed).toBe(true);
    expect(doneA.integrationStage).toBe("MERGED");
    expect(doneA.mergedCommit).toBeTruthy();
    expect(isCommitAncestor(repo, doneB.mergedCommit!, doneA.mergedCommit!)).toBe(true);
    expect(isCommitAncestor(repo, initialCommit, doneA.mergedCommit!)).toBe(true);

    // Wait for C to dequeue, run, and read A's merged commit.
    const deadline = Date.now() + 5_000;
    while (!seenDirs.has(tC.taskId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await host.waitForAllActive();
    expect(cSawA).toBe(true);
    const wtC = host.db.getTaskWorktree(tC.taskId);
    expect(wtC?.baseCommit).toBe(doneA.mergedCommit);

    const doneC = await host.completeTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tC.taskId,
      checks: [{ criterion: "c ok", passed: true, evidenceSummary: "c verified", verifiedBy: "reviewer" }],
    });
    expect(doneC.completed).toBe(true);
    expect(doneC.runStatus).toBe("COMPLETED");

    // All three clean managed worktrees should be cleaned up while branches remain preserved.
    expect((await host.worktreeManage({ schemaVersion: SCHEMA_VERSION, action: "list" })).worktrees).toHaveLength(0);
    expect(resolveBranchCommit(repo, dA.worktreeBranch!)).toBeTruthy();
    expect(resolveBranchCommit(repo, dB.worktreeBranch!)).toBeTruthy();
    expect(resolveBranchCommit(repo, wtC!.branch)).toBeTruthy();
    expect(fs.existsSync(path.join(repo, "a.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "c.txt"))).toBe(true);
    expect(getCurrentBranchName(repo)).toBe("develop");
  }, 30_000);

  it("enforces gates for detached HEAD, empty repo, non-git explicit useWorktree, subdir escape, and read-only shared dir", async () => {
    const zimoHome = makeTempDir("zimo-gates-home-");
    const nonGit = makeTempDir("zimo-gates-nongit-");
    const emptyRepo = makeTempDir("zimo-gates-empty-");
    const detachedRepo = makeTempDir("zimo-gates-detached-");
    runGit(emptyRepo, ["init"]);
    const base = initGitRepo(detachedRepo, "main");
    runGit(detachedRepo, ["checkout", "--detach", base]);

    const host = makeHost(zimoHome, [nonGit, emptyRepo, detachedRepo]);

    // Non-git read-only & omitted useWorktree work without worktree.
    const tNg = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "ng", workspace: nonGit });
    const dNg = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "ng-write",
      taskId: tNg.taskId,
      worker: "codex",
      role: "developer",
      workspace: nonGit,
      mode: "workspace-write",
      prompt: "ng",
    });
    expect(dNg.worktreePath).toBeUndefined();
    await host.waitForAllActive();
    // Explicit useWorktree=true on non-git must fail explicitly.
    const tNgReq = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "ng req", workspace: nonGit });
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "ng-wt-req",
        taskId: tNgReq.taskId,
        worker: "codex",
        role: "developer",
        workspace: nonGit,
        mode: "workspace-write",
        useWorktree: true,
        prompt: "fail",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION", details: { reason: "not_a_git_repository" } });

    // Empty repo fails with explicit reason (never silently falls back).
    const tEmpty = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "empty", workspace: emptyRepo });
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "empty-wt",
        taskId: tEmpty.taskId,
        worker: "codex",
        role: "developer",
        workspace: emptyRepo,
        mode: "workspace-write",
        prompt: "fail",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION", details: { reason: "empty_repository_no_baseline" } });

    // Detached HEAD without targetBranch fails explicitly.
    const tDet = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "det", workspace: detachedRepo });
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "det-wt",
        taskId: tDet.taskId,
        worker: "codex",
        role: "developer",
        workspace: detachedRepo,
        mode: "workspace-write",
        prompt: "fail",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION", details: { reason: "detached_head_no_target_branch" } });

    // Read-only does not create a worktree even on a valid Git repo.
    runGit(detachedRepo, ["checkout", "main"]);
    const tRo = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "ro", workspace: detachedRepo });
    const dRo = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "ro-1",
      taskId: tRo.taskId,
      worker: "agy",
      role: "researcher",
      workspace: detachedRepo,
      mode: "read-only",
      prompt: "read",
    });
    expect(dRo.worktreePath).toBeUndefined();
    await host.waitForAllActive();
    expect((await host.worktreeManage({ schemaVersion: SCHEMA_VERSION, action: "list" })).worktrees).toHaveLength(0);
  });

  it("enforces subdirectory scoping on delivery, worker switch ownership checks, and review binding", async () => {
    const zimoHome = makeTempDir("zimo-sub-home-");
    const repo = makeTempDir("zimo-sub-repo-");
    initGitRepo(repo, "main");
    const subDir = path.join(repo, "packages", "app");
    const seenWorkspaces: string[] = [];

    const host = makeHost(
      zimoHome,
      [subDir],
      createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            seenWorkspaces.push(req.workspace);
            // Escape outside packages/app!
            const wtRoot = path.resolve(req.workspace, "..", "..");
            commitFile(wtRoot, "outside.txt", "escape\n", "escape change");
            return okResult(req.dispatchId, "codex");
          },
        },
        claude: {
          handler: async (req) => {
            seenWorkspaces.push(req.workspace);
            return okResult(req.dispatchId, "claude", "reviewed");
          },
        },
      }),
    );

    const tSub = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "sub", workspace: subDir, acceptance: ["ok"] });
    const d1 = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "sub-1",
      taskId: tSub.taskId,
      worker: "codex",
      role: "developer",
      workspace: subDir,
      mode: "workspace-write",
      prompt: "edit",
    });
    await host.waitForAllActive();
    expect(normalizePathCmp(seenWorkspaces[0]!)).toBe(normalizePathCmp(path.join(d1.worktreePath!, "packages", "app")));

    // Out-of-scope file must be blocked on delivery verification.
    const rejected = await host.completeTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tSub.taskId,
      checks: [{ criterion: "ok", passed: true, evidenceSummary: "nope", verifiedBy: "reviewer" }],
    });
    expect(rejected.completed).toBe(false);
    expect(rejected.reason).toContain("out_of_scope_path");

    // Read-only reviewer on the same task binds to the task's worktree subdir.
    await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "sub-review",
      taskId: tSub.taskId,
      worker: "claude",
      role: "reviewer",
      workspace: subDir,
      mode: "read-only",
      prompt: "review",
    });
    await host.waitForAllActive();
    expect(normalizePathCmp(seenWorkspaces[1]!)).toBe(normalizePathCmp(path.join(d1.worktreePath!, "packages", "app")));

    // Replace task worktree directory -> subsequent dispatch/takeover MUST block without recreating.
    const wtPath = d1.worktreePath!;
    const backup = `${wtPath}.bak`;
    fs.renameSync(wtPath, backup);
    fs.mkdirSync(wtPath, { recursive: true });
    try {
      await expect(
        host.dispatchTask({
          schemaVersion: SCHEMA_VERSION,
          idempotencyKey: "sub-hijack",
          taskId: tSub.taskId,
          worker: "claude",
          role: "developer",
          workspace: subDir,
          mode: "workspace-write",
          prompt: "continue",
        }),
      ).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION", details: { reason: "repo_mismatch" } });
    } finally {
      fs.rmSync(wtPath, { recursive: true, force: true });
      fs.renameSync(backup, wtPath);
    }
  });
});

describe("Worktree auto-merge: integration, conflicts, target advance, data protection, recovery, and cleanup", () => {
  it("protects staged/unstaged/untracked local drafts, creates private snapshots without modifying index, and blocks snapshot leakage into delivery", async () => {
    const zimoHome = makeTempDir("zimo-draft-home-");
    const repo = makeTempDir("zimo-draft-repo-");
    initGitRepo(repo, "main");

    // Create staged, unstaged, and untracked files on user's checkout.
    fs.writeFileSync(path.join(repo, "staged.txt"), "staged v1\n", "utf8");
    runGit(repo, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(repo, "base.txt"), "unstaged edit\n", "utf8");
    fs.writeFileSync(path.join(repo, "draft.txt"), "my secret draft\n", "utf8");
    const origStatus = runGit(repo, ["status", "--porcelain"]);
    const origDiffCached = runGit(repo, ["diff", "--cached"]);

    const host = makeHost(
      zimoHome,
      [repo],
      createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            if (req.prompt.includes("SNAP_LEAK")) {
              // Draft should exist inside the private-snapshot worktree.
              expect(fs.readFileSync(path.join(req.workspace, "draft.txt"), "utf8")).toBe("my secret draft\n");
              runGit(req.workspace, ["add", "draft.txt"]);
              runGit(req.workspace, ["commit", "-m", "accidentally commit draft"]);
            } else {
              // Independent task must NOT see user's local drafts.
              expect(fs.existsSync(path.join(req.workspace, "draft.txt"))).toBe(false);
              commitFile(req.workspace, "clean.txt", "clean\n", "clean commit");
            }
            return okResult(req.dispatchId, "codex");
          },
        },
      }),
    );

    // Task depending on drafts without confirmation must block.
    const tNeedConfirm = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "needs draft", workspace: repo });
    await expect(
      host.dispatchTask({
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "need-draft",
        taskId: tNeedConfirm.taskId,
        worker: "codex",
        role: "developer",
        workspace: repo,
        mode: "workspace-write",
        dependsOnDrafts: true,
        prompt: "needs draft",
      }),
    ).rejects.toMatchObject({ errorCode: "INVALID_STATE_TRANSITION", details: { reason: "baseline_confirmation_required" } });

    // Independent task proceeds with explicit warning about excluded drafts.
    const tInd = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "ind", workspace: repo });
    const dInd = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "ind-1",
      taskId: tInd.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      prompt: "IND",
    });
    await host.waitForAllActive();
    expect(dInd.baseline?.hasLocalChanges).toBe(true);
    expect(dInd.baseline?.stagedPaths).toContain("staged.txt");
    expect(dInd.baseline?.unstagedPaths).toContain("base.txt");
    expect(dInd.baseline?.untrackedPaths).toContain("draft.txt");

    // Task with private snapshot receives draft copy while main repo index/files stay untouched.
    const tSnap = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "snap", workspace: repo, acceptance: ["ok"] });
    const dSnap = await host.dispatchTask({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "snap-1",
      taskId: tSnap.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      includeBaselineDrafts: true,
      baselineDraftPaths: ["draft.txt"],
      prompt: "SNAP_LEAK",
    });
    await host.waitForAllActive();
    expect(dSnap.baseline?.snapshotId).toBeTruthy();
    expect(runGit(repo, ["status", "--porcelain"])).toBe(origStatus);
    expect(runGit(repo, ["diff", "--cached"])).toBe(origDiffCached);

    // Committing snapshot draft unchanged must be blocked at delivery verification.
    const leakRes = await host.completeTask({
      schemaVersion: SCHEMA_VERSION,
      taskId: tSnap.taskId,
      checks: [{ criterion: "ok", passed: true, evidenceSummary: "done", verifiedBy: "reviewer" }],
    });
    expect(leakRes.completed).toBe(false);
    expect(leakRes.reason).toContain("baseline_draft_in_delivery");
  });

  it("handles AWAITING_AUTH -> authorize -> revoke, uncommitted/sensitive/empty/no-changes delivery, and head-commit evidence invalidation", async () => {
    const zimoHome = makeTempDir("zimo-auth-home-");
    const repo = makeTempDir("zimo-auth-repo-");
    initGitRepo(repo, "main");

    let mode = "dirty";
    const host = makeHost(
      zimoHome,
      [repo],
      createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            if (mode === "dirty") {
              fs.writeFileSync(path.join(req.workspace, "uncommitted.txt"), "wip\n", "utf8");
            } else if (mode === "secret") {
              commitFile(req.workspace, ".env", "API_KEY=sk-12345678901234567890\n", "oops env");
            } else if (mode === "feature") {
              commitFile(req.workspace, "feature.txt", "v1\n", "feature v1");
            } else if (mode === "rework") {
              commitFile(req.workspace, "feature.txt", "v2\n", "feature v2");
            }
            return okResult(req.dispatchId, "codex");
          },
        },
      }),
    );

    // 1. Uncommitted changes rejected.
    const tDirty = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "dirty", workspace: repo, acceptance: ["ok"] });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "d-dirty", taskId: tDirty.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "dirty" });
    await host.waitForAllActive();
    const rDirty = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tDirty.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(rDirty.completed).toBe(false);
    expect(rDirty.reason).toContain("uncommitted_changes");

    // 2. Sensitive file rejected.
    mode = "secret";
    const tSecret = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "secret", workspace: repo, acceptance: ["ok"] });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "d-sec", taskId: tSecret.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "sec" });
    await host.waitForAllActive();
    const rSecret = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tSecret.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(rSecret.completed).toBe(false);
    expect(rSecret.reason).toContain("sensitive_file_detected");

    // 3. No changes allowed only with explicit noChangesReason -> DONE without empty commit.
    mode = "noop";
    const headBefore = getHeadCommit(repo);
    const tNoop = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "noop", workspace: repo, acceptance: ["ok"] });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "d-noop", taskId: tNoop.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "noop" });
    await host.waitForAllActive();
    const rEmpty = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tNoop.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(rEmpty.completed).toBe(false);
    expect(rEmpty.reason).toContain("empty_diff");
    const rNoop = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tNoop.taskId, noChangesReason: "already satisfied in baseline", checks: [{ criterion: "ok", passed: true, evidenceSummary: "verified baseline", verifiedBy: "r" }] });
    expect(rNoop.completed).toBe(true);
    expect(rNoop.integrationStage).toBe("NO_CHANGES");
    expect(rNoop.integration?.cleanupStatus).toBe("CLEANED");
    expect(getHeadCommit(repo)).toBe(headBefore);

    // 4. Feature accepted without merge auth -> AWAITING_AUTH; new commit invalidates old acceptance.
    mode = "feature";
    const tFeat = await host.createTask({ schemaVersion: SCHEMA_VERSION, goal: "feat", workspace: repo, acceptance: ["tests"] });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "d-feat-1", taskId: tFeat.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "f1" });
    await host.waitForAllActive();
    const rWait = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tFeat.taskId, checks: [{ criterion: "tests", passed: true, evidenceSummary: "v1 ok", verifiedBy: "r" }] });
    expect(rWait.completed).toBe(false);
    expect(rWait.acceptancePassed).toBe(true);
    expect(rWait.integrationStage).toBe("AWAITING_AUTH");
    expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);

    // Rework commit v2 invalidates v1 acceptance!
    mode = "rework";
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "d-feat-2", taskId: tFeat.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "f2" });
    await host.waitForAllActive();
    const rStale = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tFeat.taskId, checks: [] });
    expect(rStale.completed).toBe(false);
    expect(rStale.missingCriteria).toEqual(["tests"]);

    // Grant & revoke stops merge before advancing target.
    const granted = await host.mergeAuthorize({ schemaVersion: SCHEMA_VERSION, action: "grant", workspace: repo, targetBranch: "main", scope: "task", taskId: tFeat.taskId, authorizedBy: "cli-user" });
    const queued = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tFeat.taskId, autoProcessMerge: false, checks: [{ criterion: "tests", passed: true, evidenceSummary: "v2 ok", verifiedBy: "r" }] });
    expect(queued.integrationStage).toBe("MERGE_PENDING");
    await host.mergeAuthorize({ schemaVersion: SCHEMA_VERSION, action: "revoke", authorizationId: granted.authorization!.authorizationId, authorizedBy: "cli-user", reason: "pause" });
    const paused = await host.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "process", taskId: tFeat.taskId });
    expect(paused.processed).toHaveLength(0);
    expect((await host.queryTask({ schemaVersion: SCHEMA_VERSION, taskId: tFeat.taskId })).integration?.stage).toBe("AWAITING_AUTH");
    expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);
  }, 30_000);

  it("handles conflict -> REWORK -> budget exhaustion -> BLOCKED, failing integration checks, and target-branch-advance revalidation", async () => {
    const zimoHome = makeTempDir("zimo-int-home-");
    const repo = makeTempDir("zimo-int-repo-");
    initGitRepo(repo, "main");

    let step = "conflict";
    const host = makeHost(
      zimoHome,
      [repo],
      createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            if (step === "conflict") {
              commitFile(req.workspace, "base.txt", "worker conflict edit\n", "conflict change");
            } else if (step === "failcheck") {
              commitFile(req.workspace, "check.txt", "bad\n", "bad check change");
            } else if (step === "advance") {
              commitFile(req.workspace, "adv.txt", "from worker\n", "worker adv");
            }
            return okResult(req.dispatchId, "codex");
          },
        },
      }),
    );

    // Conflict scenario with maxReworkAttempts=1 -> REWORK on first? Attempt 1 >= 1 -> BLOCKED (exhausted).
    const tConf = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "conflict task",
      workspace: repo,
      acceptance: ["ok"],
      budget: { maxReworkAttempts: 2 },
    });
    await host.mergeAuthorize({ schemaVersion: SCHEMA_VERSION, action: "grant", workspace: repo, targetBranch: "main", scope: "run", runId: tConf.runId, authorizedBy: "cli-user" });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "cf-1", taskId: tConf.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "cf" });
    await host.waitForAllActive();
    // Advance target branch on the same file so squash merge conflicts!
    commitFile(repo, "base.txt", "target branch edit\n", "target change");

    const r1 = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tConf.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(r1.completed).toBe(false);
    expect(r1.integrationStage).toBe("REWORK");
    expect(r1.integration?.conflictFiles).toContain("base.txt");
    expect(r1.taskStatus).toBe("REVIEW");
    // Retry without fixing exhausts rework budget -> BLOCKED.
    const r2 = await host.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "retry", taskId: tConf.taskId });
    expect(r2.processed?.[0]?.stage).toBe("BLOCKED");
    expect(host.db.getTask(tConf.taskId)?.stopReason).toBe("rework_budget_exhausted");
    // User directory untouched by conflict!
    expect(fs.readFileSync(path.join(repo, "base.txt"), "utf8")).toBe("target branch edit\n");

    // Integration check failure -> REWORK with failed check artifact!
    step = "failcheck";
    const tChk = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      runId: tConf.runId,
      goal: "check fail",
      workspace: repo,
      acceptance: ["ok"],
      integrationChecks: [{ name: "verify-good", command: process.execPath, args: ["-e", "process.exit(fs.readFileSync('check.txt','utf8').includes('good') ? 0 : 1)"] }],
    });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "chk-1", taskId: tChk.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "chk" });
    await host.waitForAllActive();
    const rChk = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tChk.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(rChk.integrationStage).toBe("REWORK");
    expect(rChk.integration?.failedChecks[0]?.name).toBe("verify-good");
    expect(rChk.integration?.failedChecks[0]?.artifactId).toBeTruthy();

    // Target advances during merge check -> discards stale candidate and re-verifies on new target!
    step = "advance";
    const tAdv = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      runId: tConf.runId,
      goal: "target advance",
      workspace: repo,
      acceptance: ["ok"],
      integrationChecks: [{
        name: "advance-once",
        command: process.execPath,
        args: [
          "-e",
          `const cp=require('node:child_process'),fs=require('node:fs'),p=require('node:path');const marker=p.join(${JSON.stringify(zimoHome)},'adv-once');if(!fs.existsSync(marker)){fs.writeFileSync(marker,'1');fs.writeFileSync(p.join(${JSON.stringify(repo)},'concurrent.txt'),'concurrent\\n');cp.execFileSync('git',['add','concurrent.txt'],{cwd:${JSON.stringify(repo)}});cp.execFileSync('git',['commit','-m','concurrent target commit'],{cwd:${JSON.stringify(repo)}});}else if(!fs.existsSync('concurrent.txt')){process.exit(2);}`,
        ],
      }],
    });
    await host.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "adv-1", taskId: tAdv.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "adv" });
    await host.waitForAllActive();
    const rAdv = await host.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tAdv.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(rAdv.completed).toBe(true);
    expect(rAdv.integrationStage).toBe("MERGED");
    expect(fs.existsSync(path.join(repo, "concurrent.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "adv.txt"))).toBe(true);

    // Verify squash commit carries traceability trailers.
    const commitMsg = runGit(repo, ["log", "-1", "--format=%B", rAdv.mergedCommit!]);
    expect(commitMsg).toContain(`Zimo-Task: ${tAdv.taskId}`);
    expect(commitMsg).toContain(`Zimo-Delivery: ${rAdv.deliveryId}`);
  }, 30_000);

  it("reconciles interrupted merges across restart without double-merging, handles queued cancel, and retries locked cleanup independently", async () => {
    const zimoHome = makeTempDir("zimo-rec-merge-home-");
    const repo = makeTempDir("zimo-rec-merge-repo-");
    initGitRepo(repo, "main");
    const commitMock = createMockWorkerAdapters({
      codex: {
        handler: async (req) => {
          const tag = req.prompt.includes("TASK_TAG_T1")
            ? "t1"
            : req.prompt.includes("TASK_TAG_T2")
              ? "t2"
              : req.prompt.includes("TASK_TAG_TCANCEL")
                ? "tcancel"
                : "dt";
          commitFile(req.workspace, `${tag}.txt`, `${tag}\n`, tag);
          return okResult(req.dispatchId, "codex");
        },
      },
    });
    const host1 = makeHost(zimoHome, [repo], commitMock);

    const t1 = await host1.createTask({ schemaVersion: SCHEMA_VERSION, goal: "t1", workspace: repo, acceptance: ["ok"] });
    const t2 = await host1.createTask({ schemaVersion: SCHEMA_VERSION, runId: t1.runId, goal: "t2", workspace: repo, acceptance: ["ok"] });
    const tCancel = await host1.createTask({ schemaVersion: SCHEMA_VERSION, runId: t1.runId, goal: "t3", workspace: repo, acceptance: ["ok"] });
    await host1.mergeAuthorize({ schemaVersion: SCHEMA_VERSION, action: "grant", workspace: repo, targetBranch: "main", scope: "run", runId: t1.runId, authorizedBy: "cli-user" });

    // t1: lock worktree before completion so cleanup fails after merge, then retry cleanup cleanly!
    const d1 = await host1.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "rm-1", taskId: t1.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "TASK_TAG_T1" });
    await host1.waitForAllActive();
    runGit(repo, ["worktree", "lock", "--reason", "hold", d1.worktreePath!]);
    const c1 = await host1.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: t1.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(c1.completed).toBe(true);
    expect(c1.integration?.cleanupStatus).toBe("FAILED");
    // Cancel after merge does NOT roll back.
    const cancelAfter = await host1.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "cancel", taskId: t1.taskId });
    expect(cancelAfter.cancelled).toBe(false);
    expect(cancelAfter.mergedCommit).toBe(c1.mergedCommit);
    // Unlock and retry cleanup without re-merging.
    runGit(repo, ["worktree", "unlock", d1.worktreePath!]);
    const retried = await host1.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "retry", taskId: t1.taskId, retryCleanup: true });
    expect(retried.cleanup?.removed).toBe(true);
    expect(retried.mergedCommit).toBe(c1.mergedCommit);

    // Repeat complete_task is idempotent.
    const c1Repeat = await host1.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: t1.taskId, checks: [] });
    expect(c1Repeat.completed).toBe(true);
    expect(c1Repeat.mergedCommit).toBe(c1.mergedCommit);

    // tCancel: queued merge cancelled prevents update.
    await host1.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "rm-3", taskId: tCancel.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "TASK_TAG_TCANCEL" });
    await host1.waitForAllActive();
    const cCancel = await host1.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tCancel.taskId, autoProcessMerge: false, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(cCancel.integrationStage).toBe("MERGE_PENDING");
    await host1.cancelTask({ schemaVersion: SCHEMA_VERSION, taskId: tCancel.taskId, reason: "withdrawn" });
    expect(fs.existsSync(path.join(repo, "tcancel.txt"))).toBe(false);

    // t2: simulate Host crash right AFTER candidate merged into target branch.
    const d2 = await host1.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "rm-2", taskId: t2.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "TASK_TAG_T2" });
    await host1.waitForAllActive();
    const before2 = getHeadCommit(repo)!;
    const c2 = await host1.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: t2.taskId, autoProcessMerge: false, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    const int2 = host1.db.getLatestIntegrationByTask(t2.taskId)!;
    // Manually perform merge on target to simulate crash between ref update and DB commit.
    runGit(repo, ["merge", "--ff-only", d2.worktreeBranch!]);
    const actualMerged = getHeadCommit(repo)!;
    host1.db.updateIntegration(int2.queueId, {
      stage: "MERGING",
      mergeIntentPhase: "UPDATING_REF",
      expectedTargetCommit: before2,
      candidateCommit: actualMerged,
    });
    expect(c2.completed).toBe(false);
    await host1.close();
    hosts.pop();

    // Restart Host -> reconciles t2 to MERGED/DONE without re-merging!
    const host2 = makeHost(zimoHome, [repo], commitMock);
    const q2 = await host2.queryTask({ schemaVersion: SCHEMA_VERSION, taskId: t2.taskId });
    expect(q2.task?.status).toBe("DONE");
    expect(q2.integration?.stage).toBe("MERGED");
    expect(q2.integration?.mergedCommit).toBe(actualMerged);
    expect(getHeadCommit(repo)).toBe(actualMerged);

    // Dirty target checkout pauses merge safely without modifying user files.
    const tDirtyTarget = await host2.createTask({ schemaVersion: SCHEMA_VERSION, runId: t1.runId, goal: "dirty-target", workspace: repo, acceptance: ["ok"] });
    const dDt = await host2.dispatchTask({ schemaVersion: SCHEMA_VERSION, idempotencyKey: "rm-dt", taskId: tDirtyTarget.taskId, worker: "codex", role: "developer", workspace: repo, mode: "workspace-write", prompt: "dt" });
    await host2.waitForAllActive();
    expect(dDt.worktreePath).toBeTruthy();
    fs.writeFileSync(path.join(repo, "user-edit.txt"), "keep\n", "utf8");
    const rDt = await host2.completeTask({ schemaVersion: SCHEMA_VERSION, taskId: tDirtyTarget.taskId, checks: [{ criterion: "ok", passed: true, evidenceSummary: "ok", verifiedBy: "r" }] });
    expect(rDt.completed).toBe(false);
    expect(rDt.integrationStage).toBe("BLOCKED");
    expect(rDt.reason).toContain("target_dirty");
    expect(fs.readFileSync(path.join(repo, "user-edit.txt"), "utf8")).toBe("keep\n");

    // In-progress git op (MERGE_HEAD) on target checkout pauses merge safely.
    fs.unlinkSync(path.join(repo, "user-edit.txt"));
    const mergeHeadFile = path.join(repo, ".git", "MERGE_HEAD");
    fs.writeFileSync(mergeHeadFile, `${actualMerged}\n`, "utf8");
    try {
      const rOp = await host2.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "retry", taskId: tDirtyTarget.taskId });
      expect(rOp.processed?.[0]?.stage).toBe("BLOCKED");
      expect(rOp.processed?.[0]?.failureReason).toContain("target_git_op_in_progress");
    } finally {
      fs.unlinkSync(mergeHeadFile);
    }

    // Switched target checkout pauses merge safely.
    runGit(repo, ["checkout", "-b", "other-branch"]);
    try {
      const rSw = await host2.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "retry", taskId: tDirtyTarget.taskId });
      expect(rSw.processed?.[0]?.stage).toBe("BLOCKED");
      expect(rSw.processed?.[0]?.failureReason).toContain("target_branch_switched");
    } finally {
      runGit(repo, ["checkout", "main"]);
    }

    // Once target is clean and back on main, retry succeeds cleanly.
    const rOk = await host2.mergeManage({ schemaVersion: SCHEMA_VERSION, action: "retry", taskId: tDirtyTarget.taskId });
    expect(rOk.processed?.[0]?.stage).toBe("MERGED");
    expect(fs.existsSync(path.join(repo, "dt.txt"))).toBe(true);

    // Unmanaged worktree still intact and GitWorktreeManager never deletes user files.
    expect(new GitWorktreeManager(path.join(zimoHome, "worktrees")).removeForTask("nonexistent").removed).toBe(false);
  }, 30_000);
});

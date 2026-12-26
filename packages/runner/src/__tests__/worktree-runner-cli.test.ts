import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_ONLY_RPC_METHODS,
  RUNNER_TOOL_METHODS,
  SCHEMA_VERSION,
} from "@zimo/protocol";
import { buildRunnerTools } from "../agent/tools.js";
import { runDirectTask } from "../cli/direct-orchestrator.js";
import { HostClient } from "../rpc/host-client.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const clients: HostClient[] = [];

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const zimoBin = path.join(repoRoot, "packages/runner/dist/bin/zimo.js");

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
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function initGitRepo(dir: string, branch = "main"): void {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", branch]);
  runGit(dir, ["config", "user.email", "zimo-test@example.com"]);
  runGit(dir, ["config", "user.name", "Zimo Test"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "initial\n", "utf8");
  runGit(dir, ["add", "app.txt"]);
  runGit(dir, ["commit", "-m", "init"]);
}

async function runCli(
  args: string[],
  envExtra: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [zimoBin, ...args], {
      env: { ...process.env, ...envExtra },
      windowsHide: true,
      timeout: 30_000,
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

afterEach(async () => {
  while (clients.length > 0) {
    await clients.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Runner tools & direct-orchestrator parity with default worktree isolation", () => {
  it("never exposes merge_authorize or merge_manage to Runner LLM tools and isolates both entry points by default", async () => {
    const zimoHome = makeTempDir("zimo-run-wt-home-");
    const repo = makeTempDir("zimo-run-wt-repo-");
    initGitRepo(repo, "main");

    const client = new HostClient({
      zimoHome,
      allowedWorkspaces: [repo],
      mockWorkers: true,
      privilegedCli: false,
    });
    clients.push(client);

    // Privilege boundary: merge_authorize MUST be rejected on non-privileged HostClient.
    await expect(
      client.mergeAuthorize({
        action: "grant",
        workspace: repo,
        targetBranch: "main",
        scope: "run",
        runId: "run_x",
      }),
    ).rejects.toMatchObject({ errorCode: "APPROVAL_MISMATCH" });

    // Tool boundary: Runner LLM tools exclude CLI-only & merge methods.
    const tools = buildRunnerTools(client);
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toEqual([...RUNNER_TOOL_METHODS]);
    for (const cliOnly of CLI_ONLY_RPC_METHODS) {
      expect(toolNames).not.toContain(cliOnly);
    }
    expect(toolNames).not.toContain("merge_authorize");
    expect(toolNames).not.toContain("merge_manage");

    // 1. Agent tool entry point omitting useWorktree creates an isolated worktree.
    const createTool = tools.find((t) => t.name === "create_task")!;
    const dispatchTool = tools.find((t) => t.name === "dispatch_task")!;
    const createdToolRes = await createTool.execute("tc-1", {
      goal: "tool task",
      workspace: repo,
      acceptance: ["ok"],
    });
    const toolTaskId = (createdToolRes.details as { taskId: string }).taskId;
    const dispToolRes = await dispatchTool.execute("tc-2", {
      taskId: toolTaskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      prompt: "do tool task",
      wait: true,
    });
    const toolDetails = dispToolRes.details as {
      dispatch: { worktreePath?: string; worktreeBranch?: string; targetBranch?: string };
    };
    expect(toolDetails.dispatch.worktreePath).toBeTruthy();
    expect(toolDetails.dispatch.targetBranch).toBe("main");

    // 2. Direct orchestrator entry point omitting useWorktree also isolates onto a separate worktree.
    const directRes = await runDirectTask(client, {
      workflow: "single",
      worker: "claude",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      prompt: "do direct task",
    });
    expect(directRes.worktreePath).toBeTruthy();
    expect(directRes.worktreePath).not.toBe(toolDetails.dispatch.worktreePath);
    expect(directRes.targetBranch).toBe("main");

    // Neither task is DONE before verified delivery & merge.
    expect((await client.queryTask({ taskId: toolTaskId })).task?.status).toBe("REVIEW");
    expect((await client.queryTask({ taskId: directRes.taskId })).task?.status).toBe("REVIEW");
  });
});

describe("CLI end-to-end: real zimo CLI + real zimo-host processes", () => {
  it("dispatches two parallel tasks via CLI, verifies AWAITING_AUTH -> authorize -> merge, and handles conflict rework/recovery output", async () => {
    const zimoHome = makeTempDir("zimo-cli-e2e-home-");
    const repo = makeTempDir("zimo-cli-e2e-repo-");
    initGitRepo(repo, "main");
    const baseArgs = ["--zimo-home", zimoHome, "--allowed-workspace", repo, "--mock-workers"];

    // Dispatch two isolated tasks concurrently through real CLI + Host subprocesses.
    const [run1, run2] = await Promise.all([
      runCli([
        "run",
        "Task one",
        "--direct",
        "--workflow",
        "single",
        "--worker",
        "codex",
        "--role",
        "developer",
        "--workspace",
        repo,
        "--acceptance",
        "one verified",
        ...baseArgs,
        "--json",
      ]),
      runCli([
        "run",
        "Task two",
        "--direct",
        "--workflow",
        "single",
        "--worker",
        "claude",
        "--role",
        "developer",
        "--workspace",
        repo,
        "--acceptance",
        "two verified",
        ...baseArgs,
        "--json",
      ]),
    ]);
    expect(run1.code).toBe(0);
    expect(run2.code).toBe(0);
    const j1 = JSON.parse(run1.stdout) as { taskId: string; worktreePath: string; worktreeBranch: string };
    const j2 = JSON.parse(run2.stdout) as { taskId: string; worktreePath: string; worktreeBranch: string };
    expect(j1.worktreePath).toBeTruthy();
    expect(j2.worktreePath).toBeTruthy();
    expect(j1.worktreePath).not.toBe(j2.worktreePath);

    // Commit changes in each task's managed worktree (task 1 clean feature, task 2 conflicts with main).
    fs.writeFileSync(path.join(j1.worktreePath, "one.txt"), "one\n", "utf8");
    runGit(j1.worktreePath, ["add", "one.txt"]);
    runGit(j1.worktreePath, ["commit", "-m", "add one"]);

    fs.writeFileSync(path.join(j2.worktreePath, "app.txt"), "from task two\n", "utf8");
    runGit(j2.worktreePath, ["add", "app.txt"]);
    runGit(j2.worktreePath, ["commit", "-m", "conflict app"]);

    // Advance main on app.txt so task 2 hits conflict.
    fs.writeFileSync(path.join(repo, "app.txt"), "from main\n", "utf8");
    runGit(repo, ["add", "app.txt"]);
    runGit(repo, ["commit", "-m", "main edit app"]);

    // Complete task 1 before auth -> AWAITING_AUTH (NOT DONE).
    const c1Wait = await runCli([
      "complete",
      j1.taskId,
      "--criterion",
      "one verified",
      "--evidence-summary",
      "checked one",
      ...baseArgs,
      "--json",
    ]);
    expect(c1Wait.code).toBe(0);
    const c1WaitJson = JSON.parse(c1Wait.stdout) as { completed: boolean; integrationStage: string; taskStatus: string };
    expect(c1WaitJson.completed).toBe(false);
    expect(c1WaitJson.taskStatus).toBe("REVIEW");
    expect(c1WaitJson.integrationStage).toBe("AWAITING_AUTH");

    // Status text & JSON must match.
    const st1Text = await runCli(["status", j1.taskId, ...baseArgs]);
    expect(st1Text.code).toBe(0);
    expect(st1Text.stdout).toContain("REVIEW / AWAITING_AUTH");
    expect(st1Text.stdout).toContain("zimo merge authorize");

    // Authorize task 1 via privileged CLI command and process merge.
    const auth1 = await runCli([
      "merge",
      "authorize",
      "--workspace",
      repo,
      "--target-branch",
      "main",
      "--scope",
      "task",
      "--task",
      j1.taskId,
      ...baseArgs,
      "--json",
    ]);
    expect(auth1.code).toBe(0);
    const proc1 = await runCli(["merge", "process", "--task", j1.taskId, ...baseArgs, "--json"]);
    expect(proc1.code).toBe(0);
    expect(fs.existsSync(path.join(repo, "one.txt"))).toBe(true);

    const st1Done = await runCli(["status", j1.taskId, ...baseArgs]);
    expect(st1Done.stdout).toContain("DONE [MERGED");

    // Authorize task 2 and attempt completion -> conflict REWORK with actionable recovery instructions.
    const auth2 = await runCli([
      "merge",
      "authorize",
      "--workspace",
      repo,
      "--target-branch",
      "main",
      "--scope",
      "task",
      "--task",
      j2.taskId,
      ...baseArgs,
      "--json",
    ]);
    expect(auth2.code).toBe(0);
    const c2Fail = await runCli([
      "complete",
      j2.taskId,
      "--criterion",
      "two verified",
      "--evidence-summary",
      "checked two",
      ...baseArgs,
      "--json",
    ]);
    expect(c2Fail.code).toBe(1);
    const c2Json = JSON.parse(c2Fail.stdout) as {
      completed: boolean;
      integrationStage: string;
      integration: { conflictFiles: string[]; nextAction: string };
    };
    expect(c2Json.completed).toBe(false);
    expect(c2Json.integrationStage).toBe("REWORK");
    expect(c2Json.integration.conflictFiles).toContain("app.txt");
    expect(c2Json.integration.nextAction).toContain("Rework task");

    const st2Text = await runCli(["status", j2.taskId, ...baseArgs]);
    expect(st2Text.stdout).toContain("REVIEW / REWORK");
    expect(st2Text.stdout).toContain("Conflicts: app.txt");
    expect(fs.readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("from main\n");

    // Recovery status JSON includes pendingIntegrations (task 2 in REWORK).
    const rec = await runCli(["status", "--recovery", ...baseArgs, "--json"]);
    expect(rec.code).toBe(0);
    const recJson = JSON.parse(rec.stdout) as { pendingIntegrations: Array<{ taskId: string; stage: string }> };
    expect(recJson.pendingIntegrations.some((i) => i.taskId === j2.taskId && i.stage === "REWORK")).toBe(true);
    expect(SCHEMA_VERSION).toBe(1);
  }, 60_000);
});

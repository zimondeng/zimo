import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Terminal } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedRunnerStreamFn } from "../cli/direct-orchestrator.js";
import { loadZimoConfig } from "../config/config.js";
import { HostClient } from "../rpc/host-client.js";
import { ZimoTuiApp } from "../tui/zimo-tui.js";

class CaptureTerminal implements Terminal {
  columns = 110;
  rows = 36;
  output = "";
  private inputHandler: ((data: string) => void) | null = null;
  private resizeHandler: (() => void) | null = null;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
  }
  stop(): void {
    this.inputHandler = null;
    this.resizeHandler = null;
  }
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.output += data;
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromScreen(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
  get kittyProtocolActive(): boolean {
    return false;
  }
  sendInput(data: string): void {
    this.inputHandler?.(data);
  }
  resize(cols: number, rows: number): void {
    this.columns = cols;
    this.rows = rows;
    this.resizeHandler?.();
  }
}

const tempDirs: string[] = [];
const apps: ZimoTuiApp[] = [];
const clients: HostClient[] = [];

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

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.email", "zimo-test@example.com"]);
  runGit(dir, ["config", "user.name", "Zimo Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# tui test\n", "utf8");
  runGit(dir, ["add", "README.md"]);
  runGit(dir, ["commit", "-m", "init"]);
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.stop();
  }
  while (clients.length > 0) {
    await clients.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("TUI end-to-end with real Host subprocess", () => {
  it("shows REVIEW / AWAITING_AUTH before merge, authorizes & merges via /merge slash commands, and shows DONE [MERGED] consistently with Git", async () => {
    const zimoHome = makeTempDir("zimo-tui-e2e-home-");
    const repo = makeTempDir("zimo-tui-e2e-repo-");
    initGitRepo(repo);

    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [repo],
        runner: {
          provider: "test",
          model: "test-model",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:0/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
        },
      }),
    );

    const makeClient = (privilegedCli: boolean) => {
      const c = new HostClient({
        zimoHome,
        allowedWorkspaces: [repo],
        mockWorkers: true,
        privilegedCli,
      });
      clients.push(c);
      return c;
    };

    const hostClient = makeClient(false);
    const term = new CaptureTerminal();
    const app = new ZimoTuiApp({
      workspace: repo,
      hostClient,
      makePrivilegedClient: () => makeClient(true),
      loadedConfig: loadZimoConfig({ zimoHome, env: { ZIMO_LLM_API_KEY: "dummy" } }),
      terminal: term,
      runnerOverrides: {
        dbPath: path.join(zimoHome, "tui.sqlite"),
        streamFn: createScriptedRunnerStreamFn([
          { text: "Ready." },
        ]),
      },
    });
    apps.push(app);
    await app.start();

    // Create and dispatch an isolated task via Host, commit inside its worktree, and verify acceptance without auth.
    const created = await hostClient.createTask({
      goal: "Add tui.txt",
      workspace: repo,
      acceptance: ["tui file exists"],
    });
    const dispatched = await hostClient.dispatchTask({
      idempotencyKey: "tui-e2e-1",
      taskId: created.taskId,
      worker: "codex",
      role: "developer",
      workspace: repo,
      mode: "workspace-write",
      prompt: "add tui.txt",
    });
    expect(dispatched.worktreePath).toBeTruthy();
    await hostClient.waitForDispatch(dispatched.dispatchId, { taskId: created.taskId });

    fs.writeFileSync(path.join(dispatched.worktreePath!, "tui.txt"), "hello tui\n", "utf8");
    runGit(dispatched.worktreePath!, ["add", "tui.txt"]);
    runGit(dispatched.worktreePath!, ["commit", "-m", "add tui.txt"]);

    const beforeAuth = await hostClient.completeTask({
      taskId: created.taskId,
      checks: [{ criterion: "tui file exists", passed: true, evidenceSummary: "verified", verifiedBy: "reviewer" }],
    });
    expect(beforeAuth.completed).toBe(false);
    expect(beforeAuth.integrationStage).toBe("AWAITING_AUTH");

    // /tasks and /status MUST show REVIEW / AWAITING_AUTH (never DONE before merge!).
    await app.handleSlashCommand(`/tasks`);
    await app.handleSlashCommand(`/status ${created.taskId}`);
    app.tui.renderNow(true);
    expect(term.output).toContain("REVIEW / AWAITING_AUTH");
    expect(term.output).not.toContain("DONE [MERGED");

    // User authorizes & processes merge right inside the TUI.
    await app.handleSlashCommand(`/merge authorize ${created.taskId}`);
    await app.handleSlashCommand(`/merge process ${created.taskId}`);
    await app.handleSlashCommand(`/status ${created.taskId}`);
    app.tui.renderNow(true);

    expect(term.output).toContain("Authorized auto-merge");
    expect(term.output).toContain("DONE [MERGED");
    expect(fs.existsSync(path.join(repo, "tui.txt"))).toBe(true);

    // Restart check: fresh HostClient sees persisted DONE [MERGED] state.
    await app.stop();
    apps.pop();
    const restarted = makeClient(false);
    const persisted = await restarted.queryTask({ taskId: created.taskId });
    expect(persisted.task?.status).toBe("DONE");
    expect(persisted.integration?.stage).toBe("MERGED");
    expect(persisted.integration?.mergedCommit).toBeTruthy();
  }, 45_000);
});

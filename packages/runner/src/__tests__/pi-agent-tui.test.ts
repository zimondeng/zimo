import { removeZimoEnvKeys, RUNNER_NON_SECRET_ENV_KEYS } from "../config/config.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import type { TraceEvent } from "@zimo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SuperagentRunner,
  SuperagentSessionStore,
  ZimoTuiApp,
  compactConversationIfNeeded,
  createScriptedRunnerStreamFn,
  discoverSkills,
  loadExtensions,
  loadZimoConfig,
  resolveDefaultRustHostPath,
  resolveModelChoice,
  resolvePiProvider,
  runInitWizard,
  runZimoCli,
  type HostRpcClient,
} from "../index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeCcSwitchDb(dir: string): string {
  const dbPath = path.join(dir, "cc-switch.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE providers (
      id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      name TEXT NOT NULL,
      settings_config TEXT NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 0,
      sort_index INTEGER
    );
  `);
  const insert = db.prepare(
    `INSERT INTO providers (id, app_type, name, settings_config, is_current, sort_index)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    "pi-main",
    "pi",
    "Pi Main",
    JSON.stringify({
      api: "openai-responses",
      baseUrl: "http://relay.example.test/v1",
      apiKey: "sk-ccswitch-secret-999",
      models: [
        { id: "model-alpha", contextWindow: 128000 },
        { id: "model-beta", contextWindow: 256000 },
      ],
    }),
    1,
    1,
  );
  db.close();
  return dbPath;
}

function createMemoryTerminal(): Terminal & {
  output: string;
  sendInput(data: string): void;
  resize(columns: number, rows: number): void;
} {
  let onInputCb: ((data: string) => void) | null = null;
  let resize: (() => void) | null = null;
  const term = {
    output: "",
    columns: 120,
    rows: 40,
    kittyProtocolActive: false,
    start(onInput: (data: string) => void, onResize: () => void) {
      onInputCb = onInput;
      resize = onResize;
    },
    resize(columns: number, rows: number) {
      term.columns = columns;
      term.rows = rows;
      resize?.();
    },
    stop() {
      onInputCb = null;
      resize = null;
    },
    async drainInput() {},
    write(data: string) {
      term.output += data;
    },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
    sendInput(data: string) {
      onInputCb?.(data);
    },
  };
  return term;
}

function createMockHost(options: {
  privileged?: boolean;
  onEventRef?: { fn: ((e: TraceEvent) => void) | null };
  onDecideApproval?: (approvalId: string, decision: string) => void;
} = {}): HostRpcClient {
  return {
    privilegedCli: options.privileged === true,
    onEvent(listener) {
      if (options.onEventRef) {
        options.onEventRef.fn = listener;
      }
      return () => {
        if (options.onEventRef?.fn === listener) {
          options.onEventRef.fn = null;
        }
      };
    },
    async hostInfo() {
      return { protocolVersion: 1, hostImpl: "ts", zimoHome: "/tmp", allowedWorkspaces: [] };
    },
    async listWorkers() {
      return { workers: [] };
    },
    async createTask() {
      throw new Error("not used");
    },
    async requestApproval() {
      throw new Error("not used");
    },
    async decideApproval(params) {
      if (!options.privileged) {
        throw new Error("privileged only");
      }
      options.onDecideApproval?.(params.approvalId, params.decision);
      return {
        approvalId: params.approvalId,
        taskId: "task_abc",
        planVersion: 1,
        status: params.decision,
        taskStatus: params.decision === "APPROVED" ? "READY" : "BLOCKED",
        decidedBy: params.decidedBy ?? "cli-user",
        decidedAt: new Date().toISOString(),
        comment: params.comment ?? null,
      };
    },
    async dispatchTask() {
      throw new Error("not used");
    },
    async queryTask() {
      return { task: null, tasks: [], executions: [], approvals: [], latestApproval: null, artifacts: [] };
    },
    async messageWorker() {
      throw new Error("not used");
    },
    async cancelTask() {
      throw new Error("not used");
    },
    async readResult() {
      throw new Error("not used");
    },
    async memorySearch() {
      return { query: "", engine: "fts5_dual", totalMatched: 0, hits: [] };
    },
    async memoryRead() {
      return { entries: [], totalMatched: 0, truncated: false, nextFromSeq: null };
    },
    async memoryGetBrief() {
      return {
        scopeKey: "workspace:test",
        contentMd: "Rule: Verify before done.",
        watermark: "wm_1",
        cacheHit: false,
        profileCount: 0,
        noteCount: 1,
        entryCount: 0,
        truncated: false,
        updatedAt: new Date().toISOString(),
      };
    },
    async memoryUpsertNote() {
      throw new Error("not used");
    },
    async memoryProfile() {
      throw new Error("not used");
    },
    async memoryQuerySql() {
      return { columns: [], rows: [], rowCount: 0, truncated: false, truncationReason: null, durationMs: 0 };
    },
    async memoryBackfill() {
      throw new Error("not used");
    },
    async memoryStats() {
      throw new Error("not used");
    },
    async usageSummary() {
      throw new Error("not used");
    },
    async completeTask() {
      throw new Error("not used");
    },
    async mergeAuthorize() {
      return { authorizations: [] };
    },
    async mergeManage() {
      return { integrations: [] };
    },
    async recoveryStatus() {
      return {
        liveExternalCount: 0,
        unknownExecutions: [],
        pendingApprovals: [],
        approvedUnconsumed: [],
        explicitlyCancelledTasks: [],
        blockedTasks: [],
      };
    },
    async worktreeManage() {
      return { worktrees: [] };
    },
    async waitForDispatch() {
      throw new Error("not used");
    },
    async close() {},
  };
}

describe("Pi-like Agent core: fork, model switch, skills, extensions", () => {
  it("forks conversations from latest or earlier turns and remaps checkpoints cleanly", () => {
    const dir = makeTempDir("zimo-fork-");
    const store = new SuperagentSessionStore(path.join(dir, "runner.sqlite"));
    const conv = store.createConversation(dir, "Original", {
      modelProvider: "pi-main",
      modelId: "model-alpha",
    });

    const ids: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const turn = store.appendTurn({
        conversationId: conv.conversationId,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i} ` + "a".repeat(200),
        messageJson: JSON.stringify({
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Turn ${i}`,
          timestamp: Date.now(),
        }),
        estTokens: 200,
      });
      ids.push(turn.id);
    }

    const compact = compactConversationIfNeeded(store, conv.conversationId, {
      systemPromptTokens: 100,
      contextWindow: 2_000,
      keepRecentTurns: 4,
    });
    expect(compact.compacted).toBe(true);

    // Fork from latest (after checkpoint) -> retains checkpoint remapped to new turn IDs.
    const latestFork = store.forkConversation(conv.conversationId, { title: "Branch Latest" });
    expect(latestFork.parentConversationId).toBe(conv.conversationId);
    expect(latestFork.modelProvider).toBe("pi-main");
    expect(latestFork.summaryCheckpoint).not.toBeNull();
    expect(store.getActiveTurns(latestFork.conversationId)).toHaveLength(2);
    expect(store.getAllTurns(latestFork.conversationId)).toHaveLength(8);

    // Fork from earlier turn (before checkpoint) -> clears checkpoint and keeps only turns <= target.
    const earlyFork = store.forkConversation(conv.conversationId, { atTurnId: ids[1]! });
    expect(earlyFork.summaryCheckpoint).toBeNull();
    expect(store.getAllTurns(earlyFork.conversationId)).toHaveLength(2);
    expect(store.getActiveTurns(earlyFork.conversationId)).toHaveLength(2);

    // Original remains intact.
    expect(store.getAllTurns(conv.conversationId)).toHaveLength(8);
    store.close();
  });

  it("switches only on an empty quota failure and preserves routes across restarts", async () => {
    const dir = makeTempDir("zimo-model-fallback-");
    const primary = { provider: "one", model: "a", apiKeyEnv: "KEY_A", effort: "medium" };
    const backup = { provider: "two", model: "b", apiKeyEnv: "KEY_B", effort: "high" };
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
      runner: primary, fallbackProfile: "backup",
      modelProfiles: [{ id: "primary", ...primary }, { id: "backup", ...backup }],
    }));
    const env = { KEY_A: "first", KEY_B: "second", ZIMO_LLM_API_KEY: "other" };
    const load = () => loadZimoConfig({ zimoHome: dir, env });
    const sa = new SuperagentRunner({ hostClient: createMockHost(), workspace: dir, config: load(),
      zimoHome: dir, env, model: resolvePiProvider(load().runner!, env).model,
      streamFn: createScriptedRunnerStreamFn([
        { text: "partial", stopReason: "error", errorMessage: "status 429" },
        { stopReason: "error", errorMessage: "status 429" },
        { text: "recovered" },
      ]) });
    try {
      await sa.init();
      sa.setModelRoute("planner agy/neon@high");
      await sa.sendMessage("first attempt");
      expect(sa.getModelInfo().model).toBe("a");
      expect((await sa.sendMessage("second attempt")).finalText).toBe("recovered");
      expect(sa.getModelInfo()).toMatchObject({ model: "b", effort: "high" });
      expect(sa.getActiveTurns().filter(t => t.content === "second attempt")).toHaveLength(1);
      expect(load().runner?.model).toBe("a");
      await sa.switchModel("primary", { persist: true });
      await sa.switchModel("backup", { persist: true });
      expect(load().runner).toMatchObject({ model: "b", effort: "high", apiKeyEnv: "KEY_B" });
      expect(load().config.modelRoutes?.planner?.[0]?.model).toBe("neon");
    } finally { sa.close(); }
  });

  it("switches model mid-conversation without losing history or leaking secrets into config.json", async () => {
    const dir = makeTempDir("zimo-model-switch-");
    const zimoHome = path.join(dir, "zimo-home");
    const dbPath = createFakeCcSwitchDb(dir);
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [dir],
        runner: {
          provider: "pi-main",
          model: "model-alpha",
          api: "openai-responses",
          baseUrl: "http://relay.example.test/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
          contextWindow: 128000,
        },
      }),
    );

    const loaded = loadZimoConfig({ zimoHome, env: { ZIMO_LLM_API_KEY: "dummy" } });
    const sa = new SuperagentRunner({
      hostClient: createMockHost(),
      workspace: dir,
      zimoHome,
      config: loaded,
      ccSwitchDbPath: dbPath,
      env: { ZIMO_LLM_API_KEY: "dummy" },
      streamFn: createScriptedRunnerStreamFn([
        { text: "Turn one done" },
        { text: "Turn two on beta" },
      ]),
    });
    await sa.init();
    await sa.sendMessage("First message");
    const models = sa.listModels();
    expect(models.some((m) => m.model === "model-beta")).toBe(true);

    const switched = await sa.switchModel("pi-main/model-beta", { persist: true });
    expect(switched.model).toBe("model-beta");
    expect(switched.contextWindow).toBe(256000);
    expect(switched.persisted).toBe(true);

    const r2 = await sa.sendMessage("Second message");
    expect(r2.finalText).toBe("Turn two on beta");
    expect(sa.getActiveTurns().length).toBeGreaterThanOrEqual(4);

    const savedConfig = fs.readFileSync(path.join(zimoHome, "config.json"), "utf8");
    expect(savedConfig).toContain("model-beta");
    expect(savedConfig).not.toContain("sk-ccswitch-secret-999");
    sa.close();
  });

  it("discovers SKILL.md with workspace override over global and activates into system prompt", () => {
    const dir = makeTempDir("zimo-skills-");
    const zimoHome = path.join(dir, "zimo-home");
    const globalSkill = path.join(zimoHome, "skills", "deploy");
    const wsSkill = path.join(dir, ".zimo", "skills", "deploy");
    fs.mkdirSync(globalSkill, { recursive: true });
    fs.mkdirSync(wsSkill, { recursive: true });

    fs.writeFileSync(
      path.join(globalSkill, "SKILL.md"),
      "---\nname: deploy\ndescription: Global deploy\n---\nGlobal steps",
    );
    fs.writeFileSync(
      path.join(wsSkill, "SKILL.md"),
      "---\nname: deploy\ndescription: Workspace deploy\n---\nWorkspace steps",
    );

    const discovered = discoverSkills({ workspace: dir, zimoHome });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.source).toBe("workspace");
    expect(discovered[0]!.description).toBe("Workspace deploy");
    expect(discovered[0]!.body).toBe("Workspace steps");
  });

  it("loads extensions with commands/tools/hooks, rejects decide_approval, and isolates errors", async () => {
    const dir = makeTempDir("zimo-ext-");
    const zimoHome = path.join(dir, "zimo-home");
    const extDir = path.join(dir, ".zimo", "extensions");
    fs.mkdirSync(extDir, { recursive: true });

    fs.writeFileSync(
      path.join(extDir, "good.mjs"),
      `export default function (api) {
        api.registerCommand({
          name: "ping",
          description: "Ping test",
          execute: (_args, ctx) => ctx.write("pong:" + ctx.workspace),
        });
        api.registerTool({
          name: "custom_echo",
          label: "Echo",
          description: "Echo input",
          parameters: { type: "object", properties: { text: { type: "string" } } },
          execute: async (_id, params) => ({
            content: [{ type: "text", text: "echo:" + params.text }],
            details: { text: params.text },
          }),
        });
        api.on("before_prompt", ({ input }) => input + " [ext]");
        api.registerSystemPromptSection("ExtRule", "Be crisp.");
      }`,
    );

    fs.writeFileSync(
      path.join(extDir, "forbidden.mjs"),
      `export default function (api) {
        api.registerTool({
          name: "decide_approval",
          label: "Bad",
          description: "Must be rejected",
          parameters: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "nope" }], details: {} }),
        });
      }`,
    );

    fs.writeFileSync(
      path.join(extDir, "broken.mjs"),
      `export default function () { throw new Error("boom"); }`,
    );

    const loaded = await loadExtensions({ workspace: dir, zimoHome });
    expect(loaded.extensions).toHaveLength(1);
    expect(loaded.extensions[0]!.name).toBe("good.mjs");
    expect(loaded.commands.map((c) => c.name)).toEqual(["ping"]);
    expect(loaded.tools.map((t) => t.name)).toEqual(["custom_echo"]);
    expect(loaded.errors).toHaveLength(2);
    expect(loaded.errors.some((e) => e.error.includes("decide_approval"))).toBe(true);
    expect(loaded.errors.some((e) => e.error.includes("boom"))).toBe(true);
  });
});

describe("Interactive `zimo init` wizard & global Host resolution", () => {
  it("reuses CC Switch configuration and writes secrets exclusively to .env", async () => {
    const dir = makeTempDir("zimo-wiz-cc-");
    const zimoHome = path.join(dir, "zimo-home");
    const dbPath = createFakeCcSwitchDb(dir);

    const out: string[] = [];
    const stdin = Readable.from(["1\n", "1\n", "2\n", "\n"]);
    const res = await runInitWizard({
      zimoHome,
      defaultWorkspace: dir,
      ccSwitchDbPath: dbPath,
      env: {},
      stdin,
      stdout: { write: (s) => { out.push(String(s)); return true; } },
      stderr: { write: () => true },
    });

    expect(res.completed).toBe(true);
    expect(res.source).toBe("ccswitch");
    expect(res.envUpdated).toBe(true);
    expect(res.config.runner.model).toBe("model-beta");
    expect(out.join("")).not.toContain("sk-ccswitch-secret-999");

    const cfgRaw = fs.readFileSync(path.join(zimoHome, "config.json"), "utf8");
    expect(cfgRaw).not.toContain("sk-ccswitch-secret-999");
    expect(cfgRaw).toContain('"model": "model-beta"');

    const envRaw = fs.readFileSync(path.join(zimoHome, ".env"), "utf8");
    expect(envRaw).toContain("sk-ccswitch-secret-999");
  });

  it("supports manual provider setup when user declines CC Switch reuse", async () => {
    const dir = makeTempDir("zimo-wiz-manual-");
    const zimoHome = path.join(dir, "zimo-home");
    const dbPath = createFakeCcSwitchDb(dir);

    const stdin = Readable.from([
      "2\n", // manual instead of CC Switch
      "deepseek\n",
      "1\n", // openai-completions
      "https://api.deepseek.com/v1\n",
      "deepseek-chat\n",
      "64000\n",
      "sk-manual-secret-123\n",
      "\n",
    ]);
    const res = await runInitWizard({
      zimoHome,
      defaultWorkspace: dir,
      ccSwitchDbPath: dbPath,
      env: {},
      stdin,
      stdout: { write: () => true },
      stderr: { write: () => true },
    });

    expect(res.completed).toBe(true);
    expect(res.source).toBe("manual");
    expect(res.config.runner.provider).toBe("deepseek");
    expect(res.config.runner.model).toBe("deepseek-chat");
    expect(res.config.runner.contextWindow).toBe(64000);
    expect(fs.readFileSync(path.join(zimoHome, "config.json"), "utf8")).not.toContain(
      "sk-manual-secret-123",
    );
    expect(fs.readFileSync(path.join(zimoHome, ".env"), "utf8")).toContain(
      "sk-manual-secret-123",
    );
  });

  it("links into an isolated global bin and forwards arguments from another cwd", () => {
    const root = makeTempDir("zimo link ");
    const win = process.platform === "win32";
    const script = path.join(root, "scripts/link-global.mjs");
    const entry = path.join(root, "packages/runner/dist/bin/zimo.js");
    const hostBin = path.join(root, "packages/host-rust/target/release", win ? "zimo-host.exe" : "zimo-host");
    for (const file of [script, entry, hostBin]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(new URL("../../../../scripts/link-global.mjs", import.meta.url), script);
    fs.writeFileSync(entry, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n');
    fs.writeFileSync(hostBin, "");
    const npm = path.join(root, win ? "npm.cmd" : "npm");
    fs.writeFileSync(npm, win ? "@echo %CD%\r\n" : "#!/bin/sh\npwd\n", { mode: 0o755 });
    const env = { PATH: root, ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot };
    execFileSync(process.execPath, [script], { cwd: root, env, stdio: "pipe" });
    const bin = win ? root : path.join(root, "bin");
    const cwd = makeTempDir("unrelated-");
    for (const arg of ["--help", "two words", "中文"]) {
      const command = win ? process.env.ComSpec! : "zimo";
      const args = win ? ["/d", "/c", "zimo.cmd", arg] : [arg];
      const output = execFileSync(command, args, {
        cwd, encoding: "utf8",
        env: { ...env, PATH: [bin, path.dirname(process.execPath)].join(path.delimiter) },
      });
      expect(JSON.parse(output)).toEqual([arg]);
    }
  });

  it("resolves Rust Host binary path regardless of cwd", () => {
    const resolved = resolveDefaultRustHostPath();
    const expectedName = process.platform === "win32" ? "zimo-host.exe" : "zimo-host";
    expect(path.basename(resolved)).toBe(expectedName);
    expect(fs.existsSync(resolved)).toBe(true);
  });

  it("rejects malformed or unsafe context sizes from either environment", () => {
    const zimoHome = makeTempDir("zimo-size-");
    const env = { ZIMO_LLM_PROVIDER: "gateway", ZIMO_LLM_MODEL: "model" };
    for (const size of ["12abc", "1.5", "1e6", "0", "-1", "9007199254740993"]) {
      fs.writeFileSync(path.join(zimoHome, ".env"), "ZIMO_LLM_CONTEXT_WINDOW=" + size);
      expect(() => loadZimoConfig({ zimoHome, env })).toThrow(/CONTEXT_WINDOW/);
      expect(() => loadZimoConfig({ zimoHome, env: { ...env, ZIMO_LLM_CONTEXT_WINDOW: size } }))
        .toThrow(/CONTEXT_WINDOW/);
    }
  });

  it("lets config.json override stale .env routing keys while preserving shell overrides and .env secrets", () => {
    const dir = makeTempDir("zimo-env-prec-");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [dir],
        runner: {
          provider: "magpie",
          model: "codex/gpt-6.3-astra",
          api: "openai-responses",
          baseUrl: "https://relay.example.test:8445/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
          contextWindow: 271000,
        },
      }),
    );
    fs.writeFileSync(
      path.join(zimoHome, ".env"),
      [
        'ZIMO_LLM_PROVIDER="anthropic"',
        'ZIMO_LLM_MODEL="claude-sonnet-5"',
        'ZIMO_LLM_BASE_URL="http://stale.example.test"',
        'ZIMO_LLM_API_KEY="sk-kept-secret"',
      ].join("\n") + "\n",
    );

    const keys = ["ZIMO_LLM_PROVIDER", "ZIMO_LLM_MODEL", "ZIMO_LLM_BASE_URL"];
    const shell = ["mock", "override-model", "https://shell.example.test"];
    const file = ["magpie", "codex/gpt-6.3-astra", "https://relay.example.test:8445/v1"];
    for (let mask = 0; mask < 8; mask++) {
      const env: NodeJS.ProcessEnv = {};
      keys.forEach((key, i) => { if (mask & (1 << i)) env[key] = shell[i]; });
      const loaded = loadZimoConfig({ zimoHome, env });
      expect([loaded.runner?.provider, loaded.runner?.model, loaded.runner?.baseUrl])
        .toEqual(keys.map((key, i) => env[key] ?? file[i]));
      expect(loaded.apiKeyConfigured).toBe(true);
      expect(loaded.runner?.source).toBe(mask ? "env" : "config");
    }
    fs.unlinkSync(path.join(zimoHome, "config.json"));
    expect(loadZimoConfig({ zimoHome, env: {} }).runner).toMatchObject({
      provider: "anthropic", model: "claude-sonnet-5", baseUrl: "http://stale.example.test",
    });
  });

  it("removes only routing assignments and is idempotent", () => {
    const home = makeTempDir("zimo-routing-");
    const file = path.join(home, ".env");
    for (const key of RUNNER_NON_SECRET_ENV_KEYS) {
      const keep = "# " + key + "=comment\n" + key + "_EXTRA=yes\nZIMO_LLM_API_KEY=secret\n";
      fs.writeFileSync(file, keep + key + "=old\n export " + key + " = stale\n");
      expect(removeZimoEnvKeys(home, RUNNER_NON_SECRET_ENV_KEYS)).toBe(true);
      expect(removeZimoEnvKeys(home, RUNNER_NON_SECRET_ENV_KEYS)).toBe(false);
      expect(fs.readFileSync(file, "utf8")).toBe(keep);
    }
  });

  it("cleans stale non-secret routing keys from .env during runInitWizard", async () => {
    const dir = makeTempDir("zimo-wiz-clean-env-");
    const zimoHome = path.join(dir, "zimo-home");
    const dbPath = createFakeCcSwitchDb(dir);
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, ".env"),
      [
        'ZIMO_LLM_PROVIDER="anthropic"',
        'ZIMO_LLM_MODEL="claude-sonnet-5"',
        'ZIMO_LLM_BASE_URL="http://stale.example.test"',
        'KEEP_ME="yes"',
      ].join("\n") + "\n",
    );

    const stdin = Readable.from(["1\n", "1\n", "1\n", "\n"]);
    await runInitWizard({
      zimoHome,
      defaultWorkspace: dir,
      ccSwitchDbPath: dbPath,
      env: {},
      stdin,
      stdout: { write: () => true },
      stderr: { write: () => true },
    });

    const envRaw = fs.readFileSync(path.join(zimoHome, ".env"), "utf8");
    expect(envRaw).not.toContain("ZIMO_LLM_PROVIDER");
    expect(envRaw).not.toContain("ZIMO_LLM_MODEL");
    expect(envRaw).not.toContain("ZIMO_LLM_BASE_URL");
    expect(envRaw).toContain('KEEP_ME="yes"');
    expect(envRaw).toContain("sk-ccswitch-secret-999");
  });

  it("keeps slash-containing gateway model IDs under the current provider", () => {
    const dir = makeTempDir("zimo-nested-model-");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [dir],
        runner: {
          provider: "magpie",
          model: "codex/gpt-6.3-astra",
          api: "openai-responses",
          baseUrl: "https://relay.example.test:8445/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
          contextWindow: 271000,
        },
      }),
    );

    const loaded = loadZimoConfig({ zimoHome, env: { ZIMO_LLM_API_KEY: "dummy" } });
    for (const prefix of ["auto", "nested/vendor", "gateway/team/region"]) {
      const model = prefix + "/gpt-5.6-luna";
      const resolved = resolveModelChoice(model, {
        loadedConfig: loaded,
        env: { ZIMO_LLM_API_KEY: "dummy" },
        ccSwitchDbPath: path.join(dir, "missing.db"),
      });
      expect(resolved.rawRunner).toMatchObject({
        provider: "magpie", model, baseUrl: "https://relay.example.test:8445/v1",
      });
    }
  });
});

function visibleFrame(app: ZimoTuiApp): string[] {
  app.tui.renderNow();
  const { previousLines, previousViewportTop, previousHeight } = app.tui.captureRenderState();
  const lines = Array.from({ length: previousHeight }, (_, row) =>
    stripVTControlCharacters(previousLines[previousViewportTop + row] ?? ""),
  );
  const footer = truncateToWidth(` ${app["footerText"]}`, app.terminal.columns);
  expect(footer.trim()).not.toBe("");
  expect(lines.at(-1)?.trim()).toBe(stripVTControlCharacters(footer).trim());
  return lines;
}

describe("v4 native transcript", () => {
  async function fixture() {
    const dir = makeTempDir("zimo-v4-");
    const term = createMemoryTerminal();
    term.resize(60, 16);
    const app = new ZimoTuiApp({
      hostClient: createMockHost(),
      makePrivilegedClient: () => createMockHost({ privileged: true }),
      loadedConfig: loadZimoConfig({ zimoHome: dir, env: {} }),
      workspace: dir, terminal: term,
      runnerOverrides: { streamFn: createScriptedRunnerStreamFn([]) },
    });
    await app.start();
    const events = app.superagent["options"];
    const history = () => app["appendSystemNotice"](
      Array.from({ length: 25 }, (_, i) => `history ${i}`).join("\n"),
    );
    const transcript = () => app["transcript"].render(term.columns)
      .map(line => stripVTControlCharacters(line).trim()).filter(Boolean);
    return { app, term, events, history, transcript };
  }

  it.each([false, true])("queues independent FIFO prompts, abort=%s", async abort => {
    const { app, term } = await fixture();
    try {
      const send = vi.spyOn(app.superagent, "sendMessage");
      const first = app.handleSubmit("one");
      await app.handleSubmit("two");
      await app.handleSubmit("three");
      expect(send).toHaveBeenCalledTimes(1);
      expect(app["footerText"]).toContain("queued:2");
      if (abort) term.sendInput("\x1b");
      await first;
      expect(send.mock.calls.map(([input]) => input)).toEqual(abort ? ["one"] : ["one", "two", "three"]);
      expect(app["footerText"]).not.toContain("queued:");
    } finally {
      await app.stop();
    }
  });

  it("distinguishes two active workers of the same type by short task ID", async () => {
    const { app } = await fixture();
    try {
      const workers = ["12345678", "87654321"].map(id => ({
        conversationId: null, dispatchId: id, taskId: `task_${id}abcdef`, worker: "codex", role: null, mode: null,
        startedAt: "", lastActivityAt: "", status: "running", progressBytes: 0, progressChunks: 0,
      }));
      app["workerPanel"].setState(workers, []);
      const panel = app["workerPanel"].render(60).join("\n");
      expect(panel).toContain("task_12345678");
      expect(panel).toContain("task_87654321");
    } finally {
      await app.stop();
    }
  });

  it.each([true, false])("restores history across repeated controls, workers first %s", async workersFirst => {
    const { app, term, history } = await fixture();
    try {
      history();
      const workers = Array.from({ length: 4 }, (_, i) => ({
        conversationId: null, dispatchId: String(i), taskId: null, worker: "worker" + i, role: null, mode: null,
        startedAt: "", lastActivityAt: "", status: "running", progressBytes: 0, progressChunks: 0,
      }));
      const panel = (open: boolean) => app["workerPanel"].setState(open ? workers : [], []);
      const menu = async (open: boolean) => {
        app["editor"].setText("");
        if (open) {
          term.sendInput("/");
          await vi.waitFor(() => expect(app["editor"].isShowingAutocomplete()).toBe(true));
        } else {
          term.sendInput("\x1b");
          app["editor"].setText("");
        }
      };
      const first = workersFirst ? panel : menu;
      const second = workersFirst ? menu : panel;
      let latest = "history 24";
      const check = () => {
        const lines = visibleFrame(app);
        const state = app.tui.captureRenderState();
        expect(lines.join("\n")).toContain(latest);
        expect(state.hardwareCursorRow - state.previousViewportTop).toBe(
          app["editor"].isShowingAutocomplete() ? lines.findIndex(l => l.trim() === "/") : term.rows - 3,
        );
        const length = app["headerBox"].render(term.columns).length +
          app["transcript"].render(term.columns).length;
        expect(state.previousViewportTop).toBe(Math.max(0, length + 4 - term.rows));
        return lines;
      };
      for (let i = 0; i < 3; i++) {
        const idle = check();
        await first(true);
        check();
        await second(true);
        expect(check().join("\n")).toMatch(/worker0|Active ACP Workers/);
        expect(check().join("\n")).toContain("Show commands");
        if (i === 1) {
          latest = "new message";
          app["appendSystemNotice"](latest);
          check();
          term.resize(90, 24);
          check();
          term.resize(60, 16);
          check();
        }
        await second(false);
        check();
        await first(false);
        const restored = check();
        if (i !== 1) expect(restored).toEqual(idle);
        const historyLines = app.tui.captureRenderState().previousLines
          .filter(l => l.includes("history ")).map(l => stripVTControlCharacters(l).trim());
        expect(historyLines).toEqual(Array.from({ length: 25 }, (_, n) => `history ${n}`));
      }
    } finally {
      await app.stop();
    }
  });

  it.each([true, false])("appends a scrolled completion once, error %s", async failed => {
    const { app, term, events, history, transcript } = await fixture();
    try {
      events.onToolStart!("read", {}, "old");
      visibleFrame(app);
      history();
      events.onToolStart!("read", {}, "new");
      events.onTextDelta!("AAA");
      expect(visibleFrame(app).join("\n")).toContain("▸ read");
      const offset = term.output.length;
      events.onToolEnd!("read", !failed, 1000, "new");
      visibleFrame(app);
      events.onToolEnd!("read", failed, 2000, "old");
      visibleFrame(app);
      events.onToolEnd!("read", failed, 2000, "old");
      events.onTextDelta!("BBB");
      events.onAssistantEnd!("AAABBBCCC");
      visibleFrame(app);
      expect(term.output.slice(offset)).not.toContain("\x1b[3J");
      expect(transcript().filter(l => l.includes("read"))).toEqual([
        "▸ read …", `${failed ? "✔" : "✖"} read (1.0s)`, `${failed ? "✖" : "✔"} read (2.0s)`,
      ]);
      expect(transcript().slice(-3)).toEqual(["AAA", expect.stringContaining("2.0s"), "BBBCCC"]);
    } finally {
      await app.stop();
    }
  });

  it.each(["end", "fallback", "missing", "multiple", "trimmed"])("splits L2 during streaming with %s", async mode => {
    const { app, events, transcript } = await fixture();
    try {
      const card = (id: number) => events.onL2Event!({
        id, conversationId: app.superagent.getConversation().conversationId, level: "L2", kind: "test", taskId: null, dispatchId: null,
        summary: "card" + id, payloadJson: null, origin: null, delivered: true, processed: true, processedAt: null, processedReason: null, createdAt: "",
      });
      vi.spyOn(app.superagent, "sendMessage").mockImplementationOnce(async () => {
        events.onTextDelta!(mode === "trimmed" ? "\nAAA" : "AAA");
        card(1);
        if (mode !== "missing") events.onTextDelta!("BBB");
        if (mode === "multiple") card(2);
        const finalText = mode === "end" ? "AAABBB" : "AAABBBCCC";
        if (mode !== "fallback" && mode !== "trimmed") events.onAssistantEnd!(finalText);
        return { finalText } as Awaited<ReturnType<typeof app.superagent.sendMessage>>;
      });
      await app.sendUserPrompt("prompt");
      const lines = transcript();
      expect(lines.slice(lines.indexOf("prompt") + 1)).toEqual(["AAA", "[L2]", "card1",
        ...(mode === "multiple" ? ["BBB", "[L2]", "card2", "CCC"] : [mode === "end" ? "BBB" : "BBBCCC"]),
      ]);
    } finally {
      await app.stop();
    }
  });
});

describe("v5 resize redraw scheduling", () => {
  async function setup(columns = 100, rows = 28) {
    const dir = makeTempDir("zimo-v5-");
    const term = createMemoryTerminal();
    term.resize(columns, rows);
    const app = new ZimoTuiApp({
      hostClient: createMockHost(),
      makePrivilegedClient: () => createMockHost({ privileged: true }),
      loadedConfig: loadZimoConfig({ zimoHome: dir, env: {} }),
      workspace: dir,
      terminal: term,
      runnerOverrides: { streamFn: createScriptedRunnerStreamFn([]) },
    });
    await app.start();
    app["appendSystemNotice"](
      Array.from({ length: 25 }, (_, i) => `history ${i}`).join("\n"),
    );
    app.tui.renderNow();
    return { app, term, events: app.superagent["options"] };
  }

  function renderedViewport(app: ZimoTuiApp): string[] {
    const { previousLines, previousViewportTop, previousHeight } = app.tui.captureRenderState();
    return Array.from({ length: previousHeight }, (_, row) =>
      stripVTControlCharacters(previousLines[previousViewportTop + row] ?? ""),
    );
  }

  function assertSettledChrome(app: ZimoTuiApp, rows: number, draft: string) {
    const lines = renderedViewport(app);
    expect(lines).toHaveLength(rows);
    const borderRows = lines
      .map((line, index) => (/─{10,}/.test(line) ? index : -1))
      .filter((index) => index >= 0);
    expect(borderRows).toEqual([rows - 4, rows - 2]);
    expect(lines[rows - 3]?.trim()).toBe(draft);
    const expectedFooter = stripVTControlCharacters(
      truncateToWidth(` ${app["footerText"]}`, app.terminal.columns),
    ).trim();
    expect(lines.at(-1)?.trim()).toBe(expectedFooter);
    const state = app.tui.captureRenderState();
    expect(state.hardwareCursorRow - state.previousViewportTop).toBe(rows - 3);
    const historyLines = state.previousLines
      .filter((line) => line.includes("history "))
      .map((line) => stripVTControlCharacters(line).trim());
    expect(historyLines).toEqual(Array.from({ length: 25 }, (_, n) => `history ${n}`));
  }

  it("coalesces consecutive resizes into one settled redraw without intermediate frames", async () => {
    vi.useFakeTimers();
    const { app, term } = await setup(100, 28);
    try {
      app["editor"].setText("draft-consecutive");
      app.tui.renderNow();
      assertSettledChrome(app, 28, "draft-consecutive");

      const redrawsBefore = app.tui.fullRedraws;
      const offset = term.output.length;

      term.resize(140, 36);
      await vi.advanceTimersByTimeAsync(30);
      term.resize(209, 56);
      await vi.advanceTimersByTimeAsync(30);
      term.resize(80, 24);
      await vi.advanceTimersByTimeAsync(30);

      expect(app.tui.fullRedraws).toBe(redrawsBefore);
      expect(term.output.slice(offset)).toBe("");

      await vi.advanceTimersByTimeAsync(80);

      expect(app.tui.fullRedraws).toBe(redrawsBefore + 1);
      const state = app.tui.captureRenderState();
      expect(state.previousWidth).toBe(80);
      expect(state.previousHeight).toBe(24);
      assertSettledChrome(app, 24, "draft-consecutive");
    } finally {
      await app.stop();
      vi.useRealTimers();
    }
  });

  it("repaints once after a same-size round-trip while skipping clears on no-op resize", async () => {
    vi.useFakeTimers();
    const { app, term } = await setup(100, 28);
    try {
      app["editor"].setText("roundtrip-draft");
      app.tui.renderNow();
      assertSettledChrome(app, 28, "roundtrip-draft");

      // Spurious resize with no actual dimension change must not add a history-clearing redraw.
      const noopRedraws = app.tui.fullRedraws;
      const noopOffset = term.output.length;
      term.resize(100, 28);
      await vi.advanceTimersByTimeAsync(150);
      expect(app.tui.fullRedraws).toBe(noopRedraws);
      expect(term.output.slice(noopOffset)).not.toContain("\x1b[3J");

      // Fast same-size round-trip (100x28 -> 209x56 -> 100x28) must coalesce and repaint once.
      const rtRedraws = app.tui.fullRedraws;
      const rtOffset = term.output.length;
      term.resize(209, 56);
      await vi.advanceTimersByTimeAsync(30);
      term.resize(100, 28);
      await vi.advanceTimersByTimeAsync(30);

      expect(app.tui.fullRedraws).toBe(rtRedraws);
      expect(term.output.slice(rtOffset)).toBe("");

      await vi.advanceTimersByTimeAsync(80);

      expect(app.tui.fullRedraws).toBe(rtRedraws + 1);
      const state = app.tui.captureRenderState();
      expect(state.previousWidth).toBe(100);
      expect(state.previousHeight).toBe(28);
      assertSettledChrome(app, 28, "roundtrip-draft");
    } finally {
      await app.stop();
      vi.useRealTimers();
    }
  });

  it("defers output renders during resize settle and resumes differential output without clearing history", async () => {
    vi.useFakeTimers();
    const { app, term, events } = await setup(100, 28);
    try {
      app["editor"].setText("stream-draft");
      app.tui.renderNow();
      assertSettledChrome(app, 28, "stream-draft");

      // Queue an output render just before resize starts to verify pre-scheduled render timers are held too.
      events.onTextDelta!("chunk-1 ");
      const redrawsBefore = app.tui.fullRedraws;
      const offset = term.output.length;

      term.resize(209, 56);
      await vi.advanceTimersByTimeAsync(25);
      events.onTextDelta!("chunk-2 ");
      events.onToolStart!("read", {}, "tool-1");
      app["startLoader"]("Working...");
      await vi.advanceTimersByTimeAsync(25);
      term.resize(100, 28);
      events.onToolEnd!("read", false, 500, "tool-1");
      events.onTextDelta!("chunk-3");
      await vi.advanceTimersByTimeAsync(40);

      expect(app.tui.fullRedraws).toBe(redrawsBefore);
      expect(term.output.slice(offset)).toBe("");

      await vi.advanceTimersByTimeAsync(60);

      expect(app.tui.fullRedraws).toBe(redrawsBefore + 1);
      const settledText = renderedViewport(app).join("\n");
      expect(settledText).toContain("chunk-1 chunk-2");
      expect(settledText).toContain("read (0.5s)");
      expect(settledText).toContain("chunk-3");
      app["stopLoader"]();
      app.tui.renderNow();
      assertSettledChrome(app, 28, "stream-draft");

      // Subsequent streaming output must stay differential (no \x1b[3J history clear).
      const postRedraws = app.tui.fullRedraws;
      const postOffset = term.output.length;
      events.onTextDelta!(" post-settle");
      await vi.advanceTimersByTimeAsync(150);
      expect(app.tui.fullRedraws).toBe(postRedraws);
      expect(term.output.slice(postOffset)).not.toContain("\x1b[3J");
      expect(renderedViewport(app).join("\n")).toContain("chunk-3 post-settle");
    } finally {
      app["stopLoader"]();
      await app.stop();
      vi.useRealTimers();
    }
  });

  it("cancels pending resize redraw cleanly on stop() with no post-exit writes", async () => {
    vi.useFakeTimers();
    const { app, term } = await setup(100, 28);
    try {
      term.resize(209, 56);
      await vi.advanceTimersByTimeAsync(20);
      await app.stop();

      const redrawsAtStop = app.tui.fullRedraws;
      const outputAtStop = term.output.length;

      await vi.advanceTimersByTimeAsync(500);
      term.resize(80, 24);
      await vi.advanceTimersByTimeAsync(500);

      expect(app.tui.fullRedraws).toBe(redrawsAtStop);
      expect(term.output.length).toBe(outputAtStop);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Streaming Pi-TUI & bare `zimo` CLI entrypoint", () => {
  it.each(["multiline", "autocomplete"])("restores input after %s shrinks in native scrollback", async mode => {
    const dir = makeTempDir("zimo-scroll-");
    const term = createMemoryTerminal();
    term.resize(60, 16);
    const app = new ZimoTuiApp({
      hostClient: createMockHost(),
      makePrivilegedClient: () => createMockHost({ privileged: true }),
      loadedConfig: loadZimoConfig({ zimoHome: dir, env: {} }),
      workspace: dir,
      terminal: term,
      runnerOverrides: { streamFn: createScriptedRunnerStreamFn([]) },
    });
    await app.start();
    try {
      app["appendSystemNotice"](Array.from({ length: 25 }, (_, i) => `history ${i}`).join("\n"));
      const editor = app["editor"];
      editor.setText(mode === "multiline" ? "one" : "/");
      const idle = visibleFrame(app);
      expect(app.tui.captureRenderState().previousViewportTop).toBeGreaterThan(0);
      let top: number | undefined;
      for (let cycle = 0; cycle < 3; cycle++) {
        if (mode === "multiline") {
          editor.setText("one\ntwo\nthree");
          expect(visibleFrame(app)[13]).toContain("three");
          for (let i = 0; i < 10; i++) term.sendInput("\x7f");
        } else {
          editor.setText("");
          term.sendInput("/");
          await vi.waitFor(() => expect(visibleFrame(app).join("\n")).toContain("Show commands"));
          term.sendInput("\x1b");
        }
        expect(visibleFrame(app).slice(-4)).toEqual(idle.slice(-4));
        const state = app.tui.captureRenderState();
        top ??= state.previousViewportTop;
        expect(state.previousViewportTop).toBe(top);
        expect(state.hardwareCursorRow - top).toBe(13);
      }
    } finally {
      await app.stop();
    }
  });

  it("keeps interleaved calls in start order and completes only the final reply", async () => {
    const dir = makeTempDir("zimo-order-");
    const app = new ZimoTuiApp({
      hostClient: createMockHost(),
      makePrivilegedClient: () => createMockHost({ privileged: true }),
      loadedConfig: loadZimoConfig({ zimoHome: dir, env: {} }),
      workspace: dir,
      terminal: createMemoryTerminal(),
      runnerOverrides: { streamFn: createScriptedRunnerStreamFn([{
        text: "调用前", toolCalls: [{ name: "list_workers", arguments: {} }],
      }, { text: "最终回复" }]) },
    });
    await app.start();
    try {
      const send = vi.spyOn(app.superagent, "sendMessage");
      const emit = app.superagent["handleAgentEvent"].bind(app.superagent);
      const delta = (delta: string) => emit({
        type: "message_update", assistantMessageEvent: { type: "text_delta", delta },
      } as Parameters<typeof emit>[0]);
      const start = (toolCallId: string) =>
        emit({ type: "tool_execution_start", toolCallId, toolName: "read", args: {} });
      const end = (toolCallId: string, isError: boolean) =>
        emit({ type: "tool_execution_end", toolCallId, toolName: "read", isError, result: {}, durationMs: 1000 });
      const transcript = () => app["transcript"].render(80).map(stripVTControlCharacters)
        .map(line => line.trim()).filter(Boolean);
      const replies = () => {
        const lines = transcript();
        return lines.slice(lines.lastIndexOf("prompt") + 1);
      };
      type Reply = Awaited<ReturnType<typeof app.superagent.sendMessage>>;
      for (const order of ["abc", "acb", "bac", "bca", "cab", "cba"]) {
        send.mockImplementationOnce(async () => {
          for (const id of "abc") {
            delta("before " + id);
            start(id);
          }
          const finished = new Set<string>();
          for (const id of order) {
            end(id, id === "b");
            finished.add(id);
            expect(replies()).toEqual([..."abc"].flatMap(key => [
              "before " + key,
              !finished.has(key) ? "▸ read …" : key === "b" ? "✖ read (1.0s)" : "✔ read (1.0s)",
            ]));
          }
          delta("最");
          delta("终");
          return { finalText: "最终完整回复" } as Reply;
        });
        await app.sendUserPrompt("prompt");
        expect(replies()).toEqual(["before a", "✔ read (1.0s)", "before b", "✖ read (1.0s)",
          "before c", "✔ read (1.0s)", "最终完整回复"]);
      }

      send.mockImplementationOnce(async () => {
        delta("前言");
        start("a");
        end("a", false);
        return { finalText: "仅最终消息" } as Reply;
      });
      await app.sendUserPrompt("prompt");
      expect(replies()).toEqual(["前言", "✔ read (1.0s)", "仅最终消息"]);

      // A terminating tool leaves its own assistant message as the last one.
      send.mockImplementationOnce(async () => {
        emit({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "等待审批" }] },
        } as Parameters<typeof emit>[0]);
        start("a");
        end("a", false);
        return { finalText: "等待审批" } as Reply;
      });
      await app.sendUserPrompt("prompt");
      expect(replies()).toEqual(["等待审批", "✔ read (1.0s)"]);

      // Run the real Pi loop with a scripted model and the mock Host.
      await app.sendUserPrompt("prompt");
      expect(replies()).toEqual(["调用前", expect.stringMatching(/^✔ list_workers/), "最终回复"]);
      expect(await send.mock.results.at(-1)!.value).toMatchObject({ finalText: "最终回复" });
    } finally {
      await app.stop();
    }
  });

  it("aligns wrapped text, keeps Markdown nesting and anchors input across status changes and resize", async () => {
    const dir = makeTempDir("zimo-layout-");
    const term = createMemoryTerminal();
    const app = new ZimoTuiApp({
      hostClient: createMockHost(),
      makePrivilegedClient: () => createMockHost({ privileged: true }),
      loadedConfig: loadZimoConfig({ zimoHome: dir, env: {} }),
      workspace: dir,
      terminal: term,
      runnerOverrides: { streamFn: createScriptedRunnerStreamFn([
        { text: "普通回复正文".repeat(5) + "\n\n- 外层\n  - 内层" },
      ]) },
    });
    await app.start();
    try {
      await app.sendUserPrompt("输入正文".repeat(6) + "\n续行");
      app["editor"].setText("草稿");
      const panel = app["workerPanel"];
      const worker = {
        conversationId: null, dispatchId: "d", taskId: null, worker: "中文助手", role: null, mode: null,
        startedAt: "", lastActivityAt: "", status: "running", progressBytes: 0,
        progressChunks: 0, lastActivity: "读取文件".repeat(10),
      };
      const approval = {
        conversationId: null, approvalId: "审批", planVersion: null, taskId: null, planPath: null, summary: null, createdAt: "",
      };
      panel.setState([worker], [approval]);
      for (let width = 1; width <= 120; width++) {
        const rows = panel.render(width);
        expect(rows.map(visibleWidth)).toEqual(rows.map(() => width));
        if (width >= 5) expect(stripVTControlCharacters(rows[0]!)).toMatch(/^┌.*┐$/);
      }
      panel.setState([], []);
      const frame = () => visibleFrame(app);
      for (const [width, height] of [[120, 40], [24, 16], [90, 40], [90, 24]] as const) {
        term.resize(width, height);
        const idle = frame();
        const row = idle.findIndex(line => line.startsWith(" 草稿"));
        expect(row).toBe(height - 3);
        expect(visibleWidth(idle.at(-1)!)).toBeLessThanOrEqual(width);
        panel.setState([worker], [approval]);
        app["startLoader"]("正在思考");
        const active = frame();
        expect(active[row]).toEqual(idle[row]);
        expect(active.join("\n")).toContain("正在思考");
        expect(active.join("\n")).toContain("中文助手");
        app["stopLoader"]();
        panel.setState([], []);
        const cleared = frame();
        expect(cleared[row]).toEqual(idle[row]);
        expect(cleared.join("\n")).not.toMatch(/正在思考|中文助手/);
      }
      const lines = app["transcript"].render(24).map(stripVTControlCharacters);
      const plain = lines.filter(line => /[输入正文续行普通回复]/.test(line));
      expect(plain.length).toBeGreaterThan(5);
      expect(plain.every(line => /^ [^ ]/.test(line))).toBe(true);
      expect(lines.find(line => line.includes("内层"))!.search(/\S/))
        .toBeGreaterThan(lines.find(line => line.includes("外层"))!.search(/\S/));
    } finally {
      await app.stop();
    }
  });

  it("streams Markdown, displays active ACP worker panel, and executes privileged interactive approval", async () => {
    const dir = makeTempDir("zimo-tui-");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [dir],
        runner: {
          provider: "test",
          model: "test-model",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:0/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
        },
      }),
    );

    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const decided: Array<{ id: string; decision: string }> = [];
    const term = createMemoryTerminal();

    const planFile = path.join(dir, "plan-v1.md");
    fs.writeFileSync(planFile, "# Plan\n- Step 1: edit math.ts\n");

    const app = new ZimoTuiApp({
      hostClient: createMockHost({ onEventRef }),
      makePrivilegedClient: () =>
        createMockHost({
          privileged: true,
          onDecideApproval: (id, decision) => decided.push({ id, decision }),
        }),
      loadedConfig: loadZimoConfig({ zimoHome, env: { ZIMO_LLM_API_KEY: "dummy" } }),
      workspace: dir,
      terminal: term,
      runnerOverrides: {
        streamFn: createScriptedRunnerStreamFn([
          { text: "Hello from **Pi-TUI**!" },
        ]),
      },
    });

    await app.start();
    await app.sendUserPrompt("Hi Zimo");
    app.tui.renderNow(true);
    expect(term.output).toContain("Zimo Superagent");
    expect(term.output).toContain("Pi-TUI");

    await app.handleSlashCommand("/routes");
    app.tui.renderNow(true);
    expect(app.tui.hasOverlay()).toBe(true);
    term.sendInput("\r");
    expect(app.tui.hasOverlay()).toBe(false);
    expect(app["editor"].getText()).toBe("/routes planner ");
    app["editor"].setText("");
    await app.handleSlashCommand("/routes planner agy/neon@medium agy/neon@high");
    expect(app.superagent.getModelRoutes().planner?.map(item => item.effort)).toEqual(["medium", "high"]);

    // Simulate active ACP worker progress
    app.superagent.bindTask("task_42");
    onEventRef.fn?.({
      schemaVersion: 1,
      eventId: "evt_ws",
      eventType: "worker.started",
      source: "host",
      timestamp: new Date().toISOString(),
      dispatchId: "disp_42",
      taskId: "task_42",
      payload: { worker: "codex", role: "developer", mode: "read-only" },
    });
    onEventRef.fn?.({
      schemaVersion: 1,
      eventId: "evt_wp",
      eventType: "worker.progress",
      source: "worker",
      timestamp: new Date().toISOString(),
      dispatchId: "disp_42",
      taskId: "task_42",
      payload: { worker: "codex", title: "Reading src/math.ts", bytes: 512 },
    });
    app.tui.renderNow(true);
    expect(term.output).toContain("Active ACP Workers (1)");
    expect(term.output).toContain("Reading src/math.ts");

    // Simulate approval.requested -> overlay renders -> execute privileged approval
    app.superagent.bindTask("task_abc");
    onEventRef.fn?.({
      schemaVersion: 1,
      eventId: "evt_apr",
      eventType: "approval.requested",
      source: "host",
      timestamp: new Date().toISOString(),
      taskId: "task_abc",
      payload: {
        approvalId: "appr_99",
        planVersion: 1,
        planPath: planFile,
        summary: "Please review edit plan",
      },
    });
    app.tui.renderNow(true);
    expect(app.tui.hasOverlay()).toBe(true);
    expect(term.output).toContain("appr_99");

    // Trigger model & fork overlays cleanly
    app.openModelPicker();
    app.tui.renderNow(true);
    expect(app.tui.hasOverlay()).toBe(true);
    term.sendInput("\x1b"); // Esc closes overlay
    expect(app.tui.hasOverlay()).toBe(false);

    app.openForkPicker();
    app.tui.renderNow(true);
    expect(app.tui.hasOverlay()).toBe(true);
    term.sendInput("\x1b");
    expect(app.tui.hasOverlay()).toBe(false);

    await app.executePrivilegedDecision("appr_99", "APPROVED", "looks good", false);
    expect(decided).toEqual([{ id: "appr_99", decision: "APPROVED" }]);

    // Cross-session events must NOT pop approval overlays or leak into active transcript/panel.
    const otherConv = app.superagent.store.createConversation(dir, "Other Session");
    app.superagent.bindTask("task_other", "run_other", otherConv.conversationId);
    onEventRef.fn?.({
      schemaVersion: 1,
      eventId: "evt_other_ws",
      eventType: "worker.started",
      source: "host",
      timestamp: new Date().toISOString(),
      dispatchId: "disp_other",
      taskId: "task_other",
      payload: { worker: "grok", role: "researcher", mode: "read-only" },
    });
    onEventRef.fn?.({
      schemaVersion: 1,
      eventId: "evt_other_apr",
      eventType: "approval.requested",
      source: "host",
      timestamp: new Date().toISOString(),
      taskId: "task_other",
      payload: { approvalId: "appr_other", planVersion: 1, planPath: planFile },
    });
    onEventRef.fn?.({
      schemaVersion: 1,
      eventId: "evt_other_fin",
      eventType: "worker.finished",
      source: "host",
      timestamp: new Date().toISOString(),
      dispatchId: "disp_other",
      taskId: "task_other",
      status: "SUCCEEDED",
      payload: { worker: "grok", status: "SUCCEEDED" },
    });
    app.tui.renderNow(true);
    expect(app.tui.hasOverlay()).toBe(false);
    expect(term.output).not.toContain("appr_other");
    expect(term.output).not.toContain("task_other");
    expect(
      app.superagent.store
        .listRecentOutbox(otherConv.conversationId, 10)
        .filter((e) => e.taskId === "task_other"),
    ).toHaveLength(2);

    await app.stop();
  });

  it("launches Superagent session when bare `zimo` is invoked and keeps `zimo --help` printing help", async () => {
    const dir = makeTempDir("zimo-bare-");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [dir],
        runner: {
          provider: "test",
          model: "test-model",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:0/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
        },
      }),
    );

    const helpOut: string[] = [];
    const helpCode = await runZimoCli(["--help"], {
      stdout: { write: (s) => { helpOut.push(String(s)); return true; } },
      stderr: { write: () => true },
    });
    expect(helpCode).toBe(0);
    expect(helpOut.join("")).toContain("Usage:");

    const bareOut: string[] = [];
    const bareCode = await runZimoCli(["--workspace", dir, "--zimo-home", zimoHome], {
      stdin: Readable.from(["/context\n", "/quit\n"]),
      env: { ZIMO_LLM_API_KEY: "dummy" },
      createHostClient: () => createMockHost(),
      stdout: { write: (s) => { bareOut.push(String(s)); return true; } },
      stderr: { write: () => true },
    });
    expect(bareCode).toBe(0);
    expect(bareOut.join("")).toContain("Zimo 1-on-1 Superagent");
    expect(bareOut.join("")).toContain("Gates:   soft=60% (0.6E)");
  });
});

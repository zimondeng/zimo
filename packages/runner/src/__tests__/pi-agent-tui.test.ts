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
  resolveDefaultHostScriptPath,
  resolveModelChoice,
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
    expect(store.getActiveTurns(latestFork.conversationId)).toHaveLength(4);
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

  it("resolves @zimo/host bin script regardless of cwd", () => {
    const resolved = resolveDefaultHostScriptPath();
    expect(resolved.endsWith(path.join("dist", "bin", "zimo-host.js"))).toBe(true);
    expect(fs.existsSync(resolved)).toBe(true);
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

    const loaded = loadZimoConfig({ zimoHome, env: {} });
    expect(loaded.runner?.provider).toBe("magpie");
    expect(loaded.runner?.model).toBe("codex/gpt-6.3-astra");
    expect(loaded.runner?.baseUrl).toBe("https://relay.example.test:8445/v1");
    expect(loaded.apiKeyConfigured).toBe(true);
    expect(loaded.runner?.source).toBe("config");

    const shellOverride = loadZimoConfig({
      zimoHome,
      env: { ZIMO_LLM_MODEL: "override-model" },
    });
    expect(shellOverride.runner?.model).toBe("override-model");
    expect(shellOverride.runner?.provider).toBe("magpie");
    expect(shellOverride.runner?.source).toBe("env");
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
    const resolved = resolveModelChoice("auto/gpt-5.6-luna", {
      loadedConfig: loaded,
      env: { ZIMO_LLM_API_KEY: "dummy" },
      ccSwitchDbPath: path.join(dir, "missing.db"),
    });
    expect(resolved.rawRunner.provider).toBe("magpie");
    expect(resolved.rawRunner.model).toBe("auto/gpt-5.6-luna");
    expect(resolved.rawRunner.baseUrl).toBe("https://relay.example.test:8445/v1");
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
      let pending: string[] = [];
      send.mockImplementationOnce(async () => {
        delta("之前");
        start("a");
        delta("之间");
        start("b");
        end("b", true);
        pending = replies();
        end("a", false);
        delta("最");
        delta("终");
        return { finalText: "最终完整回复" } as Reply;
      });
      await app.sendUserPrompt("prompt");
      expect(pending).toEqual(["之前", "▸ read …", "之间", "✖ read (1.0s)"]);
      expect(replies()).toEqual(["之前", "✔ read (1.0s)", "之间", "✖ read (1.0s)", "最终完整回复"]);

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
        dispatchId: "d", taskId: null, worker: "中文助手", role: null, mode: null,
        startedAt: "", lastActivityAt: "", status: "running", progressBytes: 0,
        progressChunks: 0, lastActivity: "读取文件".repeat(10),
      };
      const approval = {
        approvalId: "审批", planVersion: null, taskId: null, planPath: null, summary: null, createdAt: "",
      };
      panel.setState([worker], [approval]);
      for (const width of [1, 4, 5, 8, 15, 26, 27, 28, 39, 100]) {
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

    // Simulate active ACP worker progress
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

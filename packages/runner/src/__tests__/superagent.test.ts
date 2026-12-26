import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TraceEvent } from "@zimo/protocol";
import {
  AttentionGate,
  MAX_L2_SUMMARY_CHARS,
  SuperagentRunner,
  SuperagentSessionStore,
  classifyHostEvent,
  buildCompactionCheckpoint,
  compactConversationIfNeeded,
  estimateContextFill,
  estimateToolsTokens,
  estimateTurnTokens,
  restoreLastReportedInputTokens,
  createScriptedRunnerStreamFn,
  formatPyramidSummary,
  listCcSwitchProviders,
  loadZimoConfig,
  resolveCcSwitchSelection,
  resolvePiProvider,
  runZimoCli,
  upsertZimoEnvValue,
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

function createMockHostClient(
  options: { onEventRef?: { fn: ((e: TraceEvent) => void) | null } } = {},
): HostRpcClient {
  return {
    privilegedCli: false,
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
      return {
        protocolVersion: 1,
        hostImpl: "ts",
        zimoHome: "/tmp",
        allowedWorkspaces: [],
      };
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
    async decideApproval() {
      throw new Error("privileged only");
    },
    async dispatchTask() {
      throw new Error("not used");
    },
    async queryTask() {
      return {
        task: null,
        tasks: [],
        executions: [],
        approvals: [],
        latestApproval: null,
        artifacts: [],
      };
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
        contentMd: "Rule: Always verify tests before reporting success.",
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
    async mergeAuthorize() {
      return { authorizations: [] };
    },
    async mergeManage() {
      return { integrations: [] };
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
    "pi-relay",
    "pi",
    "Pi Relay",
    JSON.stringify({
      api: "openai-responses",
      baseUrl: "http://relay.example.test/v1",
      apiKey: "sk-super-secret-pi-key",
      models: [{ id: "gpt-5.6-luna", contextWindow: 272000, reasoning: true }],
    }),
    0,
    1,
  );
  insert.run(
    "claude-relay",
    "claude",
    "Claude Relay",
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "http://claude.example.test",
        ANTHROPIC_AUTH_TOKEN: "sk-super-secret-claude-key",
        ANTHROPIC_MODEL: "claude-sonnet-test",
      },
    }),
    1,
    2,
  );
  insert.run(
    "codex-relay",
    "codex",
    "Codex Relay",
    JSON.stringify({
      auth: { OPENAI_API_KEY: "sk-super-secret-codex-key" },
      config: 'model = "codex-test"\nbase_url = "https://codex.example.test/v1"\nwire_api = "responses"\n',
    }),
    1,
    3,
  );
  db.close();
  return dbPath;
}

describe("CC Switch importer & openai-responses provider", () => {
  it("lists redacted providers without leaking keys and resolves wire APIs", () => {
    const dir = makeTempDir("zimo-ccswitch-");
    const dbPath = createFakeCcSwitchDb(dir);

    const summaries = listCcSwitchProviders({ dbPath });
    expect(summaries).toHaveLength(3);
    const serialized = JSON.stringify(summaries);
    expect(serialized).not.toContain("sk-super-secret-pi-key");
    expect(serialized).not.toContain("sk-super-secret-claude-key");
    expect(serialized).not.toContain("sk-super-secret-codex-key");

    const piSel = resolveCcSwitchSelection({ dbPath, appType: "pi" });
    expect(piSel.runner.api).toBe("openai-responses");
    expect(piSel.runner.model).toBe("gpt-5.6-luna");
    expect(piSel.runner.contextWindow).toBe(272000);
    expect(piSel.apiKey).toBe("sk-super-secret-pi-key");

    const claudeSel = resolveCcSwitchSelection({ dbPath, appType: "claude" });
    expect(claudeSel.runner.api).toBe("anthropic-messages");
    expect(claudeSel.runner.model).toBe("claude-sonnet-test");

    const codexSel = resolveCcSwitchSelection({ dbPath, appType: "codex" });
    expect(codexSel.runner.api).toBe("openai-responses");
    expect(codexSel.runner.model).toBe("codex-test");
  });

  it("writes secret only to .env via upsertZimoEnvValue and configures openai-responses runtime", () => {
    const zimoHome = makeTempDir("zimo-env-");
    const envPath = upsertZimoEnvValue(zimoHome, "ZIMO_LLM_API_KEY", "sk-first-key");
    expect(fs.readFileSync(envPath, "utf8")).toContain('ZIMO_LLM_API_KEY="sk-first-key"');
    upsertZimoEnvValue(zimoHome, "OTHER_VAR", "hello");
    upsertZimoEnvValue(zimoHome, "ZIMO_LLM_API_KEY", "sk-second-key");
    const updated = fs.readFileSync(envPath, "utf8");
    expect(updated).toContain('ZIMO_LLM_API_KEY="sk-second-key"');
    expect(updated).toContain('OTHER_VAR="hello"');
    expect(updated).not.toContain("sk-first-key");

    const rt = resolvePiProvider(
      {
        provider: "Z1m0n",
        model: "gpt-5.6-luna",
        api: "openai-responses",
        baseUrl: "http://relay.example.test/v1",
        apiKeyEnv: "ZIMO_LLM_API_KEY",
        contextWindow: 272000,
        apiKeyConfigured: true,
        source: "config",
      },
      { ZIMO_LLM_API_KEY: "sk-second-key" },
    );
    expect(rt.model.api).toBe("openai-responses");
    expect(rt.model.contextWindow).toBe(272000);
    expect(rt.isCustomGateway).toBe(true);
  });

  it("imports CC Switch provider via `zimo init --from-ccswitch` without putting secrets in config.json", async () => {
    const dir = makeTempDir("zimo-init-cc-");
    const dbPath = createFakeCcSwitchDb(dir);
    const zimoHome = path.join(dir, "zimo-home");
    const out: string[] = [];
    const err: string[] = [];

    const code = await runZimoCli(
      [
        "init",
        "--from-ccswitch",
        "--ccswitch-app",
        "pi",
        "--ccswitch-provider",
        "pi-relay",
        "--ccswitch-db",
        dbPath,
        "--zimo-home",
        zimoHome,
        "--workspace",
        dir,
        "--overwrite",
      ],
      {
        env: {},
        stdout: { write: (s) => { out.push(String(s)); return true; } },
        stderr: { write: (s) => { err.push(String(s)); return true; } },
      },
    );

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(out.join("")).not.toContain("sk-super-secret-pi-key");

    const configRaw = fs.readFileSync(path.join(zimoHome, "config.json"), "utf8");
    expect(configRaw).not.toContain("sk-super-secret-pi-key");
    expect(configRaw).toContain('"api": "openai-responses"');

    const loaded = loadZimoConfig({ zimoHome, env: {} });
    expect(loaded.apiKeyConfigured).toBe(true);
    expect(loaded.runner?.api).toBe("openai-responses");
  });
});

describe("Superagent store, 0.6E compaction, and L0/L1/L2 attention gate", () => {
  it("indexes old and new turns and deduplicates sessions within the workspace", () => {
    const dir = makeTempDir("zimo-search-");
    const file = path.join(dir, "runner.sqlite");
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE conversations (
        conversation_id TEXT PRIMARY KEY, workspace TEXT, title TEXT, summary_checkpoint TEXT,
        checkpoint_before_turn_id INTEGER, total_input_tokens INTEGER, total_output_tokens INTEGER,
        created_at TEXT, updated_at TEXT
      );
      CREATE TABLE conversation_turns (
        id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT,
        message_json TEXT, est_tokens INTEGER, created_at TEXT
      );
      INSERT INTO conversation_turns VALUES(1,'saved','user','SQLite 登录连续失败','{}',1,'2026');
    `);
    db.prepare("INSERT INTO conversations VALUES('saved',?,'历史记录',NULL,0,0,0,'2026','2026')")
      .run(process.platform === "win32" ? dir.toLowerCase() : dir);
    db.close();
    const store = new SuperagentSessionStore(file);
    try {
      const ids = (q: string) => store.listConversations(dir, 20, q).map(c => c.conversationId);
      expect(ids("登录失败")).toEqual(["saved"]);
      const other = store.createConversation(path.join(dir, "other"), "登录");
      for (const conversationId of ["saved", other.conversationId]) {
        store.appendTurn({ conversationId, role: "user", content: "再次登录 abcdef", messageJson: "{}", estTokens: 1 });
      }
      for (const q of ["登录", "SQLite 登录", "bcd", "bcd 登录", "历史", "再"]) {
        expect(ids(q)).toEqual(["saved"]);
      }
      expect(ids("SQLite 配置")).toEqual([]);
      expect(ids("bcd 配置")).toEqual([]);
      expect(ids("SQLite abcdef")).toEqual([]);
      expect(ids("%")).toEqual([]);
      expect(ids("_")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("persists default 1-on-1 conversation, supports /new isolation, and compacts at 0.6E", () => {
    const dir = makeTempDir("zimo-store-");
    const dbPath = path.join(dir, "runner.sqlite");
    const store = new SuperagentSessionStore(dbPath);
    const first = store.getOrCreateDefaultConversation(dir);
    expect(first.resumed).toBe(false);

    for (let i = 0; i < 10; i += 1) {
      store.appendTurn({
        conversationId: first.conversation.conversationId,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i} referencing task_abcdef123456 and packages/runner/src/index.ts ` + "x".repeat(400),
        messageJson: JSON.stringify({
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Turn ${i}`,
          timestamp: Date.now(),
        }),
        estTokens: 200,
      });
    }

    const res = compactConversationIfNeeded(store, first.conversation.conversationId, {
      systemPromptTokens: 200,
      contextWindow: 2_000, // used = 2200 > 0.60 * 2000
      keepRecentTurns: 4,
    });
    expect(res.compacted).toBe(true);
    expect(res.compactedTurnCount).toBe(8);
    expect(res.remainingTurnCount).toBe(2);
    expect(res.checkpoint).toContain("task_abcdef123456");
    expect(res.checkpoint).toContain("memory_search");

    // Verbatim turns remain in SQLite even after compaction.
    expect(store.getAllTurns(first.conversation.conversationId)).toHaveLength(10);
    expect(store.getActiveTurns(first.conversation.conversationId)).toHaveLength(2);

    // Reopen store -> resumes same default conversation.
    store.close();
    const reopened = new SuperagentSessionStore(dbPath);
    const resumed = reopened.getOrCreateDefaultConversation(dir);
    expect(resumed.resumed).toBe(true);
    expect(resumed.conversation.conversationId).toBe(first.conversation.conversationId);
    const fresh = reopened.createConversation(dir, "Fresh");
    expect(fresh.conversationId).not.toBe(first.conversation.conversationId);
    reopened.close();
  });

  it("classifies L0/L1/L2 events and caps L2 pyramid summaries at 450 chars", () => {
    const dir = makeTempDir("zimo-gate-");
    const store = new SuperagentSessionStore(path.join(dir, "runner.sqlite"));
    const conv = store.createConversation(dir);
    const l1Seen: string[] = [];
    const l2Seen: string[] = [];
    const gate = new AttentionGate({
      store,
      getConversationId: () => conv.conversationId,
      onL1Status: (msg) => l1Seen.push(msg),
      onL2Event: (ev) => l2Seen.push(ev.summary),
    });

    const base = {
      schemaVersion: 1 as const,
      source: "host" as const,
      timestamp: new Date().toISOString(),
    };
    expect(
      classifyHostEvent({ ...base, eventId: "e1", eventType: "worker.progress", payload: { worker: "codex", bytes: 120 } }).level,
    ).toBe("L0");
    gate.bindTask("task_1", conv.conversationId);
    gate.handleEvent({
      ...base,
      eventId: "e2",
      eventType: "worker.started",
      dispatchId: "disp_1",
      taskId: "task_1",
      payload: { worker: "codex", role: "developer", mode: "read-only" },
    });
    gate.handleEvent({
      ...base,
      eventId: "e3",
      eventType: "worker.progress",
      dispatchId: "disp_1",
      payload: { worker: "codex", bytes: 200 },
    });
    gate.handleEvent({
      ...base,
      eventId: "e4",
      eventType: "worker.finished",
      dispatchId: "disp_1",
      taskId: "task_1",
      status: "SUCCEEDED",
      durationMs: 1200,
      payload: { worker: "codex", status: "SUCCEEDED" },
    });

    expect(l1Seen).toHaveLength(1);
    expect(l2Seen).toHaveLength(1);
    expect(gate.drainPendingL2()).toHaveLength(1);
    expect(gate.drainPendingL2()).toHaveLength(0);

    const longSummary = formatPyramidSummary("Headline", ["a".repeat(600)], "next");
    expect(longSummary.length).toBeLessThanOrEqual(MAX_L2_SUMMARY_CHARS);
    store.close();
  });

  it("starts fresh by default and drops only newly created empty conversations", async () => {
    const workspace = makeTempDir("zimo-empty-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const options = { workspace, dbPath, hostClient: createMockHostClient(),
      streamFn: createScriptedRunnerStreamFn([{ text: "saved" }]) };
    const first = new SuperagentRunner({ ...options, continueLatest: true });
    expect(first.resumed).toBe(false);
    await first.sendMessage("keep");
    const saved = first.getConversation().conversationId;
    first.close();
    const fresh = new SuperagentRunner(options);
    const id = fresh.getConversation().conversationId;
    expect(id).not.toBe(saved);
    fresh.store.enqueueOutbox({ conversationId: id, level: "L2", kind: "test", summary: "pending" });
    const next = fresh.startNewConversation();
    expect(fresh.store.getConversation(id)).toBeNull();
    fresh.resumeConversation(saved);
    expect(fresh.store.getConversation(next.conversationId)).toBeNull();
    expect(fresh.store.deleteConversationIfEmpty(saved)).toBe(false);
    const existing = fresh.store.createConversation(workspace, "existing");
    const empty = fresh.startNewConversation();
    fresh.close();
    const opened = new SuperagentRunner({ ...options, conversationId: existing.conversationId });
    opened.close();
    const store = new SuperagentSessionStore(dbPath);
    expect(store.getConversation(empty.conversationId)).toBeNull();
    expect(store.getConversation(existing.conversationId)).toBeTruthy();
    store.close();
  });

  it.each([["--new"], ["--session", "abc"]])("rejects --continue with %s", async (...args) => {
    const dir = makeTempDir("zimo-invalid-");
    const write = vi.fn(() => true);
    expect(await runZimoCli(["--zimo-home", dir, "--continue", ...args], {
      stderr: { write }, env: {},
    })).toBe(1);
    expect(write).toHaveBeenCalledWith(expect.stringContaining("--continue"));
  });

  it("counts cached input, tool schemas, thinking and tool arguments in legacy turns", () => {
    const turn = { conversationId: "c", id: 1, createdAt: "", role: "assistant", origin: "user", content: "", estTokens: 2,
      messageJson: JSON.stringify({ usage: { input: 4, cacheRead: 20, cacheWrite: 7 }, content: [
        { type: "thinking", thinking: "x".repeat(1000) },
        { type: "toolCall", name: "read", arguments: { file: "y".repeat(1000) } },
      ] }) };
    expect(restoreLastReportedInputTokens([turn, { ...turn, messageJson: "{}" }])).toBe(31);
    expect(estimateTurnTokens(turn)).toBeGreaterThan(560);
    const checkpoint = buildCompactionCheckpoint(null, [{
      ...turn, messageJson: JSON.stringify({ content: [
        { type: "toolCall", name: "read", arguments: { taskId: "task_abc123", path: "src/file.ts" } },
      ] }),
    }]);
    expect(checkpoint).toContain("task_abc123");
    expect(checkpoint).toContain("src/file.ts");
    const toolsTokens = estimateToolsTokens([{ name: "read", description: "", parameters: { text: "a".repeat(500) } }]);
    expect(toolsTokens).toBeGreaterThan(140);
    expect(estimateContextFill({ toolsTokens, turns: [turn], systemPromptTokens: 0,
      checkpointTokens: 0, contextWindow: 1024 }).shouldSoftCompact).toBe(true);
  });

  it.each([60, 95])("checks pending input at %i%% before persisting a third prompt", async percent => {
    const workspace = makeTempDir("zimo-pre-");
    const options = { workspace, zimoHome: workspace, hostClient: createMockHostClient(), contextWindow: 100000 };
    const seed = new SuperagentRunner({ ...options, streamFn: createScriptedRunnerStreamFn([
      { text: "one" }, { text: "two", usage: { input: 1000, cacheRead: 50000, cacheWrite: 8000 } },
    ]) });
    await seed.sendMessage("first");
    await seed.sendMessage("second");
    seed.close();
    const counts: number[] = [];
    const runner = new SuperagentRunner({ ...options, continueLatest: true,
      onCompaction: () => counts.push(runner.getActiveTurns().length),
      streamFn: createScriptedRunnerStreamFn([{ text: "three" }]),
    });
    expect(runner.getContextStatus().usedTokens).toBe(59001); // Includes the reply "two".
    await runner.sendMessage("a".repeat(Math.ceil((percent * 1000 - 59000) / 0.28)));
    expect(counts[0]).toBe(2);
    expect(runner.getActiveTurns()[0]?.content).toBe("second");
    runner.close();
  });

  it.each(["new", "resume"])("keeps a streaming turn in its original session during /%s", async command => {
    const workspace = makeTempDir("zimo-switch-");
    const hostClient = createMockHostClient();
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient,
      streamFn: createScriptedRunnerStreamFn([
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        { text: "finished", usage: { input: 123 } },
      ]),
    });
    const original = runner.getConversation().conversationId;
    const saved = runner.store.createConversation(workspace, "saved");
    vi.spyOn(hostClient, "listWorkers").mockImplementationOnce(async () => {
      if (command === "new") runner.startNewConversation();
      else runner.resumeConversation(saved.conversationId);
      return { workers: [] };
    });
    const result = await runner.sendMessage("inspect");
    expect(runner.getConversation().conversationId).not.toBe(original);
    expect(runner.getActiveTurns()).toEqual([]);
    expect(runner.getConversation().totalInputTokens).toBe(0);
    expect(result.conversationId).toBe(original);
    expect(runner.store.getConversation(original)?.totalInputTokens).toBeGreaterThanOrEqual(123);
    expect(runner.store.getAllTurns(original).map(t => t.role)).toEqual([
      "user", "assistant", "toolResult", "assistant",
    ]);
    runner.close();
  });

  it.each(["self", "switch back"])("resumes a running conversation without losing tool history (%s)", async mode => {
    const workspace = makeTempDir("zimo-resume-running-");
    const hostClient = createMockHostClient();
    let roles: string[] = [];
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient,
      streamFn: createScriptedRunnerStreamFn([
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        { text: "finished" },
        context => {
          roles = context.messages.map(message => message.role);
          return { text: "ok" };
        },
      ]),
    });
    const original = runner.getConversation().conversationId;
    vi.spyOn(hostClient, "listWorkers").mockImplementationOnce(async () => {
      if (mode === "switch back") runner.startNewConversation();
      runner.resumeConversation(original);
      return { workers: [] };
    });
    await runner.sendMessage("inspect");
    await runner.sendMessage("next");
    runner.close();
    expect(roles).toEqual(["system", "user", "assistant", "toolResult", "assistant", "user"]);
  });

  it("rejects an oversized prompt before sending or persisting it", async () => {
    const workspace = makeTempDir("zimo-pre-overflow-");
    const streamFn = vi.fn(createScriptedRunnerStreamFn([]));
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient: createMockHostClient(), contextWindow: 24000, streamFn,
    });
    await expect(runner.sendMessage("x".repeat(100000))).rejects.toThrow(/context window/i);
    expect(streamFn).not.toHaveBeenCalled();
    expect(runner.getActiveTurns()).toEqual([]);
    runner.close();
  });

  it.each([1, 2])("stops before another request when tool batch %i exceeds the window", async batch => {
    const workspace = makeTempDir("zimo-overflow-");
    const hostClient = createMockHostClient();
    const list = vi.spyOn(hostClient, "listWorkers");
    if (batch === 2) list.mockResolvedValueOnce({ workers: [] });
    list.mockRejectedValueOnce(new Error("x".repeat(100000)));
    const step = { toolCalls: [{ name: "list_workers", arguments: {} }] };
    const streamFn = vi.fn(createScriptedRunnerStreamFn(Array(batch).fill(step)));
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient, contextWindow: 24000, streamFn,
    });
    const result = await runner.sendMessage("inspect");
    expect(streamFn).toHaveBeenCalledTimes(batch);
    expect(result.errorMessage).toMatch(/context window/i);
    const results = runner.store.getAllTurns(result.conversationId).filter(t => t.role === "toolResult");
    expect(results).toHaveLength(batch);
    expect(results.at(-1)?.content.length).toBeGreaterThanOrEqual(100000);
    runner.close();
  });

  it("adds the assistant and tool result to reported input before the next request", async () => {
    const workspace = makeTempDir("zimo-reported-");
    const hostClient = createMockHostClient();
    vi.spyOn(hostClient, "listWorkers").mockRejectedValueOnce(new Error("x".repeat(2000)));
    const fills: number[] = [];
    const runner: SuperagentRunner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient, contextWindow: 100000,
      onCompaction: result => fills.push(result.fillRatioBefore),
      streamFn: createScriptedRunnerStreamFn([
        { text: "prior" },
        { text: "a".repeat(2000), usage: { input: 59000 },
          toolCalls: [{ name: "list_workers", arguments: {} }] },
        () => ({ text: String(runner.getContextStatus().usedTokens) }),
      ]),
    });
    await runner.sendMessage("first");
    const result = await runner.sendMessage("inspect");
    expect(fills).toHaveLength(1);
    expect(fills[0]).toBeGreaterThanOrEqual(0.6);
    expect(Number(result.finalText)).toBeLessThan(59000);
    runner.close();
    const reopened = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient, contextWindow: 100000,
      conversationId: result.conversationId,
      streamFn: createScriptedRunnerStreamFn([{ text: "ok", usage: { input: 45000 } }]),
    });
    expect(reopened.getContextStatus().usedTokens).toBeLessThan(59000);
    reopened.forkConversation();
    expect(reopened.getContextStatus().usedTokens).toBeLessThan(59000);
    reopened.resumeConversation(result.conversationId);
    await reopened.sendMessage("next");
    reopened.resumeConversation(result.conversationId);
    expect(reopened.getContextStatus().usedTokens).toBe(45001);
    reopened.close();
  });

  it("discards ambiguous usage when reopening a legacy checkpoint", async () => {
    const workspace = makeTempDir("zimo-legacy-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const options = { workspace, dbPath, zimoHome: workspace, hostClient: createMockHostClient(), contextWindow: 100000 };
    const seed = new SuperagentRunner({ ...options, streamFn: createScriptedRunnerStreamFn([
      { text: "one" }, { text: "two", usage: { input: 59000 } }, { text: "other reply" },
    ]) });
    const { conversationId } = await seed.sendMessage("first");
    await seed.sendMessage("second");
    const turns = seed.getActiveTurns();
    seed.store.saveCheckpoint(conversationId, "summary", turns[1]!.id);
    seed.startNewConversation();
    await seed.sendMessage("other");
    seed.close();

    const db = new DatabaseSync(dbPath);
    db.exec("ALTER TABLE conversations DROP COLUMN checkpoint_last_turn_id");
    db.close();
    const reopened = new SuperagentRunner({ ...options, conversationId,
      streamFn: createScriptedRunnerStreamFn([{ text: "ok", usage: { input: 45000 } }]),
    });
    const watermark = reopened.getConversation().checkpointLastTurnId;
    const used = reopened.getContextStatus().usedTokens;
    await reopened.sendMessage("next");
    reopened.close();
    expect(watermark).toBe(turns.at(-1)!.id);
    expect(used).toBeLessThan(59000);
    const again = new SuperagentRunner({ ...options, conversationId, streamFn: createScriptedRunnerStreamFn([]) });
    expect(again.getContextStatus().usedTokens).toBe(45001);
    again.close();
  });

  it("compacts between tools, preserves the last complete batch and never stores the user anchor", async () => {
    const workspace = makeTempDir("zimo-steps-");
    const hostClient = createMockHostClient();
    const list = vi.spyOn(hostClient, "listWorkers");
    list.mockResolvedValueOnce({ workers: [] });
    list.mockRejectedValueOnce(new Error("x".repeat(60000)));
    const roles: string[][] = [];
    const step = { toolCalls: [{ name: "list_workers", arguments: {} }] };
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient, contextWindow: 24000,
      streamFn: createScriptedRunnerStreamFn([step, step, context => {
        roles.push(context.messages.map(m => m.role));
        return { text: "done" };
      }]),
    });
    const result = await runner.sendMessage("inspect");
    expect(result.compaction.compacted).toBe(true);
    expect(roles).toEqual([["system", "user", "assistant", "toolResult"]]);
    expect(runner.store.getAllTurns(result.conversationId).map(t => t.role)).toEqual([
      "user", "assistant", "toolResult", "assistant", "toolResult", "assistant",
    ]);
    runner.close();
  });

  it("dispatches separate tasks without waiting even with wait:true and includes active workers", async () => {
    const workspace = makeTempDir("zimo-dispatch-");
    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const create = vi.spyOn(hostClient, "createTask").mockImplementation(async ({ goal }) => ({
      runId: "run_test", taskId: "task_" + goal, status: "PENDING", workspace,
      version: 1, createdAt: new Date().toISOString(),
    }));
    const wait = vi.spyOn(hostClient, "waitForDispatch");
    const message = vi.spyOn(hostClient, "messageWorker");
    const dispatch = vi.spyOn(hostClient, "dispatchTask").mockImplementation(async ({ taskId }) => ({
      taskId, dispatchId: "disp_" + taskId, sessionId: "sess_" + taskId, attempt: 1,
      status: "RUNNING", worker: "codex", startedAt: new Date().toISOString(), idempotentHit: false,
    }));
    const step = (taskId: string) => ({ toolCalls: [{ name: "dispatch_task", arguments: {
      workspace, taskId, role: "developer", worker: "codex", mode: "read-only", prompt: taskId, wait: true,
    } }] });
    const createStep = (goal: string) => ({
      toolCalls: [{ name: "create_task", arguments: { workspace, goal } }],
    });
    let second = "";
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient,
      streamFn: createScriptedRunnerStreamFn([
        createStep("first"), step("task_first"), { text: "running" },
        context => {
          second = JSON.stringify(context.messages.at(-1));
          return createStep("second");
        },
        step("task_second"), { text: "also running" },
      ]),
    });
    await runner.sendMessage("one");
    onEventRef.fn?.({ schemaVersion: 1, eventId: "evt_one", eventType: "worker.started",
      source: "host", timestamp: new Date().toISOString(), dispatchId: "disp_task_first",
      taskId: "task_first", payload: { worker: "codex", mode: "read-only" } });
    await runner.sendMessage("two");
    expect(second).toMatch(/Active Workers.*task_first.*User Message.*two/);
    expect(create).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls.map(([params]) => params.taskId)).toEqual(["task_first", "task_second"]);
    expect(wait).not.toHaveBeenCalled();
    expect(message).not.toHaveBeenCalled();
    runner.close();
  });

  it("enables 12 tools (8 core + 4 read-only memory), excludes decide_approval, and persists turns across restart", async () => {
    const dir = makeTempDir("zimo-superagent-");
    const dbPath = path.join(dir, "runner.sqlite");
    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });

    const sa1 = new SuperagentRunner({
      hostClient,
      workspace: dir,
      dbPath,
      streamFn: createScriptedRunnerStreamFn([
        { text: "Hello from Superagent!" },
      ]),
    });
    await sa1.init();
    const tools = sa1.getToolNames();
    expect(tools).toHaveLength(12);
    expect(tools).toContain("memory_search");
    expect(tools).toContain("memory_read");
    expect(tools).toContain("memory_get_brief");
    expect(tools).toContain("memory_query_sql");
    expect(tools).not.toContain("decide_approval");
    expect(tools).not.toContain("memory_upsert_note");

    const r1 = await sa1.sendMessage("Remember my goal");
    expect(r1.finalText).toBe("Hello from Superagent!");
    const cid = sa1.getConversation().conversationId;
    sa1.close();

    const sa2 = new SuperagentRunner({
      continueLatest: true,
      hostClient,
      workspace: dir,
      dbPath,
      streamFn: createScriptedRunnerStreamFn([{ text: "Welcome back!" }]),
    });
    await sa2.init();
    expect(sa2.resumed).toBe(true);
    expect(sa2.getConversation().conversationId).toBe(cid);
    expect(sa2.store.getAllTurns(cid).length).toBeGreaterThanOrEqual(2);
    sa2.close();
  });

  it("supports /context, /compact, /new, and /quit in `zimo chat`", async () => {
    const dir = makeTempDir("zimo-cli-chat-");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(zimoHome, { recursive: true });
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [dir],
        runner: {
          provider: "Z1m0n",
          model: "gpt-5.6-luna",
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:0/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
          contextWindow: 128000,
        },
      }),
    );

    const out: string[] = [];
    const err: string[] = [];
    const stdin = Readable.from(["/context\n", "/compact\n", "/new\n", "/quit\n"]);
    const code = await runZimoCli(
      ["chat", "--workspace", dir, "--zimo-home", zimoHome],
      {
        stdin,
        env: { ZIMO_LLM_API_KEY: "dummy" },
        createHostClient: () => createMockHostClient(),
        stdout: { write: (s) => { out.push(String(s)); return true; } },
        stderr: { write: (s) => { err.push(String(s)); return true; } },
      },
    );
    expect(code).toBe(0);
    const output = out.join("");
    expect(output).toContain("Zimo 1-on-1 Superagent");
    expect(output).toContain("No live multi-worker panel");
    expect(output).toContain("Gates:   soft=60% (0.6E)");
    expect(output).toContain("Nothing to compact");
    expect(output).toContain("Started new 1-on-1 conversation:");
  });
});

describe("P0-A/P0-B session ownership and serialized auto-continue", () => {
  function makeHostEvent(
    overrides: Partial<TraceEvent> & Pick<TraceEvent, "eventId" | "eventType">,
  ): TraceEvent {
    return {
      schemaVersion: 1,
      source: "host",
      timestamp: new Date().toISOString(),
      payload: {},
      ...overrides,
    };
  }

  it("isolates A->B task events, binds before dispatch return, dedupes replays, quarantines unattributed events, and survives restart", async () => {
    const workspace = makeTempDir("zimo-p0a-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const l2Seen: Array<{ cid: string; summary: string }> = [];
    const approvalsSeen: Array<string | null> = [];
    const unattributedSeen: string[] = [];
    const bMessages: string[] = [];

    vi.spyOn(hostClient, "createTask").mockImplementation(async ({ goal }) => ({
      runId: "run_p0a",
      taskId: `task_${goal}`,
      status: "PENDING",
      workspace,
      version: 1,
      createdAt: new Date().toISOString(),
    }));
    vi.spyOn(hostClient, "dispatchTask").mockImplementation(async ({ taskId }) => {
      // Simulate worker finishing synchronously BEFORE dispatchTask RPC resolves.
      onEventRef.fn?.(
        makeHostEvent({
          eventId: `evt_start_${taskId}`,
          eventType: "worker.started",
          taskId,
          dispatchId: `disp_${taskId}`,
          payload: { worker: "codex", role: "developer", mode: "read-only" },
        }),
      );
      onEventRef.fn?.(
        makeHostEvent({
          eventId: `evt_fin_${taskId}`,
          eventType: "worker.finished",
          taskId,
          dispatchId: `disp_${taskId}`,
          status: "SUCCEEDED",
          durationMs: 250,
          payload: { worker: "codex", status: "SUCCEEDED" },
        }),
      );
      return {
        taskId,
        dispatchId: `disp_${taskId}`,
        sessionId: `sess_${taskId}`,
        attempt: 1,
        status: "SUCCEEDED",
        worker: "codex",
        startedAt: new Date().toISOString(),
        idempotentHit: false,
      };
    });

    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: false,
      onL2Event: (ev) => l2Seen.push({ cid: ev.conversationId, summary: ev.summary }),
      onApprovalRequested: (a) => approvalsSeen.push(a.conversationId),
      onUnattributedEvent: (u) => unattributedSeen.push(u.summary),
      streamFn: createScriptedRunnerStreamFn([
        { toolCalls: [{ name: "create_task", arguments: { workspace, goal: "alpha" } }] },
        {
          toolCalls: [
            {
              name: "dispatch_task",
              arguments: {
                workspace,
                taskId: "task_alpha",
                role: "developer",
                worker: "codex",
                mode: "read-only",
                prompt: "do alpha",
              },
            },
          ],
        },
        { text: "dispatched alpha" },
        (ctx) => {
          bMessages.push(JSON.stringify(ctx.messages));
          return { text: "reply in B" };
        },
      ]),
    });
    await runner.init();
    const convA = runner.getConversation().conversationId;
    await runner.sendMessage("start alpha");

    // Switch to session B while replaying A's finish event and sending an orphan event.
    const convB = runner.startNewConversation("Session B").conversationId;
    expect(convB).not.toBe(convA);

    // Replay exact same worker.finished for task_alpha -> deduped in A, never enters B.
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_fin_task_alpha_dup",
        eventType: "worker.finished",
        taskId: "task_alpha",
        dispatchId: "disp_task_alpha",
        status: "SUCCEEDED",
        durationMs: 250,
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    // Active worker belonging to A + approval belonging to A must NOT leak into B.
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_start_a2",
        eventType: "worker.started",
        taskId: "task_alpha",
        dispatchId: "disp_alpha_2",
        payload: { worker: "codex", role: "developer", mode: "read-only" },
      }),
    );
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_apr_a",
        eventType: "approval.requested",
        taskId: "task_alpha",
        payload: { approvalId: "appr_a", planVersion: 1 },
      }),
    );
    // Unbound task events MUST go to unattributed_events, never to active session B.
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_orphan_fin",
        eventType: "worker.finished",
        taskId: "task_orphan",
        dispatchId: "disp_orphan",
        status: "SUCCEEDED",
        payload: { worker: "grok", status: "SUCCEEDED" },
      }),
    );
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_orphan_apr",
        eventType: "approval.requested",
        taskId: "task_orphan",
        payload: { approvalId: "appr_orphan", planVersion: 1 },
      }),
    );

    expect(runner.getActiveWorkers()).toEqual([]);
    expect(runner.getPendingApprovals()).toEqual([]);
    expect(runner.peekOutbox()).toEqual([]);
    expect(unattributedSeen).toHaveLength(2);
    expect(approvalsSeen).toEqual([convA]);

    await runner.sendMessage("hello in B");
    expect(bMessages[0]).not.toContain("task_alpha");
    expect(bMessages[0]).not.toContain("task_orphan");
    expect(bMessages[0]).not.toContain("appr_a");
    expect(bMessages[0]).not.toContain("appr_orphan");

    // Switch back to A -> A owns its single deduped finish event and approval.
    runner.resumeConversation(convA);
    const aOutbox = runner.store.listRecentOutbox(convA, 20);
    expect(aOutbox.filter((e) => e.kind === "worker.finished")).toHaveLength(1);
    expect(aOutbox.filter((e) => e.kind === "approval.requested")).toHaveLength(1);
    expect(l2Seen.filter((e) => e.cid === convA && e.summary.includes("task_alpha"))).toHaveLength(2);
    expect(l2Seen.filter((e) => e.cid === convB)).toHaveLength(0);

    // Notification read (`drainOutbox`) MUST NOT mark task continuation `processed`.
    const drained = runner.drainOutbox();
    expect(drained.length).toBeGreaterThanOrEqual(2);
    const finRow = runner.store
      .listRecentOutbox(convA, 20)
      .find((e) => e.kind === "worker.finished");
    expect(finRow?.delivered).toBe(true);
    expect(finRow?.processed).toBe(false);

    // Restart: reopen DB in a new conversation B2; late event for task_alpha STILL routes to A.
    runner.close();
    const onEventRef2: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient2 = createMockHostClient({ onEventRef: onEventRef2 });
    const reopened = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient: hostClient2,
      autoContinue: false,
      streamFn: createScriptedRunnerStreamFn([]),
    });
    const convB2 = reopened.getConversation().conversationId;
    expect(convB2).not.toBe(convA);
    onEventRef2.fn?.(
      makeHostEvent({
        eventId: "evt_fin_after_restart",
        eventType: "worker.finished",
        taskId: "task_alpha",
        dispatchId: "disp_alpha_2",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    expect(reopened.peekOutbox()).toEqual([]);
    expect(
      reopened.store
        .listRecentOutbox(convA, 20)
        .some((e) => e.dispatchId === "disp_alpha_2"),
    ).toBe(true);
    expect(reopened.store.listUnattributedEvents(20)).toHaveLength(2);
    reopened.close();
  });

  it("auto-continues once when idle, merges simultaneous finishes while busy, and prioritizes user input", async () => {
    const workspace = makeTempDir("zimo-p0b-queue-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const seenPrompts: string[] = [];
    const seenOrigins = () =>
      runner.store.getAllTurns(convA, 50).filter((t) => t.role === "user").map((t) => t.origin);

    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: true,
      autoContinueCoalesceMs: 15,
      streamFn: createScriptedRunnerStreamFn([
        // Turn 1: initial idle auto-continue for task_1
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "handled idle", usage: { input: 50, output: 10 } };
        },
        // Turn 2: user turn that triggers two simultaneous worker finishes while busy
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "user turn done" };
        },
        // Turn 3: merged auto-continue for disp_2a and disp_2b
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "handled merged batch" };
        },
        // Turn 4: user input prioritized over scheduled auto-continue
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "urgent user handled first" };
        },
      ]),
    });
    await runner.init();
    const convA = runner.getConversation().conversationId;
    runner.bindTask("task_1", "run_1", convA);
    runner.bindTask("task_2", "run_1", convA);

    // 1. Idle path: single finish triggers exactly one background turn.
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_idle_1",
        eventType: "worker.finished",
        taskId: "task_1",
        dispatchId: "disp_1",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    await runner.waitForAutoContinue(convA);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("System Background Event");
    expect(seenPrompts[0]).toContain("NOT a user instruction");
    expect(seenPrompts[0]).toContain("disp_1");
    expect(runner.store.getConversation(convA)?.totalInputTokens).toBeGreaterThanOrEqual(50);
    // Background turns MUST NOT appear in listUserTurns() (used by /fork).
    expect(runner.store.listUserTurns(convA)).toHaveLength(0);

    // 2. Busy path: two finishes arrive mid-turn -> merged into ONE turn after user turn ends.
    vi.spyOn(hostClient, "listWorkers").mockImplementationOnce(async () => {
      onEventRef.fn?.(
        makeHostEvent({
          eventId: "evt_busy_2a",
          eventType: "worker.finished",
          taskId: "task_2",
          dispatchId: "disp_2a",
          status: "SUCCEEDED",
          payload: { worker: "codex", status: "SUCCEEDED" },
        }),
      );
      onEventRef.fn?.(
        makeHostEvent({
          eventId: "evt_busy_2b",
          eventType: "worker.finished",
          taskId: "task_2",
          dispatchId: "disp_2b",
          status: "FAILED",
          payload: { worker: "claude", status: "FAILED", errorMessage: "lint failed" },
        }),
      );
      return { workers: [] };
    });
    await runner.sendMessage("check workers");
    await runner.waitForAutoContinue(convA);
    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[2]).toContain("disp_2a");
    expect(seenPrompts[2]).toContain("disp_2b");

    // 3. User priority: event schedules timer, user sends message before timer fires -> user runs immediately!
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_prio_3",
        eventType: "worker.finished",
        taskId: "task_2",
        dispatchId: "disp_3",
        status: "TIMEOUT",
        payload: { worker: "grok", status: "TIMEOUT" },
      }),
    );
    const userRes = await runner.sendMessage("urgent user ask");
    expect(userRes.finalText).toBe("urgent user handled first");
    await runner.waitForAutoContinue(convA);
    // Must be included in the user turn with NO redundant follow-up auto-continue turn!
    expect(seenPrompts).toHaveLength(4);
    expect(seenPrompts[3]).toContain("disp_3");
    expect(seenPrompts[3]).toContain("urgent user ask");
    expect(seenOrigins()).toEqual(["background_event", "user", "background_event", "user"]);
    expect(runner.store.listUnprocessedOutbox(convA)).toHaveLength(0);
    runner.close();
  });

  it("suppresses stale results after cancel and keeps approve-only, reject, and approve-continue distinct", async () => {
    const workspace = makeTempDir("zimo-p0b-approval-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const prompts: string[] = [];

    const querySpy = vi.spyOn(hostClient, "queryTask").mockImplementation(async (params) => {
      const taskId = params?.taskId;
      return {
        task:
          taskId === "task_host_cancelled"
            ? {
                taskId,
                runId: "run_1",
                parentTaskId: null,
                goal: "g",
                constraints: [],
                acceptance: [],
                workspace,
                planVersion: 1,
                status: "CANCELLED",
                version: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              }
            : null,
        tasks: [],
        executions: [],
        approvals: [],
        latestApproval: null,
        artifacts: [],
      };
    });

    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      streamFn: createScriptedRunnerStreamFn([
        (ctx) => {
          prompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "proceeded after approve-continue" };
        },
      ]),
    });
    await runner.init();
    const convA = runner.getConversation().conversationId;
    runner.bindTask("task_cancelled", "run_1", convA);
    runner.bindTask("task_host_cancelled", "run_1", convA);
    runner.bindTask("task_appr", "run_1", convA);

    // Local cancellation -> late SUCCEEDED result is recorded but NEVER wakes runner.
    runner.markTaskCancelled("task_cancelled");
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_late_ok",
        eventType: "worker.finished",
        taskId: "task_cancelled",
        dispatchId: "disp_late",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    // Host-side cancellation (runner didn't know locally) -> suppressed via queryTask check.
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_host_cancelled",
        eventType: "worker.finished",
        taskId: "task_host_cancelled",
        dispatchId: "disp_hc",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    await runner.waitForAutoContinue(convA);
    expect(querySpy).toHaveBeenCalledWith({ taskId: "task_host_cancelled" });
    expect(prompts).toHaveLength(0);
    const lateRow = runner.store
      .listRecentOutbox(convA, 20)
      .find((e) => e.dispatchId === "disp_late");
    expect(lateRow?.processed).toBe(true);
    expect(lateRow?.processedReason).toBe("task_cancelled");

    // Switch to B and exercise all 3 distinct approval effects + unattributed approval.
    const convB = runner.startNewConversation("Session B").conversationId;

    const effUnattr = await runner.handleApprovalDecision({
      approvalId: "appr_orphan",
      taskId: "task_unknown",
      planVersion: 1,
      decision: "APPROVED",
      autoContinue: true,
    });
    expect(effUnattr.effect).toBe("unattributed");

    const effOnly = await runner.handleApprovalDecision({
      approvalId: "appr_only",
      taskId: "task_appr",
      planVersion: 1,
      decision: "APPROVED",
      autoContinue: false,
    });
    expect(effOnly).toEqual({ ownerConversationId: convA, effect: "approved_only" });

    const effReject = await runner.handleApprovalDecision({
      approvalId: "appr_reject",
      taskId: "task_appr",
      planVersion: 2,
      decision: "REJECTED",
      autoContinue: true,
    });
    expect(effReject).toEqual({ ownerConversationId: convA, effect: "rejected" });

    await runner.waitForAutoContinue();
    expect(prompts).toHaveLength(0);

    // Approve & continue while B is active -> wakes A ONLY (never B!).
    const effContinue = await runner.handleApprovalDecision({
      approvalId: "appr_go",
      taskId: "task_appr",
      planVersion: 3,
      decision: "APPROVED",
      autoContinue: true,
    });
    expect(effContinue).toEqual({ ownerConversationId: convA, effect: "approved_continue" });
    await runner.waitForAutoContinue(convA);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("appr_go");
    expect(prompts[0]).toContain("approval_continue");
    expect(runner.store.getAllTurns(convB)).toHaveLength(0);
    expect(
      runner.store
        .getAllTurns(convA)
        .filter((t) => t.role === "user")
        .map((t) => t.origin),
    ).toEqual(["approval_continue"]);
    runner.close();
  });

  it("recovers unprocessed eligible outbox events across restart in the owning conversation", async () => {
    const workspace = makeTempDir("zimo-p0b-restart-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const store = new SuperagentSessionStore(dbPath);
    const convA = store.createConversation(workspace, "Conv A").conversationId;
    const convB = store.createConversation(workspace, "Conv B").conversationId;
    store.bindTaskConversation("task_rec", convA, "run_rec");
    store.enqueueOutbox({
      conversationId: convA,
      level: "L2",
      kind: "worker.finished",
      taskId: "task_rec",
      dispatchId: "disp_rec",
      dedupeKey: "worker.finished:disp_rec:FAILED",
      summary: "codex FAILED | task=task_rec | dispatch=disp_rec",
      payload: { worker: "codex", status: "FAILED" },
      delivered: false,
      processed: false,
    });
    store.close();

    const prompts: string[] = [];
    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      conversationId: convB,
      hostClient: createMockHostClient(),
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      streamFn: createScriptedRunnerStreamFn([
        (ctx) => {
          prompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "recovered A" };
        },
      ]),
    });
    await runner.init();
    await runner.waitForAutoContinue(convA);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("disp_rec");
    expect(runner.store.getAllTurns(convB)).toHaveLength(0);
    expect(runner.store.getAllTurns(convA).length).toBeGreaterThanOrEqual(2);
    expect(runner.store.listUnprocessedOutbox(convA)).toHaveLength(0);
    runner.close();
  });

  it("prioritizes a user message queued during an in-flight auto-continue over newly arrived worker events", async () => {
    const workspace = makeTempDir("zimo-p0b-mid-");
    const dbPath = path.join(workspace, "runner.sqlite");
    const onEventRef: { fn: ((e: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const order: string[] = [];

    let releaseBg!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBg = resolve;
    });
    let bgStarted!: () => void;
    const bgStartedPromise = new Promise<void>((resolve) => {
      bgStarted = resolve;
    });
    vi.spyOn(hostClient, "listWorkers").mockImplementationOnce(async () => {
      bgStarted();
      await bgGate;
      return { workers: [] };
    });

    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      streamFn: createScriptedRunnerStreamFn([
        { toolCalls: [{ name: "list_workers", arguments: {} }] },
        () => {
          order.push("bg-1");
          return { text: "bg-1 done" };
        },
        (ctx) => {
          const last = JSON.stringify(ctx.messages.at(-1));
          order.push(last.includes("user-urgent") ? "user" : "bg-2");
          return { text: last.includes("user-urgent") ? "user done" : "bg-2 done" };
        },
      ]),
    });
    await runner.init();
    const convA = runner.getConversation().conversationId;
    runner.bindTask("task_mid", "run_mid", convA);

    // Start in-flight auto-continue turn
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_mid_1",
        eventType: "worker.finished",
        taskId: "task_mid",
        dispatchId: "disp_mid_1",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    await bgStartedPromise;

    // While bg-1 is running, enqueue BOTH a new worker.finished and a user prompt.
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_mid_2",
        eventType: "worker.finished",
        taskId: "task_mid",
        dispatchId: "disp_mid_2",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    const userPromise = runner.sendMessage("user-urgent");
    releaseBg();
    const userResult = await userPromise;
    await runner.waitForAutoContinue(convA);

    expect(userResult.finalText).toBe("user done");
    expect(order).toEqual(["bg-1", "user"]);
    expect(runner.store.listUnprocessedOutbox(convA)).toHaveLength(0);
    runner.close();
  });

  it("audits recoveryStatus on init and injects UNKNOWN no-blind-retry guidance on UNKNOWN events", async () => {
    const dir = makeTempDir("zimo-super-rec-");
    const workspace = makeTempDir("zimo-super-rec-ws-");
    const dbPath = path.join(dir, "runner.sqlite");
    const onEventRef: { fn: ((event: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const recoverySpy = vi.spyOn(hostClient, "recoveryStatus").mockResolvedValue({
      liveExternalCount: 0,
      unknownExecutions: [
        {
          dispatchId: "disp_unk_1",
          taskId: "task_unk",
          sessionId: null,
          attempt: 1,
          worker: "codex",
          role: "developer",
          mode: "workspace-write",
          planVersion: 1,
          approvalId: null,
          idempotencyKey: "k_unk_1",
          pid: null,
          status: "UNKNOWN",
          exitCode: null,
          outcome: null,
          outputArtifactId: null,
          usage: null,
          errorMessage: "host_restarted_before_completion",
          startedAt: "2026-12-26T00:00:00.000Z",
          endedAt: null,
        },
      ],
      pendingApprovals: [],
      approvedUnconsumed: [],
      explicitlyCancelledTasks: [],
      blockedTasks: [],
    });
    vi.spyOn(hostClient, "queryTask").mockResolvedValue({
      task: {
        taskId: "task_unk",
        runId: "run_unk",
        parentTaskId: null,
        goal: "unknown goal",
        workspace,
        status: "UNKNOWN",
        planVersion: 1,
        acceptance: [],
        constraints: [],
        version: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
      executions: [],
      approvals: [],
      latestApproval: null,
      artifacts: [],
    });

    const seenPrompts: string[] = [];
    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      streamFn: createScriptedRunnerStreamFn([
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          return { text: "paused for user verification" };
        },
      ]),
    });
    await runner.init();
    expect(recoverySpy).toHaveBeenCalledTimes(1);
    expect(runner.getRecoverySummary()?.unknownExecutions).toHaveLength(1);

    const conv = runner.getConversation().conversationId;
    runner.bindTask("task_unk", "run_unk", conv);
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_unk_1",
        eventType: "worker.finished",
        taskId: "task_unk",
        dispatchId: "disp_unk_1",
        status: "UNKNOWN",
        payload: { worker: "codex", status: "UNKNOWN" },
      }),
    );
    await runner.waitForAutoContinue(conv);

    expect(seenPrompts[0]).toContain("CRITICAL (UNKNOWN execution after Host crash/disconnect)");
    expect(seenPrompts[0]).toContain("Do NOT blindly re-dispatch workspace-write");
    runner.close();
  });

  it("keeps UNKNOWN events visible when later attempt FAILED, surfaces recovery_status failures, and fails closed when queryTask throws", async () => {
    const dir = makeTempDir("zimo-super-rec-edge-");
    const workspace = makeTempDir("zimo-super-rec-edge-ws-");
    const dbPath = path.join(dir, "runner.sqlite");
    const onEventRef: { fn: ((event: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    vi.spyOn(hostClient, "recoveryStatus").mockRejectedValueOnce(new Error("host_busy"));
    const querySpy = vi.spyOn(hostClient, "queryTask").mockResolvedValueOnce({
      task: {
        taskId: "task_unk2",
        runId: "run_unk2",
        parentTaskId: null,
        goal: "unknown goal 2",
        workspace,
        status: "FAILED",
        planVersion: 1,
        acceptance: [],
        constraints: [],
        version: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
      executions: [
        {
          dispatchId: "disp_u1",
          taskId: "task_unk2",
          sessionId: null,
          attempt: 1,
          worker: "codex",
          role: "developer",
          mode: "workspace-write",
          planVersion: 1,
          approvalId: null,
          idempotencyKey: "ku1",
          pid: null,
          status: "UNKNOWN",
          exitCode: null,
          outcome: null,
          outputArtifactId: null,
          usage: null,
          errorMessage: "host_restarted",
          startedAt: "2026-12-26T00:00:00.000Z",
          endedAt: "2026-12-26T00:00:01.000Z",
        },
        {
          dispatchId: "disp_u2",
          taskId: "task_unk2",
          sessionId: null,
          attempt: 2,
          worker: "codex",
          role: "developer",
          mode: "workspace-write",
          planVersion: 1,
          approvalId: null,
          idempotencyKey: "ku2",
          pid: null,
          status: "FAILED",
          exitCode: 1,
          outcome: "failed",
          outputArtifactId: null,
          usage: null,
          errorMessage: "still broken",
          startedAt: "2026-12-26T00:00:02.000Z",
          endedAt: "2026-12-26T00:00:03.000Z",
        },
      ],
      approvals: [],
      latestApproval: null,
      artifacts: [],
    }).mockRejectedValueOnce(new Error("rpc_down"));

    const seenPrompts: string[] = [];
    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      streamFn: createScriptedRunnerStreamFn([
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages));
          return { text: "waiting for verification" };
        },
      ]),
    });
    await runner.init();
    expect(runner.getRecoveryAuditError()).toContain("host_busy");

    const conv = runner.getConversation().conversationId;
    runner.bindTask("task_unk2", "run_unk2", conv);
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_u1",
        eventType: "worker.finished",
        taskId: "task_unk2",
        dispatchId: "disp_u1",
        status: "UNKNOWN",
        payload: { worker: "codex", status: "UNKNOWN" },
      }),
    );
    await runner.waitForAutoContinue(conv);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("host_busy");
    expect(seenPrompts[0]).toContain("CRITICAL (UNKNOWN execution after Host crash/disconnect)");

    // Fail closed when queryTask throws: event stays unprocessed and no turn runs.
    runner.bindTask("task_err", "run_err", conv);
    onEventRef.fn?.(
      makeHostEvent({
        eventId: "evt_err_1",
        eventType: "worker.finished",
        taskId: "task_err",
        dispatchId: "disp_err_1",
        status: "SUCCEEDED",
        payload: { worker: "codex", status: "SUCCEEDED" },
      }),
    );
    await runner.waitForAutoContinue(conv);
    expect(querySpy).toHaveBeenCalledTimes(2);
    expect(seenPrompts).toHaveLength(1);
    expect(runner.store.listUnprocessedOutbox(conv).some((e) => e.dispatchId === "disp_err_1")).toBe(true);
    runner.close();
  });

  it("refreshes telemetry-based routing advisory only when sufficient samples exist", async () => {
    const dir = makeTempDir("zimo-super-route-");
    const workspace = makeTempDir("zimo-super-route-ws-");
    const dbPath = path.join(dir, "runner.sqlite");
    const onEventRef: { fn: ((event: TraceEvent) => void) | null } = { fn: null };
    const hostClient = createMockHostClient({ onEventRef });
    const baseMetrics = {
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
    };
    vi.spyOn(hostClient, "listWorkers").mockResolvedValue({
      workers: [
        { name: "codex", available: true, transport: "acp", authStatus: "authenticated", roles: ["developer"], supportsResume: true, version: "1", binaryPath: null },
        { name: "claude", available: true, transport: "acp", authStatus: "authenticated", roles: ["reviewer", "developer"], supportsResume: true, version: "1", binaryPath: null },
      ],
    });
    const usageSpy = vi.spyOn(hostClient, "usageSummary").mockResolvedValueOnce({
      generatedAt: "2026-12-26T00:00:00.000Z",
      engine: { available: false, enabled: false, repoDir: null, pythonPath: null, reason: "off" },
      totals: baseMetrics,
      byWorker: [
        { ...baseMetrics, worker: "codex", runtime: "codex", dashboardPort: 24843, models: [], latestGrade: null, executions: 1, succeeded: 1, activeMs: 1000 },
      ],
      recentExecutions: [],
      backfilledCount: 0,
    }).mockResolvedValueOnce({
      generatedAt: "2026-12-26T00:00:00.000Z",
      engine: { available: false, enabled: false, repoDir: null, pythonPath: null, reason: "off" },
      totals: baseMetrics,
      byWorker: [
        { ...baseMetrics, worker: "codex", runtime: "codex", dashboardPort: 24843, models: [], latestGrade: null, executions: 3, succeeded: 1, activeMs: 3000 },
        { ...baseMetrics, worker: "claude", runtime: "claude", dashboardPort: 24842, models: [], latestGrade: null, executions: 3, succeeded: 3, withCost: 3, costUsd: 0.06, activeMs: 1500 },
      ],
      recentExecutions: [],
      backfilledCount: 0,
    });

    const runner = new SuperagentRunner({
      workspace,
      zimoHome: workspace,
      dbPath,
      hostClient,
      autoContinue: false,
      streamFn: createScriptedRunnerStreamFn([]),
    });
    await runner.init();
    expect(await runner.refreshRoutingAdvisory()).toBeNull();
    const advisory = await runner.refreshRoutingAdvisory();
    expect(usageSpy).toHaveBeenCalledTimes(2);
    expect(advisory).toContain("developer: claude (success=100% (n=3), avgCost=$0.0200, avgMs=500) > codex");
    runner.close();
  });
});

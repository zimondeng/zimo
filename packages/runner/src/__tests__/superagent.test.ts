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
    const turn = { conversationId: "c", id: 1, createdAt: "", role: "assistant", content: "", estTokens: 2,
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
    const step = { toolCalls: [{ name: "list_workers", arguments: { refresh: true } }] };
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
    const step = { toolCalls: [{ name: "list_workers", arguments: { refresh: true } }] };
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

  it("shares one worker list across concurrent calls and turns, retries errors and allows refresh", async () => {
    const workspace = makeTempDir("zimo-list-");
    const hostClient = createMockHostClient();
    const list = vi.spyOn(hostClient, "listWorkers").mockRejectedValueOnce(new Error("retry"));
    const call = { name: "list_workers", arguments: {} };
    const runner = new SuperagentRunner({
      workspace, zimoHome: workspace, hostClient,
      streamFn: createScriptedRunnerStreamFn([
        { toolCalls: [call] }, { toolCalls: [call, call] }, { text: "done" },
        { toolCalls: [call] }, { toolCalls: [{ ...call, arguments: { refresh: true } }] }, { text: "done" },
      ]),
    });
    try {
      const result = await runner.sendMessage("inspect");
      expect(result.toolCalls.map(t => t.isError)).toEqual([true, false, false]);
      expect(list).toHaveBeenCalledTimes(2);
      await runner.sendMessage("refresh");
      expect(list).toHaveBeenCalledTimes(3);
      expect(list).toHaveBeenLastCalledWith({ refresh: true });
    } finally {
      runner.close();
    }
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

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { TraceEvent } from "@zimo/protocol";
import {
  AttentionGate,
  MAX_L2_SUMMARY_CHARS,
  SuperagentRunner,
  SuperagentSessionStore,
  classifyHostEvent,
  compactConversationIfNeeded,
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
    expect(res.compactedTurnCount).toBe(6);
    expect(res.remainingTurnCount).toBe(4);
    expect(res.checkpoint).toContain("task_abcdef123456");
    expect(res.checkpoint).toContain("memory_search");

    // Verbatim turns remain in SQLite even after compaction.
    expect(store.getAllTurns(first.conversation.conversationId)).toHaveLength(10);
    expect(store.getActiveTurns(first.conversation.conversationId)).toHaveLength(4);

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
    expect(output).toContain("Gates:   soft=60% (0.6E)");
    expect(output).toContain("Nothing to compact");
    expect(output).toContain("Started new 1-on-1 conversation:");
  });
});

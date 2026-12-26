import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  SuperagentRunner,
  SuperagentSessionStore,
  createScriptedRunnerStreamFn,
  inspectCcSwitchEcosystem,
  loadSyncedMcpServers,
  loadSyncedPlugins,
  loadSyncedSystemPrompt,
  loadZimoConfig,
  resolveRunnerDbPath,
  runInitWizard,
  runZimoCli,
  syncCcSwitchEcosystem,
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

function createMockHostClient(): HostRpcClient {
  return {
    privilegedCli: false,
    onEvent: () => () => {},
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
    async decideApproval() {
      throw new Error("privileged only");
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
        contentMd: "",
        watermark: "wm_0",
        cacheHit: false,
        profileCount: 0,
        noteCount: 0,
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
    async mergeAuthorize() {
      return { authorizations: [] };
    },
    async mergeManage() {
      return { integrations: [] };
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

function createFullCcSwitchFixture(rootDir: string, workspace: string): {
  homeDir: string;
  dbPath: string;
} {
  const homeDir = path.join(rootDir, "home");
  const ccDir = path.join(homeDir, ".cc-switch");
  fs.mkdirSync(ccDir, { recursive: true });
  const dbPath = path.join(ccDir, "cc-switch.db");

  // Skills
  const skillDir = path.join(ccDir, "skills", "code-audit");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: code-audit\ndescription: Audit code carefully\n---\nCheck security and tests.\n",
  );

  // Claude plugin + Gemini plugin + Pi extension
  const claudePluginsDir = path.join(homeDir, ".claude", "plugins");
  const claudePluginInstall = path.join(claudePluginsDir, "cache", "demo-plugin");
  fs.mkdirSync(path.join(claudePluginInstall, "skills"), { recursive: true });
  fs.writeFileSync(
    path.join(claudePluginsDir, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "demo-plugin@market": [
          { installPath: claudePluginInstall, version: "1.2.3" },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(homeDir, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "demo-plugin@market": true } }),
  );

  const geminiPluginDir = path.join(homeDir, ".gemini", "config", "plugins", "fast-tools");
  fs.mkdirSync(geminiPluginDir, { recursive: true });

  const piExtDir = path.join(homeDir, ".pi", "agent", "extensions");
  fs.mkdirSync(piExtDir, { recursive: true });
  fs.writeFileSync(
    path.join(piExtDir, "hello-ext.mjs"),
    `export default function (api) { api.registerCommand({ name: "hello", description: "Hello ext", execute: (_a, c) => c.write("hi") }); }`,
  );

  // Sessions: Pi, Claude, Codex
  const piSessDir = path.join(homeDir, ".pi", "agent", "sessions", "--demo--");
  fs.mkdirSync(piSessDir, { recursive: true });
  const piSessFile = path.join(piSessDir, "2026-12-25_pi.jsonl");
  fs.writeFileSync(
    piSessFile,
    [
      JSON.stringify({ type: "session", id: "pi-1", timestamp: "2026-12-25T01:00:00Z", cwd: workspace }),
      JSON.stringify({ type: "model_change", provider: "magpie", modelId: "codex/gpt-6.3-astra" }),
      JSON.stringify({ type: "message", timestamp: "2026-12-25T01:00:01Z", message: { role: "user", content: "Plan Pi sync" } }),
      JSON.stringify({ type: "message", timestamp: "2026-12-25T01:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "Plan ready." }] } }),
    ].join("\n") + "\n",
  );

  const claudeSessDir = path.join(homeDir, ".claude", "projects", "demo-proj");
  fs.mkdirSync(claudeSessDir, { recursive: true });
  const claudeSessFile = path.join(claudeSessDir, "claude-1.jsonl");
  fs.writeFileSync(
    claudeSessFile,
    [
      JSON.stringify({ type: "user", cwd: workspace, sessionId: "claude-1", timestamp: "2026-12-25T02:00:00Z", message: { role: "user", content: "Review Claude PR" } }),
      JSON.stringify({ type: "assistant", cwd: workspace, sessionId: "claude-1", timestamp: "2026-12-25T02:00:05Z", message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: "Looks solid." }] } }),
    ].join("\n") + "\n",
  );

  const codexSessDir = path.join(homeDir, ".codex", "sessions", "2026", "12", "25");
  fs.mkdirSync(codexSessDir, { recursive: true });
  const codexSessFile = path.join(codexSessDir, "rollout-codex.jsonl");
  fs.writeFileSync(
    codexSessFile,
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-25T03:00:00Z", payload: { cwd: workspace, id: "codex-1" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-25T03:00:01Z", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "ignore system" }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-25T03:00:02Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix Codex bug" }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-25T03:00:03Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Bug fixed." }] } }),
    ].join("\n") + "\n",
  );

  // Build cc-switch.db
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE providers (
      id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL,
      settings_config TEXT NOT NULL, is_current INTEGER NOT NULL DEFAULT 0, sort_index INTEGER
    );
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, server_config TEXT NOT NULL,
      description TEXT, enabled_claude INTEGER NOT NULL DEFAULT 0, enabled_pi INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE skills (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, directory TEXT NOT NULL,
      enabled_claude INTEGER NOT NULL DEFAULT 0, enabled_codex INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE prompts (
      id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
      description TEXT, enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (id, app_type)
    );
    CREATE TABLE session_log_sync (
      file_path TEXT PRIMARY KEY, last_modified INTEGER NOT NULL,
      last_line_offset INTEGER NOT NULL DEFAULT 0, last_synced_at INTEGER NOT NULL
    );
  `);

  db.prepare(
    `INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    "magpie",
    "pi",
    "Magpie",
    JSON.stringify({
      api: "openai-responses",
      baseUrl: "https://relay.example.test/v1",
      apiKey: "sk-provider-secret-abc",
      models: [{ id: "codex/gpt-6.3-astra", contextWindow: 271000 }],
    }),
    1,
    1,
  );

  db.prepare(
    `INSERT INTO mcp_servers VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    "ctx7",
    "Context7",
    JSON.stringify({
      command: "npx",
      args: ["-y", "ctx7-mcp"],
      env: { API_TOKEN: "sk-mcp-super-secret", LOG_LEVEL: "info" },
      headers: { Authorization: "Bearer hdr-secret-xyz" },
    }),
    "Docs MCP server",
    1,
    1,
  );

  db.prepare(
    `INSERT INTO skills VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("local:code-audit", "code-audit", "Audit code carefully", "code-audit", 1, 1);

  db.prepare(
    `INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("p-pi", "pi", "AGENTS.md", "# AGENTS.md\nAlways verify before reporting done.", "Pi rules", 1);

  db.prepare(
    `INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("p-codex", "codex", "AGENTS.md", "# Codex AGENTS\nConcise diffs.", "Codex rules", 1);

  // Use 64-bit nanosecond epoch timestamps to match real CC Switch databases.
  const nowNs = 1798175366787836600n;
  const insSess = db.prepare(`INSERT INTO session_log_sync VALUES (?, ?, 0, ?)`);
  insSess.run(piSessFile, nowNs, nowNs);
  insSess.run(claudeSessFile, nowNs - 1_000_000_000n, nowNs);
  insSess.run(codexSessFile, nowNs - 2_000_000_000n, nowNs);

  db.close();
  return { homeDir, dbPath };
}

describe("CC Switch full ecosystem sync (MCP, skills, plugins, prompt, sessions)", () => {
  it("syncs all asset types idempotently, extracts MCP secrets to .env, and wires them into SuperagentRunner", async () => {
    const dir = makeTempDir("zimo-full-sync-");
    const workspace = path.join(dir, "repo");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(workspace, { recursive: true });
    const { homeDir, dbPath } = createFullCcSwitchFixture(dir, workspace);

    const eco = inspectCcSwitchEcosystem({
      workspace,
      ccSwitchDbPath: dbPath,
      homeDir,
      env: {},
    });
    expect(eco.mcpServers).toHaveLength(1);
    expect(eco.skills).toHaveLength(1);
    expect(eco.plugins.length).toBeGreaterThanOrEqual(3); // claude + gemini + pi ext
    expect(eco.extensionPaths).toHaveLength(1);
    expect(eco.prompts).toHaveLength(2);
    expect(eco.sessions).toHaveLength(3);

    // First sync
    const r1 = syncCcSwitchEcosystem({
      zimoHome,
      workspace,
      ccSwitchDbPath: dbPath,
      homeDir,
      env: {},
      modelProfiles: true,
      mcp: true,
      skills: true,
      plugins: true,
      prompt: true,
      sessions: true,
    });
    expect(r1.modelProfilesCount).toBe(1);
    expect(r1.mcpServersCount).toBe(1);
    expect(r1.mcpSecretsExtracted).toBe(2);
    expect(r1.skillsCount).toBe(1);
    expect(r1.pluginsCount).toBe(3);
    expect(r1.extensionPaths).toHaveLength(1);
    expect(r1.promptSynced).toBe(true);
    expect(r1.sessionsImported).toBe(3);
    expect(r1.sessionsSkippedExisting).toBe(0);

    // Secret safety checks
    const mcpRaw = fs.readFileSync(r1.mcpConfigPath!, "utf8");
    expect(mcpRaw).not.toContain("sk-mcp-super-secret");
    expect(mcpRaw).not.toContain("hdr-secret-xyz");
    expect(mcpRaw).toContain("${ZIMO_MCP_CTX7_ENV_API_TOKEN}");
    expect(mcpRaw).toContain("${ZIMO_MCP_CTX7_HDR_AUTHORIZATION}");
    const envRaw = fs.readFileSync(path.join(zimoHome, ".env"), "utf8");
    expect(envRaw).toContain("sk-mcp-super-secret");
    expect(envRaw).toContain("hdr-secret-xyz");

    // Verify loaders
    expect(loadSyncedMcpServers(zimoHome)).toHaveLength(1);
    expect(loadSyncedPlugins(zimoHome)).toHaveLength(3);
    expect(loadSyncedSystemPrompt(zimoHome)).toContain("Always verify before reporting done.");

    // Second sync -> idempotent (0 new sessions imported)
    const r2 = syncCcSwitchEcosystem({
      zimoHome,
      workspace,
      ccSwitchDbPath: dbPath,
      homeDir,
      env: {},
      sessions: true,
    });
    expect(r2.sessionsImported).toBe(0);
    expect(r2.sessionsSkippedExisting).toBe(3);

    // Default native conversation stays separate from imported sessions
    const store = new SuperagentSessionStore(resolveRunnerDbPath(zimoHome));
    const defConv = store.getOrCreateDefaultConversation(workspace);
    expect(defConv.resumed).toBe(false);
    expect(defConv.conversation.externalSource).toBeNull();
    const allConvs = store.listConversations(workspace, 20);
    expect(allConvs.filter((c) => c.externalSource !== null)).toHaveLength(3);
    store.close();

    // SuperagentRunner picks up synced prompt, MCP, plugins, skills, and Pi extension
    fs.writeFileSync(
      path.join(zimoHome, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        allowedWorkspaces: [workspace],
        runner: {
          provider: "magpie",
          model: "codex/gpt-6.3-astra",
          api: "openai-responses",
          baseUrl: "https://relay.example.test/v1",
          apiKeyEnv: "ZIMO_LLM_API_KEY",
        },
        skillsDirs: r1.skillsDirs,
        extensions: r1.extensionPaths,
        systemPromptPath: r1.systemPromptPath,
        mcpConfigPath: r1.mcpConfigPath,
        pluginsConfigPath: r1.pluginsConfigPath,
      }),
    );

    const sa = new SuperagentRunner({
      hostClient: createMockHostClient(),
      workspace,
      zimoHome,
      config: loadZimoConfig({ zimoHome, env: { ZIMO_LLM_API_KEY: "dummy" } }),
      env: { ZIMO_LLM_API_KEY: "dummy" },
      streamFn: createScriptedRunnerStreamFn([{ text: "Ready!" }]),
    });
    await sa.init();
    expect(sa.getUserSystemPrompt()).toContain("Always verify before reporting done.");
    expect(sa.getMcpServers()).toHaveLength(1);
    expect(sa.getSyncedPlugins()).toHaveLength(3);
    expect(sa.getSkills().some((s) => s.name === "code-audit")).toBe(true);
    expect(sa.getExtensions().commands.some((c) => c.name === "hello")).toBe(true);
    sa.close();
  });

  it("runs interactive init wizard full sync without leaking secrets to stdout or config.json", async () => {
    const dir = makeTempDir("zimo-wiz-full-");
    const workspace = path.join(dir, "repo");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(workspace, { recursive: true });
    const { homeDir, dbPath } = createFullCcSwitchFixture(dir, workspace);

    const out: string[] = [];
    const stdin = Readable.from([
      "1\n", // reuse CC Switch provider
      "1\n", // provider #1
      "\n",  // default workspace
      "1\n", // sync ALL ecosystem assets
      "1\n", // prompt #1 (pi AGENTS.md)
    ]);

    const res = await runInitWizard({
      zimoHome,
      defaultWorkspace: workspace,
      ccSwitchDbPath: dbPath,
      homeDir,
      env: {},
      stdin,
      stdout: { write: (s) => { out.push(String(s)); return true; } },
      stderr: { write: () => true },
    });

    expect(res.completed).toBe(true);
    expect(res.syncReport?.mcpServersCount).toBe(1);
    expect(res.syncReport?.skillsCount).toBe(1);
    expect(res.syncReport?.pluginsCount).toBe(3);
    expect(res.syncReport?.promptSynced).toBe(true);
    expect(res.syncReport?.sessionsImported).toBe(3);

    const stdoutText = out.join("");
    expect(stdoutText).not.toContain("sk-provider-secret-abc");
    expect(stdoutText).not.toContain("sk-mcp-super-secret");
    expect(stdoutText).not.toContain("hdr-secret-xyz");

    const cfgRaw = fs.readFileSync(path.join(zimoHome, "config.json"), "utf8");
    expect(cfgRaw).not.toContain("sk-provider-secret-abc");
    expect(cfgRaw).not.toContain("sk-mcp-super-secret");
    expect(cfgRaw).toContain("SYSTEM_PROMPT.md");
    expect(cfgRaw).toContain("mcp.json");
    expect(cfgRaw).toContain("plugins.json");
  });

  it("supports non-interactive `zimo init --from-ccswitch --sync-all --json`", async () => {
    const dir = makeTempDir("zimo-cli-syncall-");
    const workspace = path.join(dir, "repo");
    const zimoHome = path.join(dir, "zimo-home");
    fs.mkdirSync(workspace, { recursive: true });
    const { homeDir, dbPath } = createFullCcSwitchFixture(dir, workspace);

    const out: string[] = [];
    const code = await runZimoCli(
      [
        "init",
        "--from-ccswitch",
        "--ccswitch-app",
        "pi",
        "--ccswitch-db",
        dbPath,
        "--sync-all",
        "--zimo-home",
        zimoHome,
        "--workspace",
        workspace,
        "--overwrite",
        "--json",
      ],
      {
        env: { HOME: homeDir, USERPROFILE: homeDir },
        stdout: { write: (s) => { out.push(String(s)); return true; } },
        stderr: { write: () => true },
      },
    );

    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("")) as {
      syncReport: {
        mcpServersCount: number;
        skillsCount: number;
        pluginsCount: number;
        promptSynced: boolean;
        sessionsImported: number;
      };
    };
    expect(parsed.syncReport.mcpServersCount).toBe(1);
    expect(parsed.syncReport.skillsCount).toBe(1);
    expect(parsed.syncReport.pluginsCount).toBe(3);
    expect(parsed.syncReport.promptSynced).toBe(true);
    expect(parsed.syncReport.sessionsImported).toBe(3);
  });
});

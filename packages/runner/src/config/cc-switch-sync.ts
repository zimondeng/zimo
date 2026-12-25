import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelProfileConfig } from "@zimo/protocol";
import { SuperagentSessionStore, resolveRunnerDbPath } from "../superagent/session-store.js";
import { listCcSwitchProviders, resolveCcSwitchDbPath } from "./cc-switch.js";
import { DEFAULT_LLM_API_KEY_ENV, upsertZimoEnvValue } from "./config.js";

const SECRET_KEY_PATTERN = /key|token|secret|auth|pass|cookie|credential/i;
const MAX_SESSION_BYTES_TO_READ = 2 * 1024 * 1024;
const MAX_TURNS_PER_SESSION = 40;
const MAX_TURN_TEXT_CHARS = 8_000;
const MAX_SYSTEM_PROMPT_CHARS = 8_000;

export interface SyncedMcpServer {
  id: string;
  name: string;
  source: string;
  transport: "stdio" | "http" | "sse" | "unknown";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  description?: string;
  enabledFor: string[];
  secretEnvKeys: string[];
}

export interface SyncedSkillRecord {
  id: string;
  name: string;
  description: string;
  directory: string;
  resolvedPath: string | null;
  enabledFor: string[];
}

export interface SyncedPluginRecord {
  id: string;
  name: string;
  source: "claude" | "gemini" | "pi";
  enabled: boolean;
  version?: string;
  installPath?: string;
  hasSkillsDir?: boolean;
}

export interface SyncedPromptCandidate {
  id: string;
  appType: string;
  name: string;
  description: string | null;
  enabled: boolean;
  source: "ccswitch-db" | "file";
  filePath?: string;
  length: number;
  preview: string;
  content: string;
}

export interface SessionCandidate {
  source: "pi" | "claude" | "codex";
  externalSessionId: string;
  filePath: string;
  modifiedMs: number;
  matchesWorkspace: boolean;
}

export interface CcSwitchEcosystemSummary {
  dbFound: boolean;
  dbPath: string;
  homeDir: string;
  providerCount: number;
  mcpServers: Array<{
    id: string;
    name: string;
    source: string;
    transport: SyncedMcpServer["transport"];
    description?: string;
    secretKeyCount: number;
  }>;
  skills: SyncedSkillRecord[];
  skillDirs: string[];
  plugins: SyncedPluginRecord[];
  extensionPaths: string[];
  prompts: Array<Omit<SyncedPromptCandidate, "content">>;
  sessions: SessionCandidate[];
}

export interface CcSwitchSyncOptions {
  zimoHome: string;
  workspace: string;
  ccSwitchDbPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  modelProfiles?: boolean;
  mcp?: boolean;
  skills?: boolean;
  plugins?: boolean;
  prompt?: boolean;
  sessions?: boolean;
  promptId?: string;
  sessionLimit?: number;
}

export interface CcSwitchSyncReport {
  modelProfiles: ModelProfileConfig[];
  modelProfilesCount: number;
  mcpServersCount: number;
  mcpSecretsExtracted: number;
  mcpConfigPath?: string;
  skillsCount: number;
  skillsDirs: string[];
  skillsManifestPath?: string;
  pluginsCount: number;
  pluginsConfigPath?: string;
  extensionPaths: string[];
  promptSynced: boolean;
  promptSource?: string;
  systemPromptPath?: string;
  sessionsScanned: number;
  sessionsImported: number;
  sessionsSkippedExisting: number;
  warnings: string[];
}

interface RawMcpServer {
  id: string;
  name: string;
  source: string;
  config: Record<string, unknown>;
  description?: string;
  enabledFor: string[];
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

function resolveHomeDir(options: {
  ccSwitchDbPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  if (options.homeDir) {
    return path.resolve(options.homeDir);
  }
  const hasExplicitHome = Boolean(
    options.env?.["HOME"]?.trim() || options.env?.["USERPROFILE"]?.trim(),
  );
  if (options.ccSwitchDbPath && !hasExplicitHome) {
    return path.dirname(path.resolve(options.ccSwitchDbPath));
  }
  return (
    options.env?.["HOME"]?.trim() ||
    options.env?.["USERPROFILE"]?.trim() ||
    os.homedir()
  );
}

function sanitizeEnvToken(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "ITEM";
}

function normalizePathForMatch(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function extractEnabledApps(row: Record<string, unknown>): string[] {
  const apps: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith("enabled_") && Number(value) !== 0 && value !== false) {
      apps.push(key.slice("enabled_".length));
    }
  }
  return apps;
}

function inferMcpTransport(cfg: Record<string, unknown>): SyncedMcpServer["transport"] {
  const rawType = typeof cfg["type"] === "string" ? cfg["type"].toLowerCase() : "";
  if (rawType === "stdio" || typeof cfg["command"] === "string") {
    return "stdio";
  }
  if (rawType === "sse") {
    return "sse";
  }
  if (
    rawType === "http" ||
    rawType === "streamable-http" ||
    rawType === "streamablehttp" ||
    typeof cfg["url"] === "string"
  ) {
    return "http";
  }
  return "unknown";
}

function readJsonFileSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function collectRawMcpServers(
  db: DatabaseSync | null,
  homeDir: string,
): RawMcpServer[] {
  const byId = new Map<string, RawMcpServer>();

  if (db && tableExists(db, "mcp_servers")) {
    const stmt = db.prepare("SELECT * FROM mcp_servers");
    stmt.setReadBigInts(true);
    const rows = stmt.all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = String(row["id"] ?? "").trim();
      const name = String(row["name"] ?? id).trim();
      const rawCfg = typeof row["server_config"] === "string" ? row["server_config"] : "";
      if (!id || !rawCfg) continue;
      try {
        const parsed = JSON.parse(rawCfg) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          byId.set(id.toLowerCase(), {
            id,
            name,
            source: "ccswitch-db",
            config: parsed as Record<string, unknown>,
            ...(typeof row["description"] === "string" && row["description"].trim()
              ? { description: row["description"].trim() }
              : {}),
            enabledFor: extractEnabledApps(row),
          });
        }
      } catch {
        // Ignore malformed server_config row.
      }
    }
  }

  const fallbackFiles: Array<{ filePath: string; source: string }> = [
    { filePath: path.join(homeDir, ".pi", "agent", "mcp.json"), source: "pi" },
    { filePath: path.join(homeDir, ".claude.json"), source: "claude" },
    { filePath: path.join(homeDir, ".gemini", "config", "mcp_config.json"), source: "gemini" },
  ];

  for (const item of fallbackFiles) {
    const doc = readJsonFileSafe(item.filePath);
    const map =
      (doc?.["mcpServers"] && typeof doc["mcpServers"] === "object" && !Array.isArray(doc["mcpServers"])
        ? (doc["mcpServers"] as Record<string, unknown>)
        : null) ??
      (doc?.["mcp_servers"] && typeof doc["mcp_servers"] === "object" && !Array.isArray(doc["mcp_servers"])
        ? (doc["mcp_servers"] as Record<string, unknown>)
        : null);
    if (!map) continue;
    for (const [key, val] of Object.entries(map)) {
      if (byId.has(key.toLowerCase())) continue;
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      byId.set(key.toLowerCase(), {
        id: key,
        name: key,
        source: item.source,
        config: val as Record<string, unknown>,
        enabledFor: [item.source],
      });
    }
  }

  // Fallback for Codex config.toml [mcp_servers.<name>]
  const codexTomlPath = path.join(homeDir, ".codex", "config.toml");
  if (fs.existsSync(codexTomlPath)) {
    try {
      const toml = fs.readFileSync(codexTomlPath, "utf8");
      const sections = toml.split(/\r?\n(?=\[)/);
      for (const sec of sections) {
        const hdr = sec.match(/^\[mcp_servers\.["']?([^\]"'\s]+)["']?\]/i);
        if (!hdr?.[1]) continue;
        const id = hdr[1].trim();
        if (byId.has(id.toLowerCase())) continue;
        const cmd = sec.match(/^\s*command\s*=\s*["']([^"']+)["']/m)?.[1];
        const url = sec.match(/^\s*url\s*=\s*["']([^"']+)["']/m)?.[1];
        if (!cmd && !url) continue;
        byId.set(id.toLowerCase(), {
          id,
          name: id,
          source: "codex",
          config: {
            ...(cmd ? { command: cmd } : {}),
            ...(url ? { url } : {}),
          },
          enabledFor: ["codex"],
        });
      }
    } catch {
      // Ignore unreadable codex config.toml.
    }
  }

  return Array.from(byId.values());
}

function collectSkills(
  db: DatabaseSync | null,
  homeDir: string,
): { skills: SyncedSkillRecord[]; skillDirs: string[] } {
  const candidateRoots = [
    path.join(homeDir, ".cc-switch", "skills"),
    path.join(homeDir, ".agents", "skills"),
    path.join(homeDir, ".pi", "agent", "skills"),
    path.join(homeDir, ".claude", "skills"),
    path.join(homeDir, ".codex", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
  ];

  const existingRoots = candidateRoots.filter((dir) => {
    if (!fs.existsSync(dir)) return false;
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });

  const skillDirsSet = new Set<string>();
  const skills: SyncedSkillRecord[] = [];
  const seenSkillIds = new Set<string>();

  if (db && tableExists(db, "skills")) {
    const stmt = db.prepare("SELECT * FROM skills");
    stmt.setReadBigInts(true);
    const rows = stmt.all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = String(row["id"] ?? "").trim();
      const name = String(row["name"] ?? id).trim();
      const directory = String(row["directory"] ?? name).trim();
      if (!directory) continue;
      let resolvedPath: string | null = null;
      for (const root of existingRoots) {
        const candidate = path.join(root, directory);
        if (fs.existsSync(path.join(candidate, "SKILL.md"))) {
          resolvedPath = candidate;
          skillDirsSet.add(root);
          break;
        }
      }
      seenSkillIds.add(directory.toLowerCase());
      skills.push({
        id: id || directory,
        name: name || directory,
        description: String(row["description"] ?? "").trim(),
        directory,
        resolvedPath,
        enabledFor: extractEnabledApps(row),
      });
    }
  }

  for (const root of existingRoots) {
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      let hasAnySkill = false;
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillDir = path.join(root, entry.name);
        if (fs.existsSync(path.join(skillDir, "SKILL.md"))) {
          hasAnySkill = true;
          if (!seenSkillIds.has(entry.name.toLowerCase())) {
            seenSkillIds.add(entry.name.toLowerCase());
            skills.push({
              id: `local:${entry.name}`,
              name: entry.name,
              description: "",
              directory: entry.name,
              resolvedPath: skillDir,
              enabledFor: ["local"],
            });
          }
        }
      }
      if (hasAnySkill) {
        skillDirsSet.add(root);
      }
    } catch {
      // Skip unreadable root.
    }
  }

  return { skills, skillDirs: Array.from(skillDirsSet) };
}

function collectPlugins(homeDir: string): {
  plugins: SyncedPluginRecord[];
  extensionPaths: string[];
} {
  const plugins: SyncedPluginRecord[] = [];
  const extensionPaths: string[] = [];

  // Claude Code installed plugins
  const claudeSettings = readJsonFileSafe(
    path.join(homeDir, ".claude", "settings.json"),
  );
  const enabledMap =
    claudeSettings?.["enabledPlugins"] &&
    typeof claudeSettings["enabledPlugins"] === "object" &&
    !Array.isArray(claudeSettings["enabledPlugins"])
      ? (claudeSettings["enabledPlugins"] as Record<string, unknown>)
      : {};

  const claudeInstalled = readJsonFileSafe(
    path.join(homeDir, ".claude", "plugins", "installed_plugins.json"),
  );
  if (claudeInstalled) {
    const rawPlugins =
      claudeInstalled["plugins"] &&
      typeof claudeInstalled["plugins"] === "object" &&
      !Array.isArray(claudeInstalled["plugins"])
        ? (claudeInstalled["plugins"] as Record<string, unknown>)
        : claudeInstalled;
    for (const [key, val] of Object.entries(rawPlugins)) {
      if (key === "version") continue;
      const entry = Array.isArray(val) ? val[0] : val;
      const rec =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)
          : {};
      const installPath =
        typeof rec["installPath"] === "string" && rec["installPath"].trim()
          ? rec["installPath"].trim()
          : undefined;
      const version =
        typeof rec["version"] === "string" && rec["version"].trim()
          ? rec["version"].trim()
          : undefined;
      const hasSkillsDir = installPath
        ? fs.existsSync(path.join(installPath, "skills"))
        : false;
      const enabled =
        typeof enabledMap[key] === "boolean" ? (enabledMap[key] as boolean) : true;
      plugins.push({
        id: key,
        name: key.split("@")[0] ?? key,
        source: "claude",
        enabled,
        ...(version ? { version } : {}),
        ...(installPath ? { installPath } : {}),
        hasSkillsDir,
      });
    }
  }

  // Gemini / Antigravity plugins
  const geminiPluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  if (fs.existsSync(geminiPluginsDir)) {
    try {
      for (const entry of fs.readdirSync(geminiPluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const fullPath = path.join(geminiPluginsDir, entry.name);
        plugins.push({
          id: `gemini:${entry.name}`,
          name: entry.name,
          source: "gemini",
          enabled: true,
          installPath: fullPath,
          hasSkillsDir: fs.existsSync(path.join(fullPath, "skills")),
        });
      }
    } catch {
      // Ignore unreadable gemini plugins dir.
    }
  }

  // Pi extensions
  const piExtDir = path.join(homeDir, ".pi", "agent", "extensions");
  if (fs.existsSync(piExtDir)) {
    try {
      for (const entry of fs.readdirSync(piExtDir, { withFileTypes: true })) {
        const fullPath = path.join(piExtDir, entry.name);
        if (entry.isFile() && /\.(?:mjs|js)$/i.test(entry.name)) {
          extensionPaths.push(fullPath);
          plugins.push({
            id: `pi:${entry.name}`,
            name: entry.name,
            source: "pi",
            enabled: true,
            installPath: fullPath,
          });
        } else if (entry.isDirectory()) {
          for (const idx of ["index.mjs", "index.js"]) {
            const idxPath = path.join(fullPath, idx);
            if (fs.existsSync(idxPath)) {
              extensionPaths.push(idxPath);
              plugins.push({
                id: `pi:${entry.name}`,
                name: entry.name,
                source: "pi",
                enabled: true,
                installPath: idxPath,
              });
              break;
            }
          }
        }
      }
    } catch {
      // Ignore unreadable pi extensions dir.
    }
  }

  return { plugins, extensionPaths };
}

function promptRank(p: SyncedPromptCandidate): number {
  if (p.source === "ccswitch-db") {
    if (p.enabled && p.appType === "pi") return 0;
    if (p.enabled && p.appType === "codex") return 1;
    if (p.enabled && p.appType === "claude") return 2;
    if (p.enabled && p.appType === "agy") return 3;
    if (p.appType === "pi") return 4;
    if (p.enabled) return 5;
    return 6;
  }
  if (p.appType === "pi") return 7;
  if (p.appType === "codex") return 8;
  return 9;
}

function collectPrompts(
  db: DatabaseSync | null,
  homeDir: string,
): SyncedPromptCandidate[] {
  const results: SyncedPromptCandidate[] = [];

  if (db && tableExists(db, "prompts")) {
    const rows = db
      .prepare(
        "SELECT id, app_type, name, content, description, enabled FROM prompts",
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const content = typeof row["content"] === "string" ? row["content"].trim() : "";
      if (!content) continue;
      results.push({
        id: String(row["id"] ?? ""),
        appType: String(row["app_type"] ?? "unknown"),
        name: String(row["name"] ?? "System Prompt"),
        description:
          typeof row["description"] === "string" ? row["description"] : null,
        enabled: Number(row["enabled"] ?? 0) !== 0,
        source: "ccswitch-db",
        length: content.length,
        preview: content.replace(/\s+/g, " ").slice(0, 80),
        content,
      });
    }
  }

  const fileFallbacks: Array<{ appType: string; filePath: string }> = [
    { appType: "pi", filePath: path.join(homeDir, ".pi", "agent", "AGENTS.md") },
    { appType: "codex", filePath: path.join(homeDir, ".codex", "AGENTS.md") },
    { appType: "claude", filePath: path.join(homeDir, ".claude", "CLAUDE.md") },
  ];
  for (const fb of fileFallbacks) {
    if (!fs.existsSync(fb.filePath)) continue;
    try {
      const content = fs.readFileSync(fb.filePath, "utf8").trim();
      if (!content) continue;
      results.push({
        id: `file:${fb.appType}:${path.basename(fb.filePath)}`,
        appType: fb.appType,
        name: `${fb.appType}/${path.basename(fb.filePath)}`,
        description: fb.filePath,
        enabled: true,
        source: "file",
        filePath: fb.filePath,
        length: content.length,
        preview: content.replace(/\s+/g, " ").slice(0, 80),
        content,
      });
    } catch {
      // Ignore unreadable fallback file.
    }
  }

  results.sort((a, b) => promptRank(a) - promptRank(b));
  return results;
}

function classifySessionSource(
  filePath: string,
): "pi" | "claude" | "codex" | null {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  if (!norm.endsWith(".jsonl")) return null;
  if (norm.includes("/.pi/agent/sessions/")) return "pi";
  if (norm.includes("/.claude/projects/")) return "claude";
  if (norm.includes("/.codex/sessions/")) return "codex";
  return null;
}

function walkJsonlFilesBounded(
  rootDir: string,
  maxFiles: number,
  maxDepth = 4,
): string[] {
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (out.length >= maxFiles || depth > maxDepth || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push(full);
      } else if (entry.isDirectory()) {
        visit(full, depth + 1);
      }
    }
  };
  visit(rootDir, 0);
  return out;
}

function collectSessionCandidates(
  db: DatabaseSync | null,
  homeDir: string,
  workspace: string,
): SessionCandidate[] {
  const wsNorm = normalizePathForMatch(workspace);
  const wsSlug = workspace
    .replace(/[:\\/]+/g, "-")
    .replace(/-+/g, "-")
    .toLowerCase();
  const seen = new Set<string>();
  const candidates: SessionCandidate[] = [];

  const consider = (rawPath: string, hintModMs?: number) => {
    if (!rawPath || rawPath.startsWith("agy:")) return;
    const source = classifySessionSource(rawPath);
    if (!source) return;
    const resolved = path.resolve(rawPath);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !fs.existsSync(resolved)) return;
    seen.add(key);

    let modifiedMs = hintModMs ?? 0;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size === 0) return;
      modifiedMs = stat.mtimeMs;
    } catch {
      return;
    }

    const normLower = normalizePathForMatch(resolved);
    const matchesWorkspace =
      normLower.includes(wsNorm) || normLower.includes(wsSlug);

    candidates.push({
      source,
      externalSessionId: resolved,
      filePath: resolved,
      modifiedMs,
      matchesWorkspace,
    });
  };

  if (db && tableExists(db, "session_log_sync")) {
    const rows = db
      .prepare(
        "SELECT file_path FROM session_log_sync ORDER BY last_modified DESC LIMIT 80",
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      consider(String(row["file_path"] ?? ""));
    }
  }

  for (const dir of [
    path.join(homeDir, ".pi", "agent", "sessions"),
    path.join(homeDir, ".claude", "projects"),
    path.join(homeDir, ".codex", "sessions"),
  ]) {
    for (const fp of walkJsonlFilesBounded(dir, 30)) {
      consider(fp);
    }
  }

  candidates.sort((a, b) => {
    if (a.matchesWorkspace !== b.matchesWorkspace) {
      return a.matchesWorkspace ? -1 : 1;
    }
    return b.modifiedMs - a.modifiedMs;
  });

  return candidates;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (
          (rec["type"] === "text" ||
            rec["type"] === "input_text" ||
            rec["type"] === "output_text") &&
          typeof rec["text"] === "string"
        ) {
          parts.push(rec["text"]);
        }
      }
    }
    return parts.join("").trim();
  }
  return "";
}

function readJsonlLinesBounded(filePath: string): string[] {
  const stat = fs.statSync(filePath);
  if (stat.size <= MAX_SESSION_BYTES_TO_READ) {
    return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(MAX_SESSION_BYTES_TO_READ);
    const offset = Math.max(0, stat.size - MAX_SESSION_BYTES_TO_READ);
    fs.readSync(fd, buf, 0, MAX_SESSION_BYTES_TO_READ, offset);
    const lines = buf.toString("utf8").split(/\r?\n/);
    lines.shift(); // Drop potentially truncated first line.
    return lines.filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

interface ParsedExternalSession {
  workspace: string;
  title: string;
  modelProvider: string | null;
  modelId: string | null;
  createdAt: string;
  updatedAt: string;
  turns: Array<{ role: "user" | "assistant"; content: string; createdAt?: string }>;
}

function parseExternalSessionFile(
  candidate: SessionCandidate,
  fallbackWorkspace: string,
): ParsedExternalSession | null {
  let lines: string[];
  try {
    lines = readJsonlLinesBounded(candidate.filePath);
  } catch {
    return null;
  }

  let cwd: string | null = null;
  let modelProvider: string | null = null;
  let modelId: string | null = null;
  let createdAt: string | null = null;
  let updatedAt: string | null = null;
  const turns: Array<{ role: "user" | "assistant"; content: string; createdAt?: string }> = [];

  const pushTurn = (
    role: "user" | "assistant",
    rawContent: unknown,
    timestamp?: unknown,
  ) => {
    const text = extractTextFromContent(rawContent);
    if (!text) return;
    const capped =
      text.length > MAX_TURN_TEXT_CHARS
        ? `${text.slice(0, MAX_TURN_TEXT_CHARS)}…`
        : text;
    const ts =
      typeof timestamp === "string" && !Number.isNaN(Date.parse(timestamp))
        ? timestamp
        : undefined;
    if (ts) {
      if (!createdAt) createdAt = ts;
      updatedAt = ts;
    }
    turns.push({ role, content: capped, ...(ts ? { createdAt: ts } : {}) });
  };

  for (const line of lines) {
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      rec = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    if (candidate.source === "pi") {
      if (rec["type"] === "session") {
        if (typeof rec["cwd"] === "string") cwd = rec["cwd"];
        if (typeof rec["timestamp"] === "string") createdAt = rec["timestamp"];
      } else if (rec["type"] === "model_change") {
        if (typeof rec["provider"] === "string") modelProvider = rec["provider"];
        if (typeof rec["modelId"] === "string") modelId = rec["modelId"];
      } else if (rec["type"] === "message") {
        const msg = rec["message"];
        if (msg && typeof msg === "object" && !Array.isArray(msg)) {
          const m = msg as Record<string, unknown>;
          if (m["role"] === "user" || m["role"] === "assistant") {
            pushTurn(m["role"], m["content"], rec["timestamp"]);
          }
        }
      }
    } else if (candidate.source === "claude") {
      if (!cwd && typeof rec["cwd"] === "string") {
        cwd = rec["cwd"];
      }
      if (rec["type"] === "user" || rec["type"] === "assistant") {
        const msg = rec["message"];
        if (msg && typeof msg === "object" && !Array.isArray(msg)) {
          const m = msg as Record<string, unknown>;
          if (typeof m["model"] === "string" && !modelId) {
            modelId = m["model"];
          }
          pushTurn(rec["type"], m["content"], rec["timestamp"]);
        } else {
          pushTurn(rec["type"], rec["content"], rec["timestamp"]);
        }
      }
    } else if (candidate.source === "codex") {
      const payload =
        rec["payload"] && typeof rec["payload"] === "object" && !Array.isArray(rec["payload"])
          ? (rec["payload"] as Record<string, unknown>)
          : null;
      if (rec["type"] === "session_meta" && payload) {
        if (typeof payload["cwd"] === "string") cwd = payload["cwd"];
        if (typeof rec["timestamp"] === "string") createdAt = rec["timestamp"];
      } else if (rec["type"] === "response_item" && payload && payload["type"] === "message") {
        const role = payload["role"];
        if (role === "user" || role === "assistant") {
          pushTurn(role, payload["content"], rec["timestamp"]);
        }
      }
    }
  }

  if (turns.length === 0) {
    return null;
  }

  const trimmedTurns = turns.slice(-MAX_TURNS_PER_SESSION);
  const firstUser = trimmedTurns.find((t) => t.role === "user");
  const titleBase = firstUser
    ? firstUser.content.replace(/\s+/g, " ").slice(0, 48)
    : path.basename(candidate.filePath, ".jsonl");
  const mtimeIso = new Date(candidate.modifiedMs || Date.now()).toISOString();

  return {
    workspace: cwd || fallbackWorkspace,
    title: `[${candidate.source}] ${titleBase}`,
    modelProvider,
    modelId,
    createdAt: createdAt ?? mtimeIso,
    updatedAt: updatedAt ?? mtimeIso,
    turns: trimmedTurns,
  };
}

function openCcSwitchDbReadOnly(
  ccSwitchDbPath?: string,
  env?: NodeJS.ProcessEnv,
): { db: DatabaseSync | null; dbPath: string; dbFound: boolean } {
  const dbPath = resolveCcSwitchDbPath(ccSwitchDbPath, env);
  if (!fs.existsSync(dbPath)) {
    return { db: null, dbPath, dbFound: false };
  }
  try {
    return {
      db: new DatabaseSync(dbPath, { readOnly: true }),
      dbPath,
      dbFound: true,
    };
  } catch {
    return { db: null, dbPath, dbFound: false };
  }
}

export function inspectCcSwitchEcosystem(options: {
  workspace: string;
  ccSwitchDbPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): CcSwitchEcosystemSummary {
  const homeDir = resolveHomeDir(options);
  const { db, dbPath, dbFound } = openCcSwitchDbReadOnly(
    options.ccSwitchDbPath,
    options.env,
  );
  try {
    let providerCount = 0;
    if (dbFound) {
      try {
        providerCount = listCcSwitchProviders({
          dbPath,
          env: options.env,
        }).length;
      } catch {
        providerCount = 0;
      }
    }

    const rawMcp = collectRawMcpServers(db, homeDir);
    const { skills, skillDirs } = collectSkills(db, homeDir);
    const { plugins, extensionPaths } = collectPlugins(homeDir);
    const prompts = collectPrompts(db, homeDir);
    const sessions = collectSessionCandidates(db, homeDir, options.workspace);

    return {
      dbFound,
      dbPath,
      homeDir,
      providerCount,
      mcpServers: rawMcp.map((s) => {
        const envObj =
          s.config["env"] && typeof s.config["env"] === "object"
            ? (s.config["env"] as Record<string, unknown>)
            : {};
        const hdrObj =
          s.config["headers"] && typeof s.config["headers"] === "object"
            ? (s.config["headers"] as Record<string, unknown>)
            : {};
        const secretKeyCount = [...Object.keys(envObj), ...Object.keys(hdrObj)].filter(
          (k) => SECRET_KEY_PATTERN.test(k),
        ).length;
        return {
          id: s.id,
          name: s.name,
          source: s.source,
          transport: inferMcpTransport(s.config),
          ...(s.description ? { description: s.description } : {}),
          secretKeyCount,
        };
      }),
      skills,
      skillDirs,
      plugins,
      extensionPaths,
      prompts: prompts.map(({ content: _content, ...rest }) => rest),
      sessions,
    };
  } finally {
    db?.close();
  }
}

export function buildModelProfilesFromCcSwitch(options: {
  ccSwitchDbPath?: string;
  env?: NodeJS.ProcessEnv;
}): ModelProfileConfig[] {
  let providers;
  try {
    providers = listCcSwitchProviders({
      ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
      env: options.env,
    });
  } catch {
    return [];
  }
  const profiles: ModelProfileConfig[] = [];
  const seen = new Set<string>();
  for (const p of providers) {
    const models =
      p.models.length > 0
        ? p.models
        : p.defaultModel
          ? [{ id: p.defaultModel, contextWindow: p.contextWindow ?? undefined }]
          : [];
    for (const m of models) {
      const id = `ccswitch:${p.appType}/${p.id}/${m.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const ctx = m.contextWindow ?? p.contextWindow ?? undefined;
      profiles.push({
        id,
        label: `${p.name} / ${m.id} [${p.appType}]`,
        provider: p.id,
        model: m.id,
        api: p.api,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        apiKeyEnv: DEFAULT_LLM_API_KEY_ENV,
        ...(ctx !== undefined ? { contextWindow: ctx } : {}),
      });
    }
  }
  return profiles;
}

export function syncCcSwitchEcosystem(
  options: CcSwitchSyncOptions,
): CcSwitchSyncReport {
  const homeDir = resolveHomeDir(options);
  const warnings: string[] = [];
  const report: CcSwitchSyncReport = {
    modelProfiles: [],
    modelProfilesCount: 0,
    mcpServersCount: 0,
    mcpSecretsExtracted: 0,
    skillsCount: 0,
    skillsDirs: [],
    pluginsCount: 0,
    extensionPaths: [],
    promptSynced: false,
    sessionsScanned: 0,
    sessionsImported: 0,
    sessionsSkippedExisting: 0,
    warnings,
  };

  fs.mkdirSync(options.zimoHome, { recursive: true });

  const { db, dbPath, dbFound } = openCcSwitchDbReadOnly(
    options.ccSwitchDbPath,
    options.env,
  );

  try {
    // 1. Model profiles (redacted metadata only)
    if (options.modelProfiles !== false && dbFound) {
      const profiles = buildModelProfilesFromCcSwitch({
        ccSwitchDbPath: dbPath,
        env: options.env,
      });
      report.modelProfiles = profiles;
      report.modelProfilesCount = profiles.length;
    }

    // 2. MCP servers (extract secret env/header values into <zimoHome>/.env)
    if (options.mcp) {
      const rawMcp = collectRawMcpServers(db, homeDir);
      const sanitizedServers: SyncedMcpServer[] = [];
      for (const s of rawMcp) {
        const cfg = s.config;
        const secretEnvKeys: string[] = [];
        const safeId = sanitizeEnvToken(s.id);

        const sanitizeMap = (
          rawMap: unknown,
          prefix: string,
        ): Record<string, string> | undefined => {
          if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
            return undefined;
          }
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
            if (v === undefined || v === null) continue;
            const strVal = String(v);
            if (
              SECRET_KEY_PATTERN.test(k) &&
              strVal.length > 0 &&
              !strVal.startsWith("${")
            ) {
              const envKey = `ZIMO_MCP_${safeId}_${prefix}_${sanitizeEnvToken(k)}`;
              upsertZimoEnvValue(options.zimoHome, envKey, strVal);
              out[k] = `\${${envKey}}`;
              secretEnvKeys.push(envKey);
              report.mcpSecretsExtracted += 1;
            } else {
              out[k] = strVal;
            }
          }
          return Object.keys(out).length > 0 ? out : undefined;
        };

        const envMap = sanitizeMap(cfg["env"], "ENV");
        const headersMap = sanitizeMap(cfg["headers"], "HDR");
        const command = typeof cfg["command"] === "string" ? cfg["command"] : undefined;
        const args = Array.isArray(cfg["args"])
          ? cfg["args"].map((a) => String(a))
          : undefined;
        const url = typeof cfg["url"] === "string" ? cfg["url"] : undefined;

        sanitizedServers.push({
          id: s.id,
          name: s.name,
          source: s.source,
          transport: inferMcpTransport(cfg),
          ...(command ? { command } : {}),
          ...(args ? { args } : {}),
          ...(url ? { url } : {}),
          ...(envMap ? { env: envMap } : {}),
          ...(headersMap ? { headers: headersMap } : {}),
          ...(s.description ? { description: s.description } : {}),
          enabledFor: s.enabledFor,
          secretEnvKeys,
        });
      }

      if (sanitizedServers.length > 0) {
        const mcpConfigPath = path.join(options.zimoHome, "mcp.json");
        fs.writeFileSync(
          mcpConfigPath,
          `${JSON.stringify({ schemaVersion: 1, servers: sanitizedServers }, null, 2)}\n`,
          "utf8",
        );
        report.mcpConfigPath = mcpConfigPath;
        report.mcpServersCount = sanitizedServers.length;
      }
    }

    // 3. Plugins (+ optional extension paths and plugin-bundled skills/)
    const pluginSkillDirs: string[] = [];
    if (options.plugins) {
      const { plugins, extensionPaths } = collectPlugins(homeDir);
      if (plugins.length > 0) {
        const pluginsConfigPath = path.join(options.zimoHome, "plugins.json");
        fs.writeFileSync(
          pluginsConfigPath,
          `${JSON.stringify({ schemaVersion: 1, plugins }, null, 2)}\n`,
          "utf8",
        );
        report.pluginsConfigPath = pluginsConfigPath;
        report.pluginsCount = plugins.length;
      }
      report.extensionPaths = extensionPaths;
      for (const p of plugins) {
        if (p.enabled && p.hasSkillsDir && p.installPath) {
          pluginSkillDirs.push(path.join(p.installPath, "skills"));
        }
      }
    }

    // 4. Skills (manifest + skillDirs in config.json)
    if (options.skills) {
      const { skills, skillDirs } = collectSkills(db, homeDir);
      const mergedDirs = Array.from(new Set([...skillDirs, ...pluginSkillDirs]));
      report.skillsCount = skills.length;
      report.skillsDirs = mergedDirs;
      if (skills.length > 0 || mergedDirs.length > 0) {
        const manifestPath = path.join(options.zimoHome, "synced-skills.json");
        fs.writeFileSync(
          manifestPath,
          `${JSON.stringify({ schemaVersion: 1, skillDirs: mergedDirs, skills }, null, 2)}\n`,
          "utf8",
        );
        report.skillsManifestPath = manifestPath;
      }
    }

    // 5. System prompt
    if (options.prompt) {
      const prompts = collectPrompts(db, homeDir);
      const chosen = options.promptId
        ? prompts.find((p) => p.id === options.promptId) ?? prompts[0]
        : prompts[0];
      if (chosen) {
        const promptPath = path.join(options.zimoHome, "SYSTEM_PROMPT.md");
        fs.writeFileSync(promptPath, `${chosen.content}\n`, "utf8");
        report.promptSynced = true;
        report.promptSource = `${chosen.appType}/${chosen.name}`;
        report.systemPromptPath = promptPath;
      }
    }

    // 6. Recent sessions (idempotent import into runner.sqlite)
    if (options.sessions) {
      const limit = Math.max(1, Math.min(100, options.sessionLimit ?? 15));
      const candidates = collectSessionCandidates(
        db,
        homeDir,
        options.workspace,
      ).slice(0, limit);
      report.sessionsScanned = candidates.length;

      if (candidates.length > 0) {
        const store = new SuperagentSessionStore(resolveRunnerDbPath(options.zimoHome));
        try {
          for (const candidate of candidates) {
            const parsed = parseExternalSessionFile(candidate, options.workspace);
            if (!parsed) continue;
            const res = store.upsertImportedConversation({
              workspace: options.workspace,
              title: parsed.title,
              externalSource: candidate.source,
              externalSessionId: candidate.externalSessionId,
              modelProvider: parsed.modelProvider,
              modelId: parsed.modelId,
              createdAt: parsed.createdAt,
              updatedAt: parsed.updatedAt,
              turns: parsed.turns,
            });
            if (res.imported) {
              report.sessionsImported += 1;
            } else {
              report.sessionsSkippedExisting += 1;
            }
          }
        } catch (err) {
          warnings.push(
            `Session sync warning: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          store.close();
        }
      }
    }
  } finally {
    db?.close();
  }

  return report;
}

export function loadSyncedMcpServers(
  zimoHome: string,
  customPath?: string,
): SyncedMcpServer[] {
  const filePath = customPath ?? path.join(zimoHome, "mcp.json");
  const doc = readJsonFileSafe(filePath);
  const rawServers = doc?.["servers"];
  if (!Array.isArray(rawServers)) {
    return [];
  }
  return rawServers.filter(
    (s): s is SyncedMcpServer =>
      Boolean(s && typeof s === "object" && typeof (s as SyncedMcpServer).id === "string"),
  );
}

export function loadSyncedPlugins(
  zimoHome: string,
  customPath?: string,
): SyncedPluginRecord[] {
  const filePath = customPath ?? path.join(zimoHome, "plugins.json");
  const doc = readJsonFileSafe(filePath);
  const rawPlugins = doc?.["plugins"];
  if (!Array.isArray(rawPlugins)) {
    return [];
  }
  return rawPlugins.filter(
    (p): p is SyncedPluginRecord =>
      Boolean(p && typeof p === "object" && typeof (p as SyncedPluginRecord).id === "string"),
  );
}

export function loadSyncedSystemPrompt(
  zimoHome: string,
  customPath?: string,
): string | null {
  const filePath = customPath ?? path.join(zimoHome, "SYSTEM_PROMPT.md");
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const content = fs.readFileSync(filePath, "utf8").trim();
    if (!content) {
      return null;
    }
    return content.length > MAX_SYSTEM_PROMPT_CHARS
      ? content.slice(0, MAX_SYSTEM_PROMPT_CHARS)
      : content;
  } catch {
    return null;
  }
}

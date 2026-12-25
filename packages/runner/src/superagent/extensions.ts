import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  CLI_ONLY_RPC_METHODS,
  RUNNER_TOOL_METHODS,
  type TraceEvent,
} from "@zimo/protocol";
import type { CompactionResult } from "./compaction.js";
import type { LoadedSkill } from "./skills.js";

const BUILTIN_MEMORY_RECALL_TOOLS = new Set([
  "memory_search",
  "memory_read",
  "memory_get_brief",
  "memory_query_sql",
]);

const FORBIDDEN_TOOL_NAMES = new Set<string>([
  ...CLI_ONLY_RPC_METHODS,
  ...RUNNER_TOOL_METHODS,
  ...BUILTIN_MEMORY_RECALL_TOOLS,
]);

export interface ExtensionCommandContext {
  workspace: string;
  zimoHome: string;
  conversationId: string;
  write(text: string): void;
  sendMessage(prompt: string): Promise<string>;
  getSkills(): readonly LoadedSkill[];
}

export interface ExtensionCommand {
  name: string;
  description: string;
  argumentHint?: string;
  execute(args: string, ctx: ExtensionCommandContext): Promise<void> | void;
}

export interface ExtensionHookMap {
  session_start: (payload: {
    conversationId: string;
    workspace: string;
    resumed: boolean;
  }) => Promise<void> | void;
  before_prompt: (payload: {
    input: string;
    conversationId: string;
  }) => Promise<string | void> | string | void;
  after_turn: (payload: {
    input: string;
    finalText: string;
    conversationId: string;
    durationMs: number;
  }) => Promise<void> | void;
  worker_event: (event: TraceEvent) => Promise<void> | void;
  compaction: (result: CompactionResult) => Promise<void> | void;
}

export type ExtensionHookName = keyof ExtensionHookMap;

export interface ZimoExtensionApi {
  readonly workspace: string;
  readonly zimoHome: string;
  registerCommand(command: ExtensionCommand): void;
  registerTool(tool: AgentTool<any>): void;
  registerSystemPromptSection(title: string, content: string): void;
  on<K extends ExtensionHookName>(hook: K, handler: ExtensionHookMap[K]): void;
}

export interface ExtensionLoadError {
  filePath: string;
  error: string;
}

export interface LoadedExtensionInfo {
  name: string;
  filePath: string;
  source: "workspace" | "global" | "custom";
  commands: string[];
  tools: string[];
  hooks: ExtensionHookName[];
  promptSections: number;
}

export interface LoadedExtensionsSummary {
  extensions: LoadedExtensionInfo[];
  commands: ExtensionCommand[];
  tools: AgentTool<any>[];
  promptSections: Array<{ title: string; content: string }>;
  hooks: { [K in ExtensionHookName]: ExtensionHookMap[K][] };
  errors: ExtensionLoadError[];
}

export interface LoadExtensionsOptions {
  workspace: string;
  zimoHome: string;
  extraPaths?: readonly string[];
}

function collectExtensionFilesFromDir(
  dirPath: string,
  source: "workspace" | "global" | "custom",
  out: Array<{ filePath: string; source: "workspace" | "global" | "custom" }>,
): void {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isFile() && /\.(?:mjs|js)$/i.test(entry.name)) {
      out.push({ filePath: fullPath, source });
      continue;
    }
    if (entry.isDirectory()) {
      for (const indexName of ["index.mjs", "index.js"]) {
        const idxPath = path.join(fullPath, indexName);
        if (fs.existsSync(idxPath) && fs.statSync(idxPath).isFile()) {
          out.push({ filePath: idxPath, source });
          break;
        }
      }
    }
  }
}

export function createEmptyExtensionsSummary(): LoadedExtensionsSummary {
  return {
    extensions: [],
    commands: [],
    tools: [],
    promptSections: [],
    hooks: {
      session_start: [],
      before_prompt: [],
      after_turn: [],
      worker_event: [],
      compaction: [],
    },
    errors: [],
  };
}

/**
 * Loads local ESM extension modules from `<zimoHome>/extensions/`,
 * `<workspace>/.zimo/extensions/`, and explicit config `extraPaths`.
 *
 * Security invariants:
 * - Tools named after CLI-only RPC methods (e.g. `decide_approval`, `memory_upsert_note`)
 *   or colliding with built-in orchestration/memory tools are strictly rejected.
 * - Individual extension failures are isolated into `errors[]`.
 */
export async function loadExtensions(
  options: LoadExtensionsOptions,
): Promise<LoadedExtensionsSummary> {
  const summary = createEmptyExtensionsSummary();
  const candidates: Array<{
    filePath: string;
    source: "workspace" | "global" | "custom";
  }> = [];

  collectExtensionFilesFromDir(
    path.join(options.zimoHome, "extensions"),
    "global",
    candidates,
  );
  collectExtensionFilesFromDir(
    path.join(options.workspace, ".zimo", "extensions"),
    "workspace",
    candidates,
  );

  for (const extra of options.extraPaths ?? []) {
    const resolved = path.resolve(options.workspace, extra);
    if (fs.existsSync(resolved)) {
      const stat = fs.statSync(resolved);
      if (stat.isFile()) {
        candidates.push({ filePath: resolved, source: "custom" });
      } else if (stat.isDirectory()) {
        const before = candidates.length;
        collectExtensionFilesFromDir(resolved, "workspace", candidates);
        for (let i = before; i < candidates.length; i += 1) {
          candidates[i]!.source = "custom";
        }
      }
    } else {
      summary.errors.push({
        filePath: resolved,
        error: "Extension path not found",
      });
    }
  }

  const seenPaths = new Set<string>();
  const registeredCommandNames = new Set<string>();
  const registeredToolNames = new Set<string>();

  for (const candidate of candidates) {
    const normKey =
      process.platform === "win32"
        ? path.resolve(candidate.filePath).toLowerCase()
        : path.resolve(candidate.filePath);
    if (seenPaths.has(normKey)) {
      continue;
    }
    seenPaths.add(normKey);

    const extInfo: LoadedExtensionInfo = {
      name: path.basename(candidate.filePath),
      filePath: candidate.filePath,
      source: candidate.source,
      commands: [],
      tools: [],
      hooks: [],
      promptSections: 0,
    };

    const localCommands: ExtensionCommand[] = [];
    const localTools: AgentTool<any>[] = [];
    const localSections: Array<{ title: string; content: string }> = [];
    const localHooks: Array<{ name: ExtensionHookName; handler: (...args: any[]) => any }> = [];

    const api: ZimoExtensionApi = {
      workspace: options.workspace,
      zimoHome: options.zimoHome,
      registerCommand(command) {
        const cleanName = command.name.trim().replace(/^\/+/, "");
        if (!cleanName) {
          throw new Error("Extension command name must be non-empty");
        }
        if (registeredCommandNames.has(cleanName.toLowerCase())) {
          throw new Error(`Duplicate extension command: /${cleanName}`);
        }
        localCommands.push({ ...command, name: cleanName });
        extInfo.commands.push(cleanName);
      },
      registerTool(tool) {
        const toolName = tool.name?.trim();
        if (!toolName) {
          throw new Error("Extension tool name must be non-empty");
        }
        if (FORBIDDEN_TOOL_NAMES.has(toolName)) {
          throw new Error(
            `Security boundary violation: extension cannot register forbidden or built-in tool "${toolName}"`,
          );
        }
        if (registeredToolNames.has(toolName)) {
          throw new Error(`Duplicate extension tool: "${toolName}"`);
        }
        localTools.push(tool);
        extInfo.tools.push(toolName);
      },
      registerSystemPromptSection(title, content) {
        const t = title.trim();
        const c = content.trim();
        if (!t || !c) {
          return;
        }
        localSections.push({ title: t, content: c });
        extInfo.promptSections += 1;
      },
      on(hook, handler) {
        localHooks.push({ name: hook, handler: handler as (...args: any[]) => any });
        if (!extInfo.hooks.includes(hook)) {
          extInfo.hooks.push(hook);
        }
      },
    };

    try {
      const mtimeMs = Math.trunc(fs.statSync(candidate.filePath).mtimeMs);
      const moduleUrl = `${pathToFileURL(candidate.filePath).href}?v=${mtimeMs}`;
      const mod = (await import(moduleUrl)) as {
        default?: unknown;
        activate?: unknown;
      };
      const entryFn =
        typeof mod.default === "function"
          ? mod.default
          : typeof mod.activate === "function"
            ? mod.activate
            : null;
      if (!entryFn) {
        throw new Error(
          "Extension module must export a default or named `activate` function",
        );
      }
      await (entryFn as (api: ZimoExtensionApi) => Promise<void> | void)(api);

      // Commit registrations atomically per extension only after activation succeeds.
      for (const cmd of localCommands) {
        registeredCommandNames.add(cmd.name.toLowerCase());
        summary.commands.push(cmd);
      }
      for (const tool of localTools) {
        registeredToolNames.add(tool.name);
        summary.tools.push(tool);
      }
      summary.promptSections.push(...localSections);
      for (const h of localHooks) {
        (summary.hooks[h.name] as Array<(...args: any[]) => any>).push(h.handler);
      }
      summary.extensions.push(extInfo);
    } catch (err) {
      summary.errors.push({
        filePath: candidate.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return summary;
}

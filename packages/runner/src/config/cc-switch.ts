import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunnerLlmApi, RunnerLlmConfig } from "@zimo/protocol";
import { DEFAULT_LLM_API_KEY_ENV } from "./config.js";

export type CcSwitchAppType = "pi" | "claude" | "codex";

const SUPPORTED_APP_TYPES = new Set<CcSwitchAppType>(["pi", "claude", "codex"]);

export interface CcSwitchModelEntry {
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

/**
 * Redacted provider summary safe to display in CLI output or logs.
 * NEVER contains plaintext API keys or auth tokens.
 */
export interface CcSwitchProviderSummary {
  id: string;
  appType: CcSwitchAppType;
  name: string;
  api: RunnerLlmApi;
  baseUrl: string | null;
  defaultModel: string | null;
  models: CcSwitchModelEntry[];
  contextWindow: number | null;
  isCurrent: boolean;
  hasApiKey: boolean;
}

interface ParsedCcSwitchProvider extends CcSwitchProviderSummary {
  apiKey: string | null;
}

interface RawProviderRow {
  id: string;
  app_type: string;
  name: string;
  settings_config: string;
  is_current: number;
  sort_index: number | null;
}

export interface ListCcSwitchProvidersOptions {
  dbPath?: string;
  appType?: CcSwitchAppType;
  env?: NodeJS.ProcessEnv;
}

export interface ResolveCcSwitchSelectionOptions {
  dbPath?: string;
  providerId?: string;
  appType?: CcSwitchAppType;
  model?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CcSwitchSelectionResult {
  summary: CcSwitchProviderSummary;
  runner: RunnerLlmConfig;
  /** Returned strictly in memory for writing to `<zimoHome>/.env`; never log or persist in config.json. */
  apiKey: string | null;
}

export function resolveCcSwitchDbPath(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = override?.trim() || env["CC_SWITCH_DB"]?.trim();
  if (candidate) {
    if (candidate === "~") {
      return os.homedir();
    }
    if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
      return path.resolve(path.join(os.homedir(), candidate.slice(2)));
    }
    return path.resolve(candidate);
  }
  return path.join(os.homedir(), ".cc-switch", "cc-switch.db");
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  return undefined;
}

function parsePiApi(raw: string | null): RunnerLlmApi {
  if (raw === "openai-responses" || raw === "responses") {
    return "openai-responses";
  }
  if (raw === "anthropic-messages" || raw === "anthropic") {
    return "anthropic-messages";
  }
  return "openai-completions";
}

function parseTomlStringValue(toml: string, key: string): string | null {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m");
  const match = toml.match(pattern);
  return match?.[1]?.trim() || null;
}

function parseProviderRow(row: RawProviderRow): ParsedCcSwitchProvider | null {
  if (!SUPPORTED_APP_TYPES.has(row.app_type as CcSwitchAppType)) {
    return null;
  }
  const appType = row.app_type as CcSwitchAppType;
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(row.settings_config) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return null;
  }

  if (appType === "pi") {
    const api = parsePiApi(asNonEmptyString(parsed["api"]));
    const baseUrl = asNonEmptyString(parsed["baseUrl"]);
    const apiKey = asNonEmptyString(parsed["apiKey"]);
    const rawModels = Array.isArray(parsed["models"]) ? parsed["models"] : [];
    const models: CcSwitchModelEntry[] = [];
    for (const item of rawModels) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const m = item as Record<string, unknown>;
      const id = asNonEmptyString(m["id"]);
      if (!id) {
        continue;
      }
      const name = asNonEmptyString(m["name"]) ?? undefined;
      const contextWindow = asPositiveInt(m["contextWindow"]);
      const reasoning = typeof m["reasoning"] === "boolean" ? m["reasoning"] : undefined;
      models.push({
        id,
        ...(name ? { name } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
      });
    }
    const defaultModel = models[0]?.id ?? asNonEmptyString(parsed["model"]);
    const contextWindow = models[0]?.contextWindow ?? asPositiveInt(parsed["contextWindow"]) ?? null;
    return {
      id: row.id,
      appType,
      name: row.name,
      api,
      baseUrl,
      defaultModel,
      models,
      contextWindow,
      isCurrent: Boolean(row.is_current),
      hasApiKey: apiKey !== null,
      apiKey,
    };
  }

  if (appType === "claude") {
    const envObj =
      parsed["env"] && typeof parsed["env"] === "object" && !Array.isArray(parsed["env"])
        ? (parsed["env"] as Record<string, unknown>)
        : {};
    const baseUrl = asNonEmptyString(envObj["ANTHROPIC_BASE_URL"]);
    const apiKey =
      asNonEmptyString(envObj["ANTHROPIC_AUTH_TOKEN"]) ??
      asNonEmptyString(envObj["ANTHROPIC_API_KEY"]);
    const modelCandidates = [
      asNonEmptyString(envObj["ANTHROPIC_MODEL"]),
      asNonEmptyString(envObj["ANTHROPIC_DEFAULT_SONNET_MODEL"]),
      asNonEmptyString(envObj["ANTHROPIC_DEFAULT_OPUS_MODEL"]),
      asNonEmptyString(envObj["ANTHROPIC_DEFAULT_FABLE_MODEL"]),
      asNonEmptyString(envObj["ANTHROPIC_DEFAULT_HAIKU_MODEL"]),
    ].filter((m): m is string => m !== null);
    const uniqueModels = Array.from(new Set(modelCandidates)).map((id) => ({ id }));
    return {
      id: row.id,
      appType,
      name: row.name,
      api: "anthropic-messages",
      baseUrl,
      defaultModel: uniqueModels[0]?.id ?? null,
      models: uniqueModels,
      contextWindow: 200_000,
      isCurrent: Boolean(row.is_current),
      hasApiKey: apiKey !== null,
      apiKey,
    };
  }

  // codex
  const authObj =
    parsed["auth"] && typeof parsed["auth"] === "object" && !Array.isArray(parsed["auth"])
      ? (parsed["auth"] as Record<string, unknown>)
      : {};
  const apiKey =
    asNonEmptyString(authObj["OPENAI_API_KEY"]) ??
    asNonEmptyString(parsed["apiKey"]);
  const configToml = asNonEmptyString(parsed["config"]) ?? "";
  const baseUrl = parseTomlStringValue(configToml, "base_url");
  const wireApi = parseTomlStringValue(configToml, "wire_api");
  const api: RunnerLlmApi =
    wireApi === "responses" ? "openai-responses" : "openai-completions";
  const modelId = parseTomlStringValue(configToml, "model");
  const models: CcSwitchModelEntry[] = modelId ? [{ id: modelId }] : [];
  return {
    id: row.id,
    appType: "codex",
    name: row.name,
    api,
    baseUrl,
    defaultModel: modelId,
    models,
    contextWindow: null,
    isCurrent: Boolean(row.is_current),
    hasApiKey: apiKey !== null,
    apiKey,
  };
}

function readParsedProviders(options: {
  dbPath?: string;
  appType?: CcSwitchAppType;
  env?: NodeJS.ProcessEnv;
}): ParsedCcSwitchProvider[] {
  const dbPath = resolveCcSwitchDbPath(options.dbPath, options.env);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`CC Switch database not found: ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT id, app_type, name, settings_config, is_current, sort_index
         FROM providers
         ORDER BY is_current DESC, COALESCE(sort_index, 999999) ASC, name ASC`,
      )
      .all() as unknown as RawProviderRow[];

    const parsed: ParsedCcSwitchProvider[] = [];
    for (const row of rows) {
      const entry = parseProviderRow(row);
      if (!entry) {
        continue;
      }
      if (options.appType && entry.appType !== options.appType) {
        continue;
      }
      parsed.push(entry);
    }
    return parsed;
  } finally {
    db.close();
  }
}

function toSummary(provider: ParsedCcSwitchProvider): CcSwitchProviderSummary {
  const { apiKey: _ignored, ...summary } = provider;
  return summary;
}

export function listCcSwitchProviders(
  options: ListCcSwitchProvidersOptions = {},
): CcSwitchProviderSummary[] {
  return readParsedProviders(options).map(toSummary);
}

export function resolveCcSwitchSelection(
  options: ResolveCcSwitchSelectionOptions = {},
): CcSwitchSelectionResult {
  const providers = readParsedProviders(options);
  if (providers.length === 0) {
    throw new Error(
      options.appType
        ? `No CC Switch providers found for app_type="${options.appType}".`
        : "No supported CC Switch providers (pi/claude/codex) found.",
    );
  }

  let selected: ParsedCcSwitchProvider | undefined;
  const query = options.providerId?.trim().toLowerCase();
  if (query) {
    selected = providers.find(
      (p) => p.id.toLowerCase() === query || p.name.toLowerCase() === query,
    );
    if (!selected) {
      throw new Error(
        `CC Switch provider "${options.providerId}" not found${options.appType ? ` under app_type="${options.appType}"` : ""}.`,
      );
    }
  } else {
    // Default priority: pi -> current claude -> current codex -> first available.
    selected =
      providers.find((p) => p.appType === "pi" && p.defaultModel) ??
      providers.find((p) => p.appType === "claude" && p.isCurrent && p.defaultModel) ??
      providers.find((p) => p.appType === "codex" && p.isCurrent && p.defaultModel) ??
      providers.find((p) => p.defaultModel !== null) ??
      providers[0];
  }

  if (!selected) {
    throw new Error("Unable to select a CC Switch provider.");
  }

  const chosenModel = options.model?.trim() || selected.defaultModel;
  if (!chosenModel) {
    throw new Error(
      `CC Switch provider "${selected.appType}/${selected.id}" has no default model; pass --model <id>.`,
    );
  }

  const matchedModelEntry = selected.models.find((m) => m.id === chosenModel);
  const contextWindow = matchedModelEntry?.contextWindow ?? selected.contextWindow ?? undefined;

  const runner: RunnerLlmConfig = {
    provider: selected.id,
    model: chosenModel,
    api: selected.api,
    ...(selected.baseUrl ? { baseUrl: selected.baseUrl } : {}),
    apiKeyEnv: DEFAULT_LLM_API_KEY_ENV,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };

  return {
    summary: toSummary(selected),
    runner,
    apiKey: selected.apiKey,
  };
}

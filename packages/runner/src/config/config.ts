import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  RouteCategorySchema,
  ModelRoutesSchema,
  RunnerLlmApiSchema,
  SCHEMA_VERSION,
  ZimoConfigSchema,
  type ModelProfileConfig,
  type RunnerLlmApi,
  type RunnerLlmConfig,
  type WorkerProbeResult,
  type ZimoConfig,
} from "@zimo/protocol";

export const DEFAULT_LLM_API_KEY_ENV = "ZIMO_LLM_API_KEY";

export const RUNNER_NON_SECRET_ENV_KEYS = [
  "ZIMO_LLM_PROVIDER",
  "ZIMO_LLM_MODEL",
  "ZIMO_LLM_API",
  "ZIMO_LLM_BASE_URL",
  "ZIMO_LLM_CONTEXT_WINDOW",
] as const;

export interface ResolvedRunnerLlmConfig {
  profileKeyOnly?: boolean;
  effort?: RunnerLlmConfig["effort"];
  provider: string;
  model: string;
  api?: RunnerLlmApi;
  baseUrl?: string;
  apiKeyEnv: string;
  cacheRetention?: "short" | "long" | "none";
  promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  softCompactRatio?: number;
  contextWindow?: number;
  maxTurns?: number;
  apiKeyConfigured: boolean;
  source: "env" | "config";
}

export interface LoadedZimoConfig {
  zimoHome: string;
  configPath: string;
  configFileExists: boolean;
  envFilePath: string;
  envFileExists: boolean;
  config: ZimoConfig;
  allowedWorkspaces: string[];
  runner: ResolvedRunnerLlmConfig | null;
  apiKeyConfigured: boolean;
}

export function updateConfigFile(loaded: LoadedZimoConfig, edit: (config: ZimoConfig) => void) {
  const { configPath, zimoHome } = loaded;
  const raw = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
  const config = ZimoConfigSchema.parse(raw);
  edit(config);
  ZimoConfigSchema.parse(config);
  fs.mkdirSync(zimoHome, { recursive: true });
  const tmp = configPath + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, configPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return config;
}

export function editModelRoute(loaded: LoadedZimoConfig, arg: string) {
  const [name, ...tokens] = arg.trim().split(/\s+/);
  const category = RouteCategorySchema.parse(name);
  if (!tokens.length) throw new Error("Use /routes <category> <worker/model@effort ...> or /routes <category> clear");
  const clear = tokens.length === 1 && tokens[0] === "clear";
  const candidates = clear ? [] : tokens.map(token => {
    const match = /^([^/]+)\/([^@]+)(?:@([^@]+))?$/.exec(token);
    if (!match) throw new Error("Expected worker/model@effort, e.g. agy/agy-neon@high");
    return { worker: match[1], model: match[2], effort: match[3] };
  });
  const saved = updateConfigFile(loaded, config => {
    const routes = config.modelRoutes ?? {};
    if (clear) delete routes[category];
    else Object.assign(routes, ModelRoutesSchema.parse({ [category]: candidates }));
    config.modelRoutes = routes;
  });
  loaded.config.modelRoutes = saved.modelRoutes;
  return formatModelRoutes(saved).join("\n") || "Using default worker routing.";
}

export function formatModelRoutes(config: Pick<ZimoConfig, "modelRoutes">, workers: WorkerProbeResult[] = []): string[] {
  return Object.entries(config.modelRoutes ?? {}).map(([category, candidates]) =>
    `  ${category}: ${candidates.map(({ worker, model, effort }) => {
      const probe = workers.find(w => w.name === worker);
      const cooldown = probe?.modelCooldowns?.find(c => c.model === model);
      const status = cooldown ? ` [until ${cooldown.until}]` :
        probe && (!probe.available || probe.authStatus === "unauthenticated") ? " [unavailable]" : "";
      return `${worker}/${model}${effort ? ` (${effort})` : ""}${status}`;
    }).join(" → ")}`);
}

export interface RedactedConfigSummary {
  modelRoutes?: ZimoConfig["modelRoutes"];
  zimoHome: string;
  configPath: string;
  configFileExists: boolean;
  envFilePath: string;
  envFileExists: boolean;
  allowedWorkspaces: string[];
  runner: {
    effort?: RunnerLlmConfig["effort"];
    configured: boolean;
    provider: string | null;
    model: string | null;
    api: RunnerLlmApi | null;
    baseUrl: string | null;
    apiKeyEnv: string | null;
    contextWindow: number | null;
    apiKeyConfigured: boolean;
    source: "env" | "config" | "none";
  };
}

export interface LoadZimoConfigOptions {
  zimoHome?: string;
  env?: NodeJS.ProcessEnv;
  extraAllowedWorkspaces?: readonly string[];
}

export interface InitZimoConfigOptions {
  zimoHome?: string;
  env?: NodeJS.ProcessEnv;
  allowedWorkspaces?: readonly string[];
  runner?: RunnerLlmConfig;
  modelProfiles?: readonly ModelProfileConfig[];
  skillsDirs?: readonly string[];
  extensions?: readonly string[];
  systemPromptPath?: string;
  mcpConfigPath?: string;
  pluginsConfigPath?: string;
  overwrite?: boolean;
}

export function resolveZimoHome(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = override?.trim() || env["ZIMO_HOME"]?.trim();
  if (candidate) {
    return path.resolve(expandHomePrefix(candidate));
  }
  return path.join(os.homedir(), ".zimo");
}

export function resolveConfigPath(
  zimoHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveZimoHome(zimoHome, env), "config.json");
}

export function createDefaultZimoConfig(
  allowedWorkspaces: readonly string[] = [],
  runner?: RunnerLlmConfig,
  extras?: Pick<
    InitZimoConfigOptions,
    | "modelProfiles"
    | "skillsDirs"
    | "extensions"
    | "systemPromptPath"
    | "mcpConfigPath"
    | "pluginsConfigPath"
  >,
): ZimoConfig {
  return ZimoConfigSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    allowedWorkspaces: dedupeWorkspaces(allowedWorkspaces),
    ...(runner ? { runner } : {}),
    ...(extras?.modelProfiles && extras.modelProfiles.length > 0
      ? { modelProfiles: [...extras.modelProfiles] }
      : {}),
    ...(extras?.skillsDirs && extras.skillsDirs.length > 0
      ? { skillsDirs: [...extras.skillsDirs] }
      : {}),
    ...(extras?.extensions && extras.extensions.length > 0
      ? { extensions: [...extras.extensions] }
      : {}),
    ...(extras?.systemPromptPath
      ? { systemPromptPath: extras.systemPromptPath }
      : {}),
    ...(extras?.mcpConfigPath ? { mcpConfigPath: extras.mcpConfigPath } : {}),
    ...(extras?.pluginsConfigPath
      ? { pluginsConfigPath: extras.pluginsConfigPath }
      : {}),
    defaults: {
      timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
      cancelGracePeriodMs: DEFAULT_CANCEL_GRACE_PERIOD_MS,
    },
  });
}

export function initZimoConfig(options: InitZimoConfigOptions = {}): {
  zimoHome: string;
  configPath: string;
  created: boolean;
  config: ZimoConfig;
} {
  const zimoHome = resolveZimoHome(options.zimoHome, options.env);
  const configPath = path.join(zimoHome, "config.json");
  const exists = fs.existsSync(configPath);

  if (exists && !options.overwrite) {
    const existingRaw = fs.readFileSync(configPath, "utf8");
    const existing = ZimoConfigSchema.parse(JSON.parse(existingRaw) as unknown);
    return { zimoHome, configPath, created: false, config: existing };
  }

  fs.mkdirSync(zimoHome, { recursive: true });
  const config = createDefaultZimoConfig(
    options.allowedWorkspaces ?? [],
    options.runner,
    {
      modelProfiles: options.modelProfiles,
      skillsDirs: options.skillsDirs,
      extensions: options.extensions,
      systemPromptPath: options.systemPromptPath,
      mcpConfigPath: options.mcpConfigPath,
      pluginsConfigPath: options.pluginsConfigPath,
    },
  );
  if (exists) {
    // Preserve hand-edited routes when re-running setup.
    let previous: ZimoConfig | undefined;
    try {
      previous = ZimoConfigSchema.safeParse(JSON.parse(fs.readFileSync(configPath, "utf8"))).data;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (previous?.fallbackProfile) config.fallbackProfile = previous.fallbackProfile;
    if (previous?.modelRoutes) config.modelRoutes = previous.modelRoutes;
    if (!config.modelProfiles && previous?.modelProfiles) config.modelProfiles = previous.modelProfiles;
  }
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return { zimoHome, configPath, created: true, config };
}

export function parseDotEnvContent(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = stripped.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = stripped.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let val = stripped.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

export function loadZimoEnvFile(zimoHome: string): {
  envFilePath: string;
  envFileExists: boolean;
  values: Record<string, string>;
} {
  const envFilePath = path.join(zimoHome, ".env");
  if (!fs.existsSync(envFilePath)) {
    return { envFilePath, envFileExists: false, values: {} };
  }
  const raw = fs.readFileSync(envFilePath, "utf8");
  return {
    envFilePath,
    envFileExists: true,
    values: parseDotEnvContent(raw),
  };
}

/**
 * Safely updates or appends a single key in `<zimoHome>/.env` while preserving
 * existing comments and unrelated entries. Never prints or returns the value.
 */
export function upsertZimoEnvValue(
  zimoHome: string,
  key: string,
  value: string,
): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid .env key: ${key}`);
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`.env value for ${key} must not contain newlines`);
  }
  fs.mkdirSync(zimoHome, { recursive: true });
  const envFilePath = path.join(zimoHome, ".env");
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const assignment = `${key}="${escaped}"`;

  if (!fs.existsSync(envFilePath)) {
    fs.writeFileSync(envFilePath, `${assignment}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return envFilePath;
  }

  const raw = fs.readFileSync(envFilePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const keyPattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  let updated = false;
  const nextLines = lines.map((line) => {
    if (keyPattern.test(line)) {
      updated = true;
      return assignment;
    }
    return line;
  });

  if (!updated) {
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
      nextLines.pop();
    }
    nextLines.push(assignment);
  }

  const content = `${nextLines.join("\n").replace(/\n*$/, "")}\n`;
  fs.writeFileSync(envFilePath, content, { encoding: "utf8", mode: 0o600 });
  return envFilePath;
}

/**
 * Removes specific keys from `<zimoHome>/.env` while preserving comments and
 * all other entries (e.g. `ZIMO_LLM_API_KEY`). No-op if `.env` does not exist.
 */
export function removeZimoEnvKeys(
  zimoHome: string,
  keys: readonly string[],
): boolean {
  if (keys.length === 0) {
    return false;
  }
  const envFilePath = path.join(zimoHome, ".env");
  if (!fs.existsSync(envFilePath)) {
    return false;
  }
  const raw = fs.readFileSync(envFilePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const nextLines = lines.filter((line) => {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    return !key || !keys.includes(key);
  });
  if (nextLines.length === lines.length) return false;
  const trimmed = nextLines.join("\n").replace(/\n*$/, "");
  fs.writeFileSync(envFilePath, trimmed ? `${trimmed}\n` : "", {
    encoding: "utf8",
    mode: 0o600,
  });
  return true;
}

function mergeEnv(dotEnvValues: Record<string, string>, rawEnv: NodeJS.ProcessEnv) {
  const effectiveEnv: NodeJS.ProcessEnv = { ...dotEnvValues };
  for (const [k, v] of Object.entries(rawEnv)) {
    if (v !== undefined) {
      effectiveEnv[k] = v;
    }
  }
  return effectiveEnv;
}

export function resolveEffectiveZimoEnv(
  zimoHome: string,
  rawEnv: NodeJS.ProcessEnv = process.env,
): {
  envFilePath: string;
  envFileExists: boolean;
  effectiveEnv: NodeJS.ProcessEnv;
} {
  const { envFilePath, envFileExists, values: dotEnvValues } =
    loadZimoEnvFile(zimoHome);
  const effectiveEnv = mergeEnv(dotEnvValues, rawEnv);
  return { envFilePath, envFileExists, effectiveEnv };
}

export function loadZimoConfig(
  options: LoadZimoConfigOptions = {},
): LoadedZimoConfig {
  const rawEnv = options.env ?? process.env;
  const zimoHome = resolveZimoHome(options.zimoHome, rawEnv);
  const { envFilePath, envFileExists, values: dotEnvValues } =
    loadZimoEnvFile(zimoHome);
  const effectiveEnv = mergeEnv(dotEnvValues, rawEnv);

  const configPath = path.join(zimoHome, "config.json");
  const configFileExists = fs.existsSync(configPath);

  let fileConfig: ZimoConfig;
  if (configFileExists) {
    const rawText = fs.readFileSync(configPath, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in ${configPath}: ${detail}`);
    }
    fileConfig = ZimoConfigSchema.parse(parsedJson);
  } else {
    fileConfig = createDefaultZimoConfig();
  }

  const envWorkspaces = parseAllowedWorkspacesEnv(
    effectiveEnv["ZIMO_ALLOWED_WORKSPACES"],
  );
  const allowedWorkspaces = dedupeWorkspaces([
    ...fileConfig.allowedWorkspaces,
    ...envWorkspaces,
    ...(options.extraAllowedWorkspaces ?? []),
  ]);

  const runner = resolveRunnerLlmConfig(
    fileConfig.runner,
    rawEnv,
    dotEnvValues,
    effectiveEnv,
  );

  // A named profile must never send another provider's default key to its endpoint.
  const saved = fileConfig.runner;
  if (runner && saved && saved.apiKeyEnv !== DEFAULT_LLM_API_KEY_ENV &&
      fileConfig.modelProfiles?.some(p => p.provider === runner.provider && p.model === runner.model &&
        p.apiKeyEnv === saved.apiKeyEnv && p.baseUrl === runner.baseUrl)) {
    runner.apiKeyEnv = saved.apiKeyEnv;
    runner.apiKeyConfigured = Boolean(effectiveEnv[saved.apiKeyEnv]?.trim());
    runner.profileKeyOnly = true;
  }

  return {
    zimoHome,
    configPath,
    configFileExists,
    envFilePath,
    envFileExists,
    config: {
      ...fileConfig,
      allowedWorkspaces,
    },
    allowedWorkspaces,
    runner,
    apiKeyConfigured: runner?.apiKeyConfigured ?? false,
  };
}

/**
 * Resolves the secret API key strictly in memory at request time.
 * Never persisted, returned by diagnostic summaries, or logged.
 */
export function resolveRunnerApiKey(
  runner: ResolvedRunnerLlmConfig | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!runner) {
    return undefined;
  }
  if (runner.profileKeyOnly) return env[runner.apiKeyEnv]?.trim() || undefined;
  const directOverride = env[DEFAULT_LLM_API_KEY_ENV]?.trim();
  if (directOverride) {
    return directOverride;
  }
  const byConfiguredEnv = env[runner.apiKeyEnv]?.trim();
  if (byConfiguredEnv) {
    return byConfiguredEnv;
  }
  const providerFallbackEnv = defaultProviderApiKeyEnv(runner.provider);
  if (providerFallbackEnv) {
    const fallback = env[providerFallbackEnv]?.trim();
    if (fallback) {
      return fallback;
    }
  }
  return undefined;
}

export function redactConfigForDisplay(
  loaded: LoadedZimoConfig,
): RedactedConfigSummary {
  return {
    zimoHome: loaded.zimoHome,
    configPath: loaded.configPath,
    configFileExists: loaded.configFileExists,
    envFilePath: loaded.envFilePath,
    envFileExists: loaded.envFileExists,
    allowedWorkspaces: [...loaded.allowedWorkspaces],
    modelRoutes: loaded.config.modelRoutes,
    runner: loaded.runner
      ? {
          configured: true,
          effort: loaded.runner.effort,
          provider: loaded.runner.provider,
          model: loaded.runner.model,
          api: loaded.runner.api ?? null,
          baseUrl: loaded.runner.baseUrl ?? null,
          apiKeyEnv: loaded.runner.apiKeyEnv,
          contextWindow: loaded.runner.contextWindow ?? null,
          apiKeyConfigured: loaded.runner.apiKeyConfigured,
          source: loaded.runner.source,
        }
      : {
          configured: false,
          provider: null,
          model: null,
          api: null,
          baseUrl: null,
          apiKeyEnv: null,
          contextWindow: null,
          apiKeyConfigured: false,
          source: "none",
        },
  };
}

function resolveRunnerLlmConfig(
  fileRunner: RunnerLlmConfig | undefined,
  shellEnv: NodeJS.ProcessEnv,
  dotEnvValues: Record<string, string>,
  effectiveEnv: NodeJS.ProcessEnv,
): ResolvedRunnerLlmConfig | null {
  // A runner block disables all stale .env routes, including optional fields.
  const route = (key: string) =>
    shellEnv[key]?.trim() || (!fileRunner ? dotEnvValues[key]?.trim() : undefined);
  const provider = route("ZIMO_LLM_PROVIDER") || fileRunner?.provider;
  const model = route("ZIMO_LLM_MODEL") || fileRunner?.model;
  const baseUrl = route("ZIMO_LLM_BASE_URL") || fileRunner?.baseUrl;
  const envApiRaw = route("ZIMO_LLM_API");
  const envContextWindowRaw = route("ZIMO_LLM_CONTEXT_WINDOW");
  const fromEnv = !fileRunner || RUNNER_NON_SECRET_ENV_KEYS.some(key => shellEnv[key]?.trim())
    || Boolean(shellEnv[DEFAULT_LLM_API_KEY_ENV]?.trim());

  if (!provider || !model) {
    return null;
  }

  let api: RunnerLlmApi | undefined = fileRunner?.api;
  if (envApiRaw) {
    api = RunnerLlmApiSchema.parse(envApiRaw);
  }

  let contextWindow: number | undefined = fileRunner?.contextWindow;
  if (envContextWindowRaw) {
    const parsedWindow = Number(envContextWindowRaw);
    if (!/^\+?\d+$/.test(envContextWindowRaw) || !Number.isSafeInteger(parsedWindow) || parsedWindow <= 0) {
      throw new Error(
        `Invalid ZIMO_LLM_CONTEXT_WINDOW: expected positive integer, got "${envContextWindowRaw}"`,
      );
    }
    contextWindow = parsedWindow;
  }

  const effectiveDirectKey = effectiveEnv[DEFAULT_LLM_API_KEY_ENV]?.trim();
  const apiKeyEnv = effectiveDirectKey
    ? DEFAULT_LLM_API_KEY_ENV
    : fileRunner?.apiKeyEnv ||
      defaultProviderApiKeyEnv(provider) ||
      DEFAULT_LLM_API_KEY_ENV;

  const apiKeyConfigured = Boolean(
    effectiveDirectKey ||
      effectiveEnv[apiKeyEnv]?.trim() ||
      (defaultProviderApiKeyEnv(provider)
        ? effectiveEnv[defaultProviderApiKeyEnv(provider)!]?.trim()
        : undefined),
  );

  return {
    provider,
    model,
    ...(api ? { api } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    apiKeyEnv,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(fileRunner?.effort && { effort: fileRunner.effort }),
    ...(fileRunner?.cacheRetention && { cacheRetention: fileRunner.cacheRetention }),
    ...(fileRunner?.promptCacheKeyMode && { promptCacheKeyMode: fileRunner.promptCacheKeyMode }),
    ...(fileRunner?.softCompactRatio && { softCompactRatio: fileRunner.softCompactRatio }),
    ...(fileRunner?.maxTurns !== undefined
      ? { maxTurns: fileRunner.maxTurns }
      : {}),
    apiKeyConfigured,
    source: fromEnv ? "env" : "config",
  };
}

export function defaultProviderApiKeyEnv(provider: string): string | undefined {
  switch (provider.toLowerCase()) {
    case "openai":
      return "OPENAI_API_KEY";
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "google":
    case "gemini":
      return "GEMINI_API_KEY";
    case "deepseek":
      return "DEEPSEEK_API_KEY";
    case "openrouter":
      return "OPENROUTER_API_KEY";
    case "xai":
      return "XAI_API_KEY";
    case "groq":
      return "GROQ_API_KEY";
    case "mistral":
      return "MISTRAL_API_KEY";
    default:
      return undefined;
  }
}

export function parseAllowedWorkspacesEnv(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
      }
    } catch {
      // Fall through to delimiter splitting.
    }
  }
  const primaryParts = trimmed.split(path.delimiter);
  const results: string[] = [];
  for (const part of primaryParts) {
    for (const subPart of part.split(",")) {
      const cleaned = subPart.trim();
      if (cleaned.length > 0) {
        results.push(cleaned);
      }
    }
  }
  return results;
}

function dedupeWorkspaces(workspaces: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of workspaces) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.resolve(expandHomePrefix(trimmed));
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function expandHomePrefix(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  RunnerLlmApiSchema,
  SCHEMA_VERSION,
  ZimoConfigSchema,
  type ModelProfileConfig,
  type RunnerLlmApi,
  type RunnerLlmConfig,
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

export interface RedactedConfigSummary {
  zimoHome: string;
  configPath: string;
  configFileExists: boolean;
  envFilePath: string;
  envFileExists: boolean;
  allowedWorkspaces: string[];
  runner: {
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
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return { zimoHome, configPath, created: true, config };
}

/** Merge into the latest on-disk config so a picker never resets unrelated settings. */
export function updateZimoConfig(zimoHome: string, edit: (config: ZimoConfig) => void): ZimoConfig {
  const { config, configPath } = loadZimoConfig({ zimoHome, env: {} });
  edit(config);
  const updated = ZimoConfigSchema.parse(config);
  fs.mkdirSync(zimoHome, { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, configPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return updated;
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
  const keyPatterns = keys.map(
    (key) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`),
  );
  let removed = false;
  const nextLines = lines.filter((line) => {
    if (keyPatterns.some((pattern) => pattern.test(line))) {
      removed = true;
      return false;
    }
    return true;
  });
  if (!removed) {
    return false;
  }
  const trimmed = nextLines.join("\n").replace(/\n*$/, "");
  fs.writeFileSync(envFilePath, trimmed ? `${trimmed}\n` : "", {
    encoding: "utf8",
    mode: 0o600,
  });
  return true;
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
  const effectiveEnv: NodeJS.ProcessEnv = { ...dotEnvValues };
  for (const [k, v] of Object.entries(rawEnv)) {
    if (v !== undefined) {
      effectiveEnv[k] = v;
    }
  }
  return { envFilePath, envFileExists, effectiveEnv };
}

export function loadZimoConfig(
  options: LoadZimoConfigOptions = {},
): LoadedZimoConfig {
  const rawEnv = options.env ?? process.env;
  const zimoHome = resolveZimoHome(options.zimoHome, rawEnv);
  const { envFilePath, envFileExists, values: dotEnvValues } =
    loadZimoEnvFile(zimoHome);
  const effectiveEnv: NodeJS.ProcessEnv = { ...dotEnvValues };
  for (const [k, v] of Object.entries(rawEnv)) {
    if (v !== undefined) {
      effectiveEnv[k] = v;
    }
  }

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
    runner: loaded.runner
      ? {
          configured: true,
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
  const shellProvider = shellEnv["ZIMO_LLM_PROVIDER"]?.trim();
  const shellModel = shellEnv["ZIMO_LLM_MODEL"]?.trim();
  const shellApiRaw = shellEnv["ZIMO_LLM_API"]?.trim();
  const shellBaseUrl = shellEnv["ZIMO_LLM_BASE_URL"]?.trim();
  const shellContextWindowRaw = shellEnv["ZIMO_LLM_CONTEXT_WINDOW"]?.trim();
  const shellDirectKey = shellEnv[DEFAULT_LLM_API_KEY_ENV]?.trim();

  // Only fall back to non-secret routing keys in `.env` when `config.json` has no `runner` block,
  // so stale `.env` entries can never silently override `config.json`.
  const dotFallback = fileRunner ? undefined : dotEnvValues;
  const envProvider = shellProvider || dotFallback?.["ZIMO_LLM_PROVIDER"]?.trim();
  const envModel = shellModel || dotFallback?.["ZIMO_LLM_MODEL"]?.trim();
  const envApiRaw = shellApiRaw || dotFallback?.["ZIMO_LLM_API"]?.trim();
  const envBaseUrl = shellBaseUrl || dotFallback?.["ZIMO_LLM_BASE_URL"]?.trim();
  const envContextWindowRaw =
    shellContextWindowRaw || dotFallback?.["ZIMO_LLM_CONTEXT_WINDOW"]?.trim();

  const hasShellRoutingOverride = Boolean(
    shellProvider ||
      shellModel ||
      shellApiRaw ||
      shellBaseUrl ||
      shellContextWindowRaw ||
      shellDirectKey,
  );
  const usedDotEnvRouting = Boolean(
    !fileRunner && (dotFallback?.["ZIMO_LLM_PROVIDER"]?.trim() || dotFallback?.["ZIMO_LLM_MODEL"]?.trim()),
  );

  const provider = shellProvider || fileRunner?.provider || envProvider;
  const model = shellModel || fileRunner?.model || envModel;

  if (!provider || !model) {
    return null;
  }

  let api: RunnerLlmApi | undefined = fileRunner?.api;
  if (envApiRaw) {
    api = RunnerLlmApiSchema.parse(envApiRaw);
  }

  let contextWindow: number | undefined = fileRunner?.contextWindow;
  if (envContextWindowRaw) {
    const parsedWindow = Number.parseInt(envContextWindowRaw, 10);
    if (!Number.isInteger(parsedWindow) || parsedWindow <= 0) {
      throw new Error(
        `Invalid ZIMO_LLM_CONTEXT_WINDOW: expected positive integer, got "${envContextWindowRaw}"`,
      );
    }
    contextWindow = parsedWindow;
  }

  const baseUrl = shellBaseUrl || fileRunner?.baseUrl || envBaseUrl;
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
    ...(fileRunner?.cacheRetention && { cacheRetention: fileRunner.cacheRetention }),
    ...(fileRunner?.promptCacheKeyMode && { promptCacheKeyMode: fileRunner.promptCacheKeyMode }),
    ...(fileRunner?.softCompactRatio && { softCompactRatio: fileRunner.softCompactRatio }),
    ...(fileRunner?.maxTurns !== undefined
      ? { maxTurns: fileRunner.maxTurns }
      : {}),
    apiKeyConfigured,
    source: hasShellRoutingOverride || usedDotEnvRouting ? "env" : "config",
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

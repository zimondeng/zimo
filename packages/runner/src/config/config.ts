import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  SCHEMA_VERSION,
  ZimoConfigSchema,
  type RunnerLlmConfig,
  type ZimoConfig,
} from "@zimo/protocol";

export const DEFAULT_LLM_API_KEY_ENV = "ZIMO_LLM_API_KEY";

export interface ResolvedRunnerLlmConfig {
  provider: string;
  model: string;
  baseUrl?: string;
  apiKeyEnv: string;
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
    baseUrl: string | null;
    apiKeyEnv: string | null;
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
): ZimoConfig {
  return ZimoConfigSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    allowedWorkspaces: dedupeWorkspaces(allowedWorkspaces),
    ...(runner ? { runner } : {}),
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
  );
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
  const { envFilePath, envFileExists, effectiveEnv } = resolveEffectiveZimoEnv(
    zimoHome,
    rawEnv,
  );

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

  const runner = resolveRunnerLlmConfig(fileConfig.runner, effectiveEnv);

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
          baseUrl: loaded.runner.baseUrl ?? null,
          apiKeyEnv: loaded.runner.apiKeyEnv,
          apiKeyConfigured: loaded.runner.apiKeyConfigured,
          source: loaded.runner.source,
        }
      : {
          configured: false,
          provider: null,
          model: null,
          baseUrl: null,
          apiKeyEnv: null,
          apiKeyConfigured: false,
          source: "none",
        },
  };
}

function resolveRunnerLlmConfig(
  fileRunner: RunnerLlmConfig | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedRunnerLlmConfig | null {
  const envProvider = env["ZIMO_LLM_PROVIDER"]?.trim();
  const envModel = env["ZIMO_LLM_MODEL"]?.trim();
  const envBaseUrl = env["ZIMO_LLM_BASE_URL"]?.trim();
  const envDirectKey = env[DEFAULT_LLM_API_KEY_ENV]?.trim();

  const hasAnyEnvOverride = Boolean(
    envProvider || envModel || envBaseUrl || envDirectKey,
  );

  const provider = envProvider || fileRunner?.provider;
  const model = envModel || fileRunner?.model;

  if (!provider || !model) {
    return null;
  }

  const baseUrl = envBaseUrl || fileRunner?.baseUrl;
  const apiKeyEnv = envDirectKey
    ? DEFAULT_LLM_API_KEY_ENV
    : fileRunner?.apiKeyEnv ||
      defaultProviderApiKeyEnv(provider) ||
      DEFAULT_LLM_API_KEY_ENV;

  const apiKeyConfigured = Boolean(
    envDirectKey ||
      env[apiKeyEnv]?.trim() ||
      (defaultProviderApiKeyEnv(provider)
        ? env[defaultProviderApiKeyEnv(provider)!]?.trim()
        : undefined),
  );

  return {
    provider,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    apiKeyEnv,
    ...(fileRunner?.maxTurns !== undefined
      ? { maxTurns: fileRunner.maxTurns }
      : {}),
    apiKeyConfigured,
    source: hasAnyEnvOverride ? "env" : "config",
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

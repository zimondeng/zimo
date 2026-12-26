import type { RunnerLlmApi, RunnerLlmConfig } from "@zimo/protocol";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  listCcSwitchProviders,
  resolveCcSwitchSelection,
  type CcSwitchAppType,
} from "../config/cc-switch.js";
import {
  DEFAULT_LLM_API_KEY_ENV,
  defaultProviderApiKeyEnv,
  resolveRunnerApiKey,
  type LoadedZimoConfig,
  type ResolvedRunnerLlmConfig,
} from "../config/config.js";

export type ModelSource = "current" | "profile" | "ccswitch" | "builtin";

/**
 * Redacted model descriptor safe to show in TUI pickers, logs, or JSON output.
 * NEVER contains plaintext API keys.
 */
export interface ModelCatalogEntry {
  effort?: RunnerLlmConfig["effort"];
  id: string;
  label: string;
  provider: string;
  model: string;
  api?: RunnerLlmApi;
  baseUrl?: string;
  apiKeyEnv: string;
  contextWindow?: number;
  source: ModelSource;
  ccSwitchApp?: CcSwitchAppType;
  ccSwitchProviderId?: string;
  apiKeyConfigured: boolean;
}

export interface ModelRegistryOptions {
  loadedConfig?: LoadedZimoConfig;
  env?: NodeJS.ProcessEnv;
  ccSwitchDbPath?: string;
}

export interface ResolvedModelSwitch {
  label: string;
  runnerConfig: ResolvedRunnerLlmConfig;
  rawRunner: RunnerLlmConfig;
  /** Returned strictly in memory for runtime session auth or writing to `<zimoHome>/.env`. */
  apiKey: string | null;
  source: ModelSource;
}

const BUILTIN_PREFERRED_PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "xai",
  "groq",
  "mistral",
] as const;

function modelKey(provider: string, model: string, baseUrl?: string): string {
  return `${provider.toLowerCase()}::${model.toLowerCase()}::${(baseUrl ?? "").toLowerCase()}`;
}

function isKeyConfigured(
  provider: string,
  apiKeyEnv: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (env[DEFAULT_LLM_API_KEY_ENV]?.trim()) {
    return true;
  }
  if (env[apiKeyEnv]?.trim()) {
    return true;
  }
  const fallback = defaultProviderApiKeyEnv(provider);
  return Boolean(fallback && env[fallback]?.trim());
}

/**
 * Collects redacted selectable models from:
 *   1. Active session runner config
 *   2. Explicit `config.modelProfiles`
 *   3. Local CC Switch database (read-only; silently ignored if missing)
 *   4. Built-in `@earendil-works/pi-ai` catalog models for configured providers
 */
export function listAvailableModels(
  options: ModelRegistryOptions = {},
): ModelCatalogEntry[] {
  const env = options.env ?? process.env;
  const loaded = options.loadedConfig;
  const seen = new Set<string>();
  const entries: ModelCatalogEntry[] = [];

  const pushUnique = (entry: ModelCatalogEntry): void => {
    const key = modelKey(entry.provider, entry.model, entry.baseUrl) + ":" + (entry.effort ?? "");
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    entries.push(entry);
  };

  if (loaded?.runner) {
    const r = loaded.runner;
    pushUnique({
      id: `${r.provider}/${r.model}`,
      label: `${r.provider}/${r.model}${r.effort ? ` (${r.effort})` : ""} (current)`,
      provider: r.provider,
      model: r.model,
      ...(r.effort && { effort: r.effort }),
      ...(r.api ? { api: r.api } : {}),
      ...(r.baseUrl ? { baseUrl: r.baseUrl } : {}),
      apiKeyEnv: r.apiKeyEnv,
      ...(r.contextWindow !== undefined ? { contextWindow: r.contextWindow } : {}),
      source: "current",
      apiKeyConfigured: r.apiKeyConfigured,
    });
  }

  for (const profile of loaded?.config.modelProfiles ?? []) {
    pushUnique({
      id: profile.id,
      label: profile.label ?? `${profile.provider}/${profile.model}${profile.effort ? ` (${profile.effort})` : ""}`,
      provider: profile.provider,
      model: profile.model,
      ...(profile.effort && { effort: profile.effort }),
      ...(profile.api ? { api: profile.api } : {}),
      ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
      apiKeyEnv: profile.apiKeyEnv,
      ...(profile.contextWindow !== undefined
        ? { contextWindow: profile.contextWindow }
        : {}),
      source: "profile",
      apiKeyConfigured: Boolean(env[profile.apiKeyEnv]?.trim()),
    });
  }

  try {
    const ccProviders = listCcSwitchProviders({
      ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
      env,
    });
    for (const p of ccProviders) {
      const modelList =
        p.models.length > 0
          ? p.models
          : p.defaultModel
            ? [{ id: p.defaultModel, contextWindow: p.contextWindow ?? undefined }]
            : [];
      for (const m of modelList) {
        const ctx = m.contextWindow ?? p.contextWindow ?? undefined;
        pushUnique({
          id: `ccswitch:${p.appType}/${p.id}/${m.id}`,
          label: `${p.id}/${m.id} [ccswitch:${p.appType}]`,
          provider: p.id,
          model: m.id,
          api: p.api,
          ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
          apiKeyEnv: DEFAULT_LLM_API_KEY_ENV,
          ...(ctx !== undefined ? { contextWindow: ctx } : {}),
          source: "ccswitch",
          ccSwitchApp: p.appType,
          ccSwitchProviderId: p.id,
          apiKeyConfigured: p.hasApiKey,
        });
      }
    }
  } catch {
    // CC Switch DB is optional; skip silently when absent or unreadable.
  }

  try {
    const builtin = builtinModels();
    for (const providerId of BUILTIN_PREFERRED_PROVIDERS) {
      const apiKeyEnv =
        defaultProviderApiKeyEnv(providerId) ?? DEFAULT_LLM_API_KEY_ENV;
      const configured = Boolean(env[apiKeyEnv]?.trim());
      if (!configured) {
        continue;
      }
      const models = builtin.getModels(providerId);
      for (const m of models.slice(0, 4)) {
        const api: RunnerLlmApi | undefined =
          m.api === "openai-completions" ||
          m.api === "openai-responses" ||
          m.api === "anthropic-messages"
            ? (m.api as RunnerLlmApi)
            : undefined;
        pushUnique({
          id: `${providerId}/${m.id}`,
          label: `${providerId}/${m.id} [builtin]`,
          provider: providerId,
          model: m.id,
          ...(api ? { api } : {}),
          apiKeyEnv,
          contextWindow: m.contextWindow,
          source: "builtin",
          apiKeyConfigured: configured,
        });
      }
    }
  } catch {
    // Non-fatal if builtin catalog cannot be inspected.
  }

  return entries;
}

export function resolveModelChoice(
  target: ModelCatalogEntry | string,
  options: ModelRegistryOptions = {},
): ResolvedModelSwitch {
  const env = options.env ?? process.env;
  const catalog = listAvailableModels(options);

  let matched: ModelCatalogEntry | undefined;
  if (typeof target === "string") {
    const q = target.trim();
    const ql = q.toLowerCase();
    const named = options.loadedConfig?.config.modelProfiles?.find(p => p.id.toLowerCase() === ql);
    matched = named
      ? { ...named, source: "profile", label: named.label ?? named.id,
          apiKeyConfigured: Boolean(env[named.apiKeyEnv]?.trim()) }
      : catalog.find((e) => e.id.toLowerCase() === ql) ??
      catalog.find((e) => `${e.provider}/${e.model}`.toLowerCase() === ql) ??
      catalog.find((e) => e.label.toLowerCase() === ql) ??
      catalog.find((e) => e.model.toLowerCase() === ql);

    if (!matched) {
      // Allow ad-hoc `provider/model` or bare/nested gateway model ID (e.g. `auto/gpt-5.6-luna` on `magpie`).
      const slashIdx = q.indexOf("/");
      const currentProvider = options.loadedConfig?.runner?.provider;
      const knownProviders = new Set<string>([
        ...BUILTIN_PREFERRED_PROVIDERS,
        "ollama",
        ...catalog.map((e) => e.provider.toLowerCase()),
      ]);
      const prefix = slashIdx > 0 ? q.slice(0, slashIdx).trim() : "";
      const matchesCurrentPrefix =
        Boolean(currentProvider) &&
        prefix.toLowerCase() === currentProvider!.toLowerCase();
      const shouldSplitProvider =
        slashIdx > 0 &&
        slashIdx < q.length - 1 &&
        (matchesCurrentPrefix || knownProviders.has(prefix.toLowerCase()));

      if (shouldSplitProvider) {
        const provider = prefix;
        const model = q.slice(slashIdx + 1).trim();
        const base =
          options.loadedConfig?.runner?.provider.toLowerCase() ===
          provider.toLowerCase()
            ? options.loadedConfig.runner
            : undefined;
        const apiKeyEnv =
          base?.apiKeyEnv ??
          defaultProviderApiKeyEnv(provider) ??
          DEFAULT_LLM_API_KEY_ENV;
        const rawRunner: RunnerLlmConfig = {
          provider,
          model,
          ...(base?.api ? { api: base.api } : {}),
          ...(base?.baseUrl ? { baseUrl: base.baseUrl } : {}),
          apiKeyEnv,
          ...(base?.contextWindow !== undefined
            ? { contextWindow: base.contextWindow }
            : {}),
        };
        const apiKey = resolveRunnerApiKey(
          {
            ...rawRunner,
            apiKeyConfigured: isKeyConfigured(provider, apiKeyEnv, env),
            source: "config",
          },
          env,
        );
        return {
          label: `${provider}/${model}`,
          rawRunner,
          runnerConfig: {
            ...rawRunner,
            apiKeyConfigured: Boolean(apiKey),
            source: "config",
          },
          apiKey: apiKey ?? null,
          source: "profile",
        };
      }

      if (options.loadedConfig?.runner && q.length > 0) {
        const cur = options.loadedConfig.runner;
        const rawRunner: RunnerLlmConfig = {
          provider: cur.provider,
          model: q,
          ...(cur.api ? { api: cur.api } : {}),
          ...(cur.baseUrl ? { baseUrl: cur.baseUrl } : {}),
          apiKeyEnv: cur.apiKeyEnv,
          ...(cur.contextWindow !== undefined
            ? { contextWindow: cur.contextWindow }
            : {}),
        };
        const apiKey = resolveRunnerApiKey(cur, env);
        return {
          label: `${cur.provider}/${q}`,
          rawRunner,
          runnerConfig: {
            ...rawRunner,
            apiKeyConfigured: Boolean(apiKey),
            source: cur.source,
          },
          apiKey: apiKey ?? null,
          source: "current",
        };
      }

      throw new Error(`Model not found: "${target}"`);
    }
  } else {
    matched = target;
  }

  if (matched.source === "ccswitch" && matched.ccSwitchProviderId) {
    const selection = resolveCcSwitchSelection({
      ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
      ...(matched.ccSwitchApp ? { appType: matched.ccSwitchApp } : {}),
      providerId: matched.ccSwitchProviderId,
      model: matched.model,
      env,
    });
    return {
      label: matched.label,
      rawRunner: selection.runner,
      runnerConfig: {
        ...selection.runner,
        apiKeyConfigured: Boolean(
          selection.apiKey ||
            isKeyConfigured(
              selection.runner.provider,
              selection.runner.apiKeyEnv,
              env,
            ),
        ),
        source: "config",
      },
      apiKey: selection.apiKey,
      source: "ccswitch",
    };
  }

  const rawRunner: RunnerLlmConfig = {
    provider: matched.provider,
    model: matched.model,
    ...(matched.effort && { effort: matched.effort }),
    ...(matched.api ? { api: matched.api } : {}),
    ...(matched.baseUrl ? { baseUrl: matched.baseUrl } : {}),
    apiKeyEnv: matched.apiKeyEnv,
    ...(matched.contextWindow !== undefined
      ? { contextWindow: matched.contextWindow }
      : {}),
  };

  const profileKeyOnly = matched.source === "profile" ||
    (matched.source === "current" && options.loadedConfig?.runner?.profileKeyOnly === true);
  const resolvedApiKey = profileKeyOnly ? env[matched.apiKeyEnv]?.trim() : resolveRunnerApiKey(
    {
      ...rawRunner,
      apiKeyConfigured: matched.apiKeyConfigured,
      source: "config",
    },
    env,
  );

  return {
    label: matched.label,
    rawRunner,
    runnerConfig: {
      ...rawRunner,
      profileKeyOnly,
      apiKeyConfigured: Boolean(resolvedApiKey),
      source: "config",
    },
    apiKey: resolvedApiKey ?? null,
    source: matched.source,
  };
}

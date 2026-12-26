import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type Model,
  type Models,
  type ProviderAuth,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { RunnerLlmApi } from "@zimo/protocol";
import { builtinModels } from "./builtin-models.js";
import {
  DEFAULT_LLM_API_KEY_ENV,
  resolveRunnerApiKey,
  type ResolvedRunnerLlmConfig,
} from "../config/config.js";

export interface ResolvedPiRuntime {
  model: Model<Api>;
  streamFn: StreamFn;
  getApiKey: (provider: string) => string | undefined;
  models: Models;
  isCustomGateway: boolean;
}

export interface ProxyEnvironmentCheck {
  proxyConfigured: boolean;
  nodeUseEnvProxyEnabled: boolean;
  warning: string | null;
}

export function checkProxyEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ProxyEnvironmentCheck {
  const hasProxy = Boolean(
    env["HTTP_PROXY"]?.trim() ||
      env["HTTPS_PROXY"]?.trim() ||
      env["http_proxy"]?.trim() ||
      env["https_proxy"]?.trim(),
  );
  const nodeUseEnvProxyEnabled = env["NODE_USE_ENV_PROXY"]?.trim() === "1";

  if (hasProxy && !nodeUseEnvProxyEnabled) {
    return {
      proxyConfigured: true,
      nodeUseEnvProxyEnabled: false,
      warning:
        "HTTP_PROXY/HTTPS_PROXY is set without NODE_USE_ENV_PROXY=1; Node fetch requests may bypass your proxy unless NODE_USE_ENV_PROXY=1 is set.",
    };
  }
  return {
    proxyConfigured: hasProxy,
    nodeUseEnvProxyEnabled,
    warning: null,
  };
}

/**
 * Creates a lightweight synthetic Model descriptor for offline/scripted Pi Runner
 * sessions where a deterministic `streamFn` is injected (tests & evals).
 */
export function createSyntheticOfflineModel(
  modelId = "zimo-scripted-runner",
  provider = "zimo-offline",
): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider,
    baseUrl: "http://127.0.0.1:0/v1",
    reasoning: false,
    input: ["text"],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
}

export function isLocalBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function buildGatewayAuth(
  providerId: string,
  envVars: readonly string[],
  baseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): ProviderAuth {
  if (!isLocalBaseUrl(baseUrl)) {
    return {
      apiKey: envApiKeyAuth(`${providerId} API key`, envVars),
    };
  }

  // Allow keyless local OpenAI-compatible servers (e.g. Ollama / llama.cpp / vLLM)
  // while preferring an explicit env key when present.
  return {
    apiKey: {
      name: `${providerId} API key (optional for localhost)`,
      async resolve({ credential }) {
        if (credential?.key) {
          return { auth: { apiKey: credential.key }, source: "credential" };
        }
        for (const name of envVars) {
          const val = env[name]?.trim();
          if (val) {
            return { auth: { apiKey: val }, source: name };
          }
        }
        return { auth: { apiKey: "local-no-key" }, source: "localhost" };
      },
    },
  };
}

/**
 * Resolves a `@earendil-works/pi-ai` Model + StreamFn from Zimo runner config.
 * Supports built-in providers (OpenAI, Anthropic, Google, DeepSeek, OpenRouter, etc.)
 * as well as custom OpenAI-compatible, OpenAI Responses, or Anthropic-compatible gateways via
 * `createProvider` + `openAICompletionsApi()` / `openAIResponsesApi()` / `anthropicMessagesApi()`.
 */
export function resolvePiProvider(
  runnerConfig: ResolvedRunnerLlmConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedPiRuntime {
  const { cacheRetention, promptCacheKeyMode } = runnerConfig;
  const getApiKey = (_provider: string): string | undefined =>
    resolveRunnerApiKey(runnerConfig, env);

  const builtin = runnerConfig.baseUrl ? undefined : builtinModels();

  // 1. Built-in provider & catalog model without custom baseUrl or explicit api override.
  if (builtin && !runnerConfig.api) {
    const builtinModel = builtin.getModel(
      runnerConfig.provider,
      runnerConfig.model,
    );
    if (builtinModel) {
      const model: Model<Api> =
        runnerConfig.contextWindow !== undefined
          ? { ...builtinModel, contextWindow: runnerConfig.contextWindow }
          : builtinModel;
      const streamFn: StreamFn = (m, context, options) =>
        builtin.streamSimple(m, context, cacheRetention ? { ...options, cacheRetention } : options);
      return {
        model,
        streamFn,
        getApiKey,
        models: builtin,
        isCustomGateway: false,
      };
    }
  }

  // 2. Custom gateway / explicit wire API / custom model ID.
  const inferredAnthropic =
    runnerConfig.provider.toLowerCase() === "anthropic" ||
    runnerConfig.provider.toLowerCase().includes("anthropic-compat");
  const resolvedApi: RunnerLlmApi =
    runnerConfig.api ??
    (inferredAnthropic ? "anthropic-messages" : "openai-completions");

  const resolvedBaseUrl =
    runnerConfig.baseUrl ||
    builtin?.getProvider(runnerConfig.provider)?.baseUrl ||
    (resolvedApi === "anthropic-messages"
      ? "https://api.anthropic.com"
      : "https://api.openai.com/v1");

  const envVarCandidates = Array.from(
    new Set(runnerConfig.profileKeyOnly ? [runnerConfig.apiKeyEnv] : [runnerConfig.apiKeyEnv, DEFAULT_LLM_API_KEY_ENV]),
  );

  const contextWindow =
    runnerConfig.contextWindow ??
    (resolvedApi === "anthropic-messages" ? 200_000 : 128_000);

  const customModel: Model<Api> = {
    id: runnerConfig.model,
    name: runnerConfig.model,
    api: resolvedApi,
    ...(promptCacheKeyMode && resolvedApi !== "anthropic-messages"
      ? { compat: { promptCacheKeyMode } } : {}),
    provider: runnerConfig.provider,
    baseUrl: resolvedBaseUrl,
    reasoning: Boolean(runnerConfig.effort),
    ...(runnerConfig.effort === "xhigh" && { thinkingLevelMap: { xhigh: "xhigh" } }),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 16_384,
  };

  const apiStreams =
    resolvedApi === "anthropic-messages"
      ? anthropicMessagesApi()
      : resolvedApi === "openai-responses"
        ? openAIResponsesApi()
        : openAICompletionsApi();

  const provider = createProvider({
    id: runnerConfig.provider,
    name: runnerConfig.provider,
    baseUrl: resolvedBaseUrl,
    auth: buildGatewayAuth(
      runnerConfig.provider,
      envVarCandidates,
      resolvedBaseUrl,
      env,
    ),
    models: [customModel],
    api: apiStreams,
  });

  const models = createModels();
  models.setProvider(provider);

  const streamFn: StreamFn = (model, context, options) =>
    models.streamSimple(model, context, cacheRetention ? { ...options, cacheRetention } : options);

  return {
    model: customModel,
    streamFn,
    getApiKey,
    models,
    isCustomGateway: true,
  };
}

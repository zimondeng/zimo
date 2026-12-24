import type {
  WorkerAdapter,
  WorkerConfigOverride,
  WorkerName,
  ZimoConfig,
} from "@zimo/protocol";
import { AgyWorkerAdapter } from "./agy-adapter.js";
import { ClaudeWorkerAdapter } from "./claude-adapter.js";
import { CodexWorkerAdapter } from "./codex-adapter.js";
import { GrokWorkerAdapter } from "./grok-adapter.js";

export interface DefaultWorkerAdaptersOptions {
  zimoHome?: string;
  config?: ZimoConfig | null;
  preferAcp?: boolean;
  env?: NodeJS.ProcessEnv;
  workers?: Partial<Record<WorkerName, Partial<WorkerConfigOverride>>>;
}

export function createDefaultWorkerAdapters(
  options: DefaultWorkerAdaptersOptions = {},
): Record<WorkerName, WorkerAdapter> {
  const basePreferAcp = options.preferAcp ?? true;
  const configWorkers = options.config?.workers;
  const agyCfg = options.workers?.agy ?? configWorkers?.agy;
  const codexCfg = options.workers?.codex ?? configWorkers?.codex;
  const claudeCfg = options.workers?.claude ?? configWorkers?.claude;
  const grokCfg = options.workers?.grok ?? configWorkers?.grok;

  return {
    agy: new AgyWorkerAdapter({
      preferAcp: agyCfg?.preferAcp ?? basePreferAcp,
      binaryPath: agyCfg?.binaryPath,
      defaultModel: agyCfg?.defaultModel,
      env: options.env,
    }),
    codex: new CodexWorkerAdapter({
      preferAcp: codexCfg?.preferAcp ?? basePreferAcp,
      binaryPath: codexCfg?.binaryPath,
      defaultModel: codexCfg?.defaultModel,
      env: options.env,
    }),
    claude: new ClaudeWorkerAdapter({
      preferAcp: claudeCfg?.preferAcp ?? basePreferAcp,
      binaryPath: claudeCfg?.binaryPath,
      defaultModel: claudeCfg?.defaultModel,
      env: options.env,
    }),
    grok: new GrokWorkerAdapter({
      preferAcp: grokCfg?.preferAcp ?? basePreferAcp,
      binaryPath: grokCfg?.binaryPath,
      defaultModel: grokCfg?.defaultModel,
      env: options.env,
    }),
  };
}

export function createDefaultWorkerAdapterList(
  options: DefaultWorkerAdaptersOptions = {},
): WorkerAdapter[] {
  const map = createDefaultWorkerAdapters(options);
  return [map.agy, map.codex, map.claude, map.grok];
}

export {
  AgyWorkerAdapter,
  ClaudeWorkerAdapter,
  CodexWorkerAdapter,
  GrokWorkerAdapter,
};

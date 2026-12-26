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
  function settings(name: WorkerName) {
    const config = options.workers?.[name] ?? options.config?.workers?.[name];
    return {
      preferAcp: config?.preferAcp ?? options.preferAcp ?? true,
      binaryPath: config?.binaryPath,
      defaultModel: config?.defaultModel,
      env: options.env,
    };
  }
  return {
    agy: new AgyWorkerAdapter(settings("agy")),
    codex: new CodexWorkerAdapter(settings("codex")),
    claude: new ClaudeWorkerAdapter(settings("claude")),
    grok: new GrokWorkerAdapter(settings("grok")),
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

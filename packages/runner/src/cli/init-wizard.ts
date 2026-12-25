import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import type { RunnerLlmApi, RunnerLlmConfig } from "@zimo/protocol";
import {
  listCcSwitchProviders,
  resolveCcSwitchSelection,
  type CcSwitchProviderSummary,
} from "../config/cc-switch.js";
import {
  inspectCcSwitchEcosystem,
  syncCcSwitchEcosystem,
  type CcSwitchSyncReport,
} from "../config/cc-switch-sync.js";
import {
  DEFAULT_LLM_API_KEY_ENV,
  RUNNER_NON_SECRET_ENV_KEYS,
  defaultProviderApiKeyEnv,
  initZimoConfig,
  loadZimoConfig,
  redactConfigForDisplay,
  removeZimoEnvKeys,
  upsertZimoEnvValue,
  type RedactedConfigSummary,
} from "../config/config.js";

export interface InitWizardOptions {
  zimoHome: string;
  defaultWorkspace: string;
  ccSwitchDbPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
}

export interface InitWizardResult {
  completed: boolean;
  source: "ccswitch" | "manual";
  importedFromCcSwitch?: string;
  envUpdated: boolean;
  syncReport?: CcSwitchSyncReport;
  config: RedactedConfigSummary;
}

function inferApiForProvider(provider: string): RunnerLlmApi {
  const lower = provider.toLowerCase();
  if (lower === "anthropic" || lower.includes("claude")) {
    return "anthropic-messages";
  }
  return "openai-completions";
}

function defaultContextWindowForApi(api: RunnerLlmApi): number {
  return api === "anthropic-messages" ? 200_000 : 128_000;
}

function readHiddenLine(
  stdin: NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
  },
  stdout: Pick<NodeJS.WriteStream, "write">,
  promptText: string,
): Promise<string> {
  return new Promise((resolve) => {
    stdout.write(promptText);
    const wasRaw = Boolean((stdin as { isRaw?: boolean }).isRaw);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume?.();

    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode?.(wasRaw);
    };

    const onData = (chunk: Buffer | string) => {
      const str = chunk.toString("utf8");
      for (const ch of str) {
        if (ch === "\r" || ch === "\n") {
          stdout.write("\n");
          cleanup();
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") {
          stdout.write("\n");
          cleanup();
          resolve("");
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        if (ch >= " ") {
          value += ch;
        }
      }
    };

    stdin.on("data", onData);
  });
}

function createLinePrompter(
  stdin: NodeJS.ReadableStream,
  stdout: Pick<NodeJS.WriteStream, "write">,
): {
  ask(promptText: string): Promise<string>;
  askSecret(promptText: string): Promise<string>;
  close(): void;
} {
  const isTty = Boolean(
    (stdin as { isTTY?: boolean; setRawMode?: unknown }).isTTY &&
      typeof (stdin as { setRawMode?: unknown }).setRawMode === "function",
  );
  const rl = readline.createInterface({
    input: stdin,
    output: isTty ? (stdout as NodeJS.WritableStream) : undefined,
    terminal: isTty,
  });
  const iter = isTty ? null : rl[Symbol.asyncIterator]();

  return {
    async ask(promptText: string): Promise<string> {
      if (isTty) {
        return (await rl.question(promptText)).trim();
      }
      stdout.write(promptText);
      const next = await iter!.next();
      return next.done ? "" : next.value.trim();
    },
    async askSecret(promptText: string): Promise<string> {
      if (isTty) {
        return await readHiddenLine(
          stdin as NodeJS.ReadableStream & {
            isTTY?: boolean;
            setRawMode?: (mode: boolean) => void;
            resume?: () => void;
            pause?: () => void;
          },
          stdout,
          promptText,
        );
      }
      stdout.write(promptText);
      const next = await iter!.next();
      return next.done ? "" : next.value.trim();
    },
    close(): void {
      rl.close();
    },
  };
}

function sortProvidersForDisplay(
  providers: readonly CcSwitchProviderSummary[],
): CcSwitchProviderSummary[] {
  const rank = (p: CcSwitchProviderSummary): number => {
    if (p.appType === "pi" && p.defaultModel) return 0;
    if (p.appType === "claude" && p.isCurrent && p.defaultModel) return 1;
    if (p.appType === "codex" && p.isCurrent && p.defaultModel) return 2;
    if (p.defaultModel) return 3;
    return 4;
  };
  return [...providers].sort((a, b) => rank(a) - rank(b));
}

function parseWireApiChoice(raw: string, fallback: RunnerLlmApi): RunnerLlmApi {
  const t = raw.trim().toLowerCase();
  if (!t) return fallback;
  if (t === "1" || t === "openai-completions" || t === "completions") {
    return "openai-completions";
  }
  if (t === "2" || t === "openai-responses" || t === "responses") {
    return "openai-responses";
  }
  if (t === "3" || t === "anthropic-messages" || t === "anthropic") {
    return "anthropic-messages";
  }
  return fallback;
}

export async function runInitWizard(
  options: InitWizardOptions,
): Promise<InitWizardResult> {
  const env = options.env ?? process.env;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const writeOut = (s: string) => {
    stdout.write(s);
  };

  let existingWorkspaces: string[] = [];
  const configPath = path.join(options.zimoHome, "config.json");
  if (fs.existsSync(configPath)) {
    try {
      existingWorkspaces = loadZimoConfig({
        zimoHome: options.zimoHome,
        env,
      }).config.allowedWorkspaces;
    } catch {
      // Allow wizard to repair malformed config.
    }
  }

  let ccProviders: CcSwitchProviderSummary[] = [];
  try {
    ccProviders = sortProvidersForDisplay(
      listCcSwitchProviders({
        ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
        env,
      }),
    );
  } catch {
    ccProviders = [];
  }

  const prompter = createLinePrompter(stdin, stdout);

  try {
    writeOut("\n=== Zimo 初始化向导 ===\n");
    writeOut(`配置目录: ${options.zimoHome}\n\n`);

    let source: "ccswitch" | "manual" = "manual";
    let runner: RunnerLlmConfig | undefined;
    let apiKeyToSave: string | null = null;
    let importedFromCcSwitch: string | undefined;

    if (ccProviders.length > 0) {
      writeOut("检测到本机 CC Switch 已配置的模型供应商（API Key 已脱敏）:\n");
      ccProviders.forEach((p, idx) => {
        const modelsLabel =
          p.models.map((m) => m.id).join(", ") || p.defaultModel || "(无默认模型)";
        writeOut(
          `  [${idx + 1}] [${p.appType}] ${p.id} (${p.name})${p.isCurrent ? " *current*" : ""} api=${p.api} hasKey=${String(p.hasApiKey)} models=[${modelsLabel}]\n`,
        );
      });
      writeOut("\n请选择配置方式:\n");
      writeOut("  [1] 复用本机 CC Switch 模型配置 (推荐)\n");
      writeOut("  [2] 手动输入自定义 Provider\n");
      const modeAnswer = await prompter.ask("请输入选项 [1]: ");
      if (modeAnswer === "" || modeAnswer === "1") {
        source = "ccswitch";
      }
    } else {
      writeOut("未检测到本机 CC Switch 数据库，进入手动配置模式。\n");
    }

    if (source === "ccswitch") {
      const idxAnswer = await prompter.ask(
        `选择要复用的供应商编号 (1-${ccProviders.length}) [1]: `,
      );
      const parsedIdx = idxAnswer ? Number.parseInt(idxAnswer, 10) : 1;
      const safeIdx =
        Number.isInteger(parsedIdx) &&
        parsedIdx >= 1 &&
        parsedIdx <= ccProviders.length
          ? parsedIdx - 1
          : 0;
      const chosenProvider = ccProviders[safeIdx]!;

      let chosenModel = chosenProvider.defaultModel ?? "";
      if (chosenProvider.models.length > 1) {
        writeOut(`\n供应商 ${chosenProvider.id} 可用模型:\n`);
        chosenProvider.models.forEach((m, idx) => {
          writeOut(
            `  [${idx + 1}] ${m.id}${m.contextWindow ? ` (ctx=${m.contextWindow})` : ""}\n`,
          );
        });
        const modelAnswer = await prompter.ask(
          `选择模型编号或直接输入模型 ID [1]: `,
        );
        if (!modelAnswer) {
          chosenModel = chosenProvider.models[0]!.id;
        } else {
          const mIdx = Number.parseInt(modelAnswer, 10);
          if (
            String(mIdx) === modelAnswer &&
            mIdx >= 1 &&
            mIdx <= chosenProvider.models.length
          ) {
            chosenModel = chosenProvider.models[mIdx - 1]!.id;
          } else {
            chosenModel = modelAnswer;
          }
        }
      } else if (!chosenModel) {
        while (!chosenModel) {
          chosenModel = await prompter.ask("请输入模型 ID: ");
        }
      }

      const selection = resolveCcSwitchSelection({
        ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
        appType: chosenProvider.appType,
        providerId: chosenProvider.id,
        model: chosenModel,
        env,
      });
      runner = selection.runner;
      apiKeyToSave = selection.apiKey;
      importedFromCcSwitch = `${selection.summary.appType}/${selection.summary.id}`;

      if (!apiKeyToSave) {
        const keyInput = await prompter.askSecret(
          "该供应商未包含 API Key，请输入 API Key（写入 ~/.zimo/.env，留空跳过）: ",
        );
        if (keyInput) {
          apiKeyToSave = keyInput;
        }
      }
    } else {
      writeOut("\n常见 Provider: openai, anthropic, google, deepseek, openrouter, xai, ollama\n");
      let provider = "";
      while (!provider) {
        provider = await prompter.ask("Provider 名称 [openai]: ");
        if (!provider) provider = "openai";
      }

      const inferredApi = inferApiForProvider(provider);
      const defaultApiNum =
        inferredApi === "anthropic-messages" ? "3" : "1";
      writeOut(
        "Wire API: [1] openai-completions  [2] openai-responses  [3] anthropic-messages\n",
      );
      const apiRaw = await prompter.ask(`选择 Wire API [${defaultApiNum}]: `);
      const api = parseWireApiChoice(apiRaw, inferredApi);

      const baseUrlRaw = await prompter.ask(
        "Base URL（留空使用 Provider 默认地址，例如 http://127.0.0.1:11434/v1）: ",
      );
      const baseUrl = baseUrlRaw || undefined;

      let model = "";
      while (!model) {
        model = await prompter.ask("Model ID (必填，例如 gpt-5.2 / claude-sonnet-4-5): ");
        if (!model) {
          stderr.write("Model ID 不能为空。\n");
        }
      }

      const defaultCtx = defaultContextWindowForApi(api);
      const ctxRaw = await prompter.ask(`Context Window [${defaultCtx}]: `);
      const parsedCtx = ctxRaw ? Number.parseInt(ctxRaw, 10) : defaultCtx;
      const contextWindow =
        Number.isInteger(parsedCtx) && parsedCtx > 0 ? parsedCtx : defaultCtx;

      const defaultEnvName =
        defaultProviderApiKeyEnv(provider) ?? DEFAULT_LLM_API_KEY_ENV;
      const keyInput = await prompter.askSecret(
        `API Key（安全写入 ~/.zimo/.env 的 ${DEFAULT_LLM_API_KEY_ENV}；留空则使用环境变量 ${defaultEnvName}）: `,
      );
      if (keyInput) {
        apiKeyToSave = keyInput;
      }

      runner = {
        provider,
        model,
        api,
        ...(baseUrl ? { baseUrl } : {}),
        apiKeyEnv: apiKeyToSave ? DEFAULT_LLM_API_KEY_ENV : defaultEnvName,
        contextWindow,
      };
    }

    const wsInput = await prompter.ask(
      `默认工作区目录 [${options.defaultWorkspace}]: `,
    );
    const chosenWorkspace = path.resolve(wsInput || options.defaultWorkspace);
    const allowedWorkspaces = [...existingWorkspaces, chosenWorkspace];

    // Inspect CC Switch ecosystem (MCP, Skills, Plugins, System Prompts, Sessions)
    const eco = inspectCcSwitchEcosystem({
      workspace: chosenWorkspace,
      ...(options.ccSwitchDbPath ? { ccSwitchDbPath: options.ccSwitchDbPath } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      env,
    });
    const hasExtraAssets =
      eco.mcpServers.length > 0 ||
      eco.skills.length > 0 ||
      eco.plugins.length > 0 ||
      eco.prompts.length > 0 ||
      eco.sessions.length > 0;

    let syncReport: CcSwitchSyncReport | undefined;
    if (hasExtraAssets) {
      writeOut("\n检测到本机可同步的 CC Switch / CLI 生态资产（密钥自动脱敏并写入 .env）:\n");
      writeOut(`  - MCP 服务:       ${eco.mcpServers.length}\n`);
      writeOut(`  - Skills:         ${eco.skills.length} (${eco.skillDirs.length} 目录)\n`);
      writeOut(`  - Plugins/扩展:   ${eco.plugins.length} (${eco.extensionPaths.length} 个可直接加载扩展)\n`);
      writeOut(`  - System Prompts: ${eco.prompts.length}\n`);
      writeOut(`  - 最近会话:       ${eco.sessions.length}\n`);
      writeOut("\n请选择同步范围:\n");
      writeOut("  [1] 全部同步 (MCP + Skills + Plugins + System Prompt + 最近会话) (推荐)\n");
      writeOut("  [2] 自定义选择同步项\n");
      writeOut("  [3] 跳过，仅保存模型配置\n");
      const syncMode = await prompter.ask("请输入选项 [1]: ");

      const askYesNo = async (label: string, defaultYes = true): Promise<boolean> => {
        const hint = defaultYes ? "[Y/n]" : "[y/N]";
        const ans = (await prompter.ask(`${label} ${hint}: `)).toLowerCase();
        if (!ans) return defaultYes;
        return ans === "y" || ans === "yes";
      };

      let wantMcp = false;
      let wantSkills = false;
      let wantPlugins = false;
      let wantPrompt = false;
      let wantSessions = false;
      let wantProfiles = eco.providerCount > 0;

      if (syncMode === "" || syncMode === "1") {
        wantMcp = eco.mcpServers.length > 0;
        wantSkills = eco.skills.length > 0;
        wantPlugins = eco.plugins.length > 0;
        wantPrompt = eco.prompts.length > 0;
        wantSessions = eco.sessions.length > 0;
      } else if (syncMode === "2") {
        if (eco.mcpServers.length > 0) wantMcp = await askYesNo("  同步 MCP 服务?");
        if (eco.skills.length > 0) wantSkills = await askYesNo("  同步 Skills?");
        if (eco.plugins.length > 0) wantPlugins = await askYesNo("  同步 Plugins/扩展?");
        if (eco.prompts.length > 0) wantPrompt = await askYesNo("  同步 System Prompt?");
        if (eco.sessions.length > 0) wantSessions = await askYesNo("  同步最近会话 (最多 15 条)?");
      } else {
        wantProfiles = false;
      }

      let promptId: string | undefined;
      if (wantPrompt && eco.prompts.length > 1) {
        writeOut("\n可用 System Prompts:\n");
        eco.prompts.forEach((p, idx) => {
          writeOut(
            `  [${idx + 1}] [${p.appType}] ${p.name}${p.enabled ? " *enabled*" : ""} (${p.length} chars)\n`,
          );
        });
        const pAns = await prompter.ask("选择要同步的 System Prompt 编号 [1]: ");
        const pIdx = pAns ? Number.parseInt(pAns, 10) : 1;
        const safePIdx =
          Number.isInteger(pIdx) && pIdx >= 1 && pIdx <= eco.prompts.length
            ? pIdx - 1
            : 0;
        promptId = eco.prompts[safePIdx]?.id;
      } else if (wantPrompt && eco.prompts[0]) {
        promptId = eco.prompts[0].id;
      }

      if (wantMcp || wantSkills || wantPlugins || wantPrompt || wantSessions || wantProfiles) {
        syncReport = syncCcSwitchEcosystem({
          zimoHome: options.zimoHome,
          workspace: chosenWorkspace,
          ...(options.ccSwitchDbPath ? { ccSwitchDbPath: options.ccSwitchDbPath } : {}),
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          env,
          modelProfiles: wantProfiles,
          mcp: wantMcp,
          skills: wantSkills,
          plugins: wantPlugins,
          prompt: wantPrompt,
          sessions: wantSessions,
          ...(promptId ? { promptId } : {}),
        });
      }
    }

    initZimoConfig({
      zimoHome: options.zimoHome,
      env,
      allowedWorkspaces,
      runner,
      ...(syncReport?.modelProfiles.length
        ? { modelProfiles: syncReport.modelProfiles }
        : {}),
      ...(syncReport?.skillsDirs.length ? { skillsDirs: syncReport.skillsDirs } : {}),
      ...(syncReport?.extensionPaths.length
        ? { extensions: syncReport.extensionPaths }
        : {}),
      ...(syncReport?.systemPromptPath
        ? { systemPromptPath: syncReport.systemPromptPath }
        : {}),
      ...(syncReport?.mcpConfigPath ? { mcpConfigPath: syncReport.mcpConfigPath } : {}),
      ...(syncReport?.pluginsConfigPath
        ? { pluginsConfigPath: syncReport.pluginsConfigPath }
        : {}),
      overwrite: true,
    });

    removeZimoEnvKeys(options.zimoHome, RUNNER_NON_SECRET_ENV_KEYS);

    let envUpdated = false;
    if (apiKeyToSave) {
      upsertZimoEnvValue(options.zimoHome, DEFAULT_LLM_API_KEY_ENV, apiKeyToSave);
      envUpdated = true;
    }

    const reloaded = loadZimoConfig({ zimoHome: options.zimoHome, env });
    const redacted = redactConfigForDisplay(reloaded);

    writeOut("\n初始化完成！\n");
    writeOut(`  config.json:       ${redacted.configPath}\n`);
    writeOut(
      `  .env:              ${redacted.envFilePath} (${envUpdated ? "已安全写入密钥，已脱敏" : redacted.envFileExists ? "已存在" : "未创建"})\n`,
    );
    if (importedFromCcSwitch) {
      writeOut(`  CC Switch 来源:    ${importedFromCcSwitch}\n`);
    }
    writeOut(
      `  Runner 模型:       ${redacted.runner.provider}/${redacted.runner.model}${redacted.runner.api ? ` [${redacted.runner.api}]` : ""} (apiKeyConfigured=${String(redacted.runner.apiKeyConfigured)})\n`,
    );
    writeOut(`  授权工作区:        ${redacted.allowedWorkspaces.join(", ")}\n`);
    if (syncReport) {
      writeOut(
        `  生态同步摘要:      profiles=${syncReport.modelProfilesCount}, mcp=${syncReport.mcpServersCount} (secrets->.env: ${syncReport.mcpSecretsExtracted}), skills=${syncReport.skillsCount}, plugins=${syncReport.pluginsCount}, prompt=${syncReport.promptSynced ? syncReport.promptSource ?? "yes" : "no"}, sessions=+${syncReport.sessionsImported}/${syncReport.sessionsScanned} (skipped=${syncReport.sessionsSkippedExisting})\n`,
      );
      for (const w of syncReport.warnings) {
        stderr.write(`  [warn] ${w}\n`);
      }
    }
    writeOut("\n现在直接输入 `zimo` 即可进入交互式 TUI 页面。\n\n");

    return {
      completed: true,
      source,
      ...(importedFromCcSwitch ? { importedFromCcSwitch } : {}),
      envUpdated,
      ...(syncReport ? { syncReport } : {}),
      config: redacted,
    };
  } finally {
    prompter.close();
  }
}

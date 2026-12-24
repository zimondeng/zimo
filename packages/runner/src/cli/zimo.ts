import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import {
  TraceEventSchema,
  WorkerNameSchema,
  WorkerRoleSchema,
  ZimoRpcError,
  type TraceEvent,
  type UsageSource,
  type WorkerName,
  type WorkerRole,
} from "@zimo/protocol";
import { PiRunner } from "../agent/pi-runner.js";
import { checkProxyEnvironment } from "../agent/provider.js";
import {
  DEFAULT_LLM_API_KEY_ENV,
  defaultProviderApiKeyEnv,
  initZimoConfig,
  loadZimoConfig,
  redactConfigForDisplay,
  resolveEffectiveZimoEnv,
  resolveZimoHome,
  type LoadedZimoConfig,
} from "../config/config.js";
import {
  HostClient,
  type HostClientOptions,
  type HostRpcClient,
} from "../rpc/host-client.js";
import {
  runDirectTask,
  runParallelDirectWorkflow,
  type ParallelBranchSpec,
  type ParallelDirectRunResult,
  type ParallelSynthesizeSpec,
} from "./direct-orchestrator.js";

export interface ZimoCliDependencies {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  stdin?: NodeJS.ReadableStream;
  env?: NodeJS.ProcessEnv;
  cwd?: () => string;
  createHostClient?: (options: HostClientOptions) => HostRpcClient;
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  "workspace",
  "zimo-home",
  "allowed-workspace",
  "provider",
  "model",
  "base-url",
  "api-key-env",
  "worker",
  "role",
  "workflow",
  "plan-file",
  "prompt-file",
  "continue-task",
  "approval",
  "comment",
  "reason",
  "task",
  "plan-version",
  "next-status",
  "dispatch",
  "run",
  "limit",
  "timeout",
  "constraint",
  "acceptance",
  "host-cmd",
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const name = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        const list = flags.get(name) ?? [];
        list.push(value);
        flags.set(name, list);
        continue;
      }
      const name = token.slice(2);
      if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for flag --${name}`);
        }
        const list = flags.get(name) ?? [];
        list.push(next);
        flags.set(name, list);
        i += 1;
      } else {
        booleans.add(name);
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags, booleans };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const values = parsed.flags.get(name);
  return values ? values[values.length - 1] : undefined;
}

function getFlagAll(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function printHelp(write: (s: string) => void): void {
  write(
    [
      "zimo — Local CLI for Zimo Agent Orchestration",
      "",
      "Usage:",
      "  zimo init [--workspace <dir>] [--provider <name>] [--model <id>] [--base-url <url>] [--api-key-env <ENV>] [--overwrite] [--json]",
      "  zimo doctor [--zimo-home <dir>] [--json]",
      "  zimo chat [--workspace <dir>] [--zimo-home <dir>]",
      '  zimo run "<prompt>" --workspace <dir> [--no-plan] [--worker <agy|codex|claude|grok>] [--role <role>] [--workflow <plan-then-code|single|parallel>] [--prompt-file <path>] [--plan-file <spec.json>] [--direct] [--json]',
      "  zimo run --direct --continue-task <taskId> --approval <approvalId> --workspace <dir>",
      "  zimo status [taskId] [--run <runId>] [--limit <n>] [--json]",
      '  zimo approve <approvalId> [--task <taskId>] [--plan-version <n>] [--comment "..."] [--json]',
      '  zimo reject <approvalId> [--task <taskId>] [--plan-version <n>] [--reason "..."] [--json]',
      "  zimo cancel <taskId> [--dispatch <dispatchId>] [--reason \"...\"] [--json]",
      "  zimo trace <runId> [--zimo-home <dir>] [--raw] [--json]",
      "",
      "Global flags:",
      "  --zimo-home <dir>           Override ZIMO_HOME (default ~/.zimo)",
      "  --allowed-workspace <dir>   Add authorized workspace (repeatable)",
      "  --mock-workers              Use Host mock workers (offline testing)",
      "  --json                      Output structured JSON",
    ].join("\n") + "\n",
  );
}

function createClientFactory(
  deps: ZimoCliDependencies,
  loadedConfig: LoadedZimoConfig,
  parsed: ParsedArgs,
): (privilegedCli: boolean) => HostRpcClient {
  const create =
    deps.createHostClient ?? ((opts: HostClientOptions) => new HostClient(opts));
  const mockWorkers = parsed.booleans.has("mock-workers");

  return (privilegedCli: boolean) =>
    create({
      zimoHome: loadedConfig.zimoHome,
      allowedWorkspaces: loadedConfig.allowedWorkspaces,
      privilegedCli,
      mockWorkers,
      env: deps.env,
    });
}

async function checkNodeSqliteAvailable(): Promise<{
  available: boolean;
  error?: string;
}> {
  try {
    const mod = (await import("node:sqlite")) as { DatabaseSync?: unknown };
    return { available: typeof mod.DatabaseSync === "function" };
  } catch (err) {
    return {
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface TraceSummary {
  runId: string;
  tracePath: string;
  eventCount: number;
  byEventType: Record<string, number>;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
  wallDurationMs: number | null;
  activeWorkerMs: number;
  approvalWaitMs: number;
  usageCoverage: {
    totalExecutions: number;
    withTokens: number;
    withCost: number;
    tokenCoverageRate: number;
    costCoverageRate: number;
    bySource: Partial<Record<UsageSource, number>>;
    totalInputTokens: number | null;
    totalOutputTokens: number | null;
    totalCostUsd: number | null;
  };
}

export function summarizeTraceEvents(
  runId: string,
  tracePath: string,
  events: readonly TraceEvent[],
): TraceSummary {
  const byEventType: Record<string, number> = {};
  let activeWorkerMs = 0;
  let approvalWaitMs = 0;

  const approvalRequestTimes = new Map<string, number>();

  let totalExecutions = 0;
  let withTokens = 0;
  let withCost = 0;
  const bySource: Partial<Record<UsageSource, number>> = {};
  let inputSum = 0;
  let outputSum = 0;
  let costSum = 0;

  for (const evt of events) {
    byEventType[evt.eventType] = (byEventType[evt.eventType] ?? 0) + 1;

    const ts = Date.parse(evt.timestamp);
    if (evt.eventType === "approval.requested") {
      const approvalId =
        typeof evt.payload?.["approvalId"] === "string"
          ? evt.payload["approvalId"]
          : evt.taskId ?? evt.eventId;
      if (!Number.isNaN(ts)) {
        approvalRequestTimes.set(approvalId, ts);
      }
    } else if (evt.eventType === "approval.decided") {
      const approvalId =
        typeof evt.payload?.["approvalId"] === "string"
          ? evt.payload["approvalId"]
          : evt.taskId ?? "";
      const startTs = approvalRequestTimes.get(approvalId);
      if (startTs !== undefined && !Number.isNaN(ts) && ts >= startTs) {
        approvalWaitMs += ts - startTs;
      }
    } else if (evt.eventType === "worker.finished") {
      totalExecutions += 1;
      if (typeof evt.durationMs === "number") {
        activeWorkerMs += evt.durationMs;
      }
      const usage = evt.usage;
      const source: UsageSource = usage?.source ?? "unavailable";
      bySource[source] = (bySource[source] ?? 0) + 1;
      if (
        usage &&
        (usage.inputTokens !== null || usage.outputTokens !== null)
      ) {
        withTokens += 1;
        inputSum += usage.inputTokens ?? 0;
        outputSum += usage.outputTokens ?? 0;
      }
      if (usage && usage.costUsd !== null) {
        withCost += 1;
        costSum += usage.costUsd;
      }
    }
  }

  const firstTimestamp = events[0]?.timestamp ?? null;
  const lastTimestamp = events[events.length - 1]?.timestamp ?? null;
  let wallDurationMs: number | null = null;
  if (firstTimestamp && lastTimestamp) {
    const start = Date.parse(firstTimestamp);
    const end = Date.parse(lastTimestamp);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
      wallDurationMs = end - start;
    }
  }

  return {
    runId,
    tracePath,
    eventCount: events.length,
    byEventType,
    firstTimestamp,
    lastTimestamp,
    wallDurationMs,
    activeWorkerMs,
    approvalWaitMs,
    usageCoverage: {
      totalExecutions,
      withTokens,
      withCost,
      tokenCoverageRate:
        totalExecutions > 0 ? withTokens / totalExecutions : 0,
      costCoverageRate: totalExecutions > 0 ? withCost / totalExecutions : 0,
      bySource,
      totalInputTokens: withTokens > 0 ? inputSum : null,
      totalOutputTokens: withTokens > 0 ? outputSum : null,
      totalCostUsd: withCost > 0 ? costSum : null,
    },
  };
}

export async function runZimoCli(
  argv: readonly string[],
  deps: ZimoCliDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? (() => process.cwd());

  const writeOut = (text: string): void => {
    stdout.write(text);
  };
  const writeErr = (text: string): void => {
    stderr.write(text);
  };

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    printHelp(writeOut);
    return 0;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    writeErr(`Argument error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const command = parsed.positionals[0];
  const restArgs = parsed.positionals.slice(1);
  const jsonOutput = parsed.booleans.has("json");

  if (!command || parsed.booleans.has("help")) {
    printHelp(writeOut);
    return 0;
  }

  const zimoHomeFlag = getFlag(parsed, "zimo-home");
  const extraAllowedWorkspaces = getFlagAll(parsed, "allowed-workspace");

  // `init` writes <zimoHome>/config.json (never stores plaintext secrets) without spawning Host.
  if (command === "init") {
    return handleInit(parsed, env, cwd, jsonOutput, writeOut, writeErr);
  }

  // `trace` reads local trace.jsonl directly without needing to spawn Host.
  if (command === "trace") {
    const runId = restArgs[0];
    if (!runId) {
      writeErr("Usage: zimo trace <runId> [--zimo-home <dir>] [--raw] [--json]\n");
      return 2;
    }
    const zimoHome = resolveZimoHome(zimoHomeFlag, env);
    const tracePath = path.join(zimoHome, "logs", runId, "trace.jsonl");
    if (!fs.existsSync(tracePath)) {
      writeErr(`Trace file not found: ${tracePath}\n`);
      return 1;
    }
    const rawContent = fs.readFileSync(tracePath, "utf8");
    if (parsed.booleans.has("raw")) {
      writeOut(rawContent.endsWith("\n") ? rawContent : `${rawContent}\n`);
      return 0;
    }
    const lines = rawContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const events: TraceEvent[] = [];
    for (const line of lines) {
      events.push(TraceEventSchema.parse(JSON.parse(line) as unknown));
    }
    const summary = summarizeTraceEvents(runId, tracePath, events);
    if (jsonOutput) {
      writeOut(`${JSON.stringify({ summary, events }, null, 2)}\n`);
    } else {
      writeOut(
        [
          `Trace Run: ${summary.runId}`,
          `File:      ${summary.tracePath}`,
          `Events:    ${summary.eventCount}`,
          `Wall ms:   ${summary.wallDurationMs ?? "n/a"}`,
          `Active ms: ${summary.activeWorkerMs}`,
          `Wait ms:   ${summary.approvalWaitMs}`,
          `Usage:     ${summary.usageCoverage.withTokens}/${summary.usageCoverage.totalExecutions} executions with tokens (${Math.round(summary.usageCoverage.tokenCoverageRate * 100)}%), ${summary.usageCoverage.withCost}/${summary.usageCoverage.totalExecutions} with cost`,
          `Sources:   ${JSON.stringify(summary.usageCoverage.bySource)}`,
          "By Type:",
          ...Object.entries(summary.byEventType).map(
            ([type, count]) => `  - ${type}: ${count}`,
          ),
        ].join("\n") + "\n",
      );
    }
    return 0;
  }

  let loadedConfig: LoadedZimoConfig;
  try {
    loadedConfig = loadZimoConfig({
      ...(zimoHomeFlag ? { zimoHome: zimoHomeFlag } : {}),
      env,
      extraAllowedWorkspaces,
    });
  } catch (err) {
    writeErr(`Config error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const makeHostClient = createClientFactory(deps, loadedConfig, parsed);
  const { effectiveEnv } = resolveEffectiveZimoEnv(loadedConfig.zimoHome, env);

  try {
    switch (command) {
      case "doctor":
        return await handleDoctor(
          makeHostClient,
          loadedConfig,
          effectiveEnv,
          jsonOutput,
          writeOut,
        );

      case "status":
        return await handleStatus(
          makeHostClient,
          restArgs,
          parsed,
          jsonOutput,
          writeOut,
        );

      case "approve":
        return await handleDecision(
          makeHostClient,
          "APPROVED",
          restArgs,
          parsed,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "reject":
        return await handleDecision(
          makeHostClient,
          "REJECTED",
          restArgs,
          parsed,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "cancel":
        return await handleCancel(
          makeHostClient,
          restArgs,
          parsed,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "run":
        return await handleRun(
          makeHostClient,
          loadedConfig,
          restArgs,
          parsed,
          effectiveEnv,
          cwd,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "chat":
        return await handleChat(
          makeHostClient,
          loadedConfig,
          parsed,
          deps,
          effectiveEnv,
          cwd,
          writeOut,
          writeErr,
        );

      default:
        writeErr(`Unknown command "${command}". Run \`zimo --help\` for usage.\n`);
        return 2;
    }
  } catch (err) {
    if (err instanceof ZimoRpcError) {
      if (jsonOutput) {
        writeOut(
          `${JSON.stringify({ error: true, errorCode: err.errorCode, message: err.message, details: err.details }, null, 2)}\n`,
        );
      } else {
        writeErr(`Host RPC error [${err.errorCode}]: ${err.message}\n`);
      }
      return 1;
    }
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function handleInit(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  cwd: () => string,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): number {
  const zimoHomeFlag = getFlag(parsed, "zimo-home");
  const zimoHome = resolveZimoHome(zimoHomeFlag, env);
  const workspaces = [
    ...getFlagAll(parsed, "workspace"),
    ...getFlagAll(parsed, "allowed-workspace"),
  ];
  const resolvedWorkspaces =
    workspaces.length > 0 ? workspaces.map((w) => path.resolve(w)) : [path.resolve(cwd())];

  const provider = getFlag(parsed, "provider")?.trim();
  const model = getFlag(parsed, "model")?.trim();
  const baseUrl = getFlag(parsed, "base-url")?.trim();
  const apiKeyEnv = getFlag(parsed, "api-key-env")?.trim();
  const overwrite = parsed.booleans.has("overwrite");

  if ((provider && !model) || (!provider && model)) {
    writeErr(
      "Argument error: --provider and --model must be specified together (e.g. --provider openai --model gpt-5.2).\n",
    );
    return 2;
  }

  const runner =
    provider && model
      ? {
          provider,
          model,
          ...(baseUrl ? { baseUrl } : {}),
          apiKeyEnv:
            apiKeyEnv ??
            defaultProviderApiKeyEnv(provider) ??
            DEFAULT_LLM_API_KEY_ENV,
        }
      : undefined;

  const initRes = initZimoConfig({
    zimoHome,
    env,
    allowedWorkspaces: resolvedWorkspaces,
    ...(runner ? { runner } : {}),
    overwrite,
  });

  const reloaded = loadZimoConfig({ zimoHome, env });
  const redacted = redactConfigForDisplay(reloaded);

  if (jsonOutput) {
    writeOut(
      `${JSON.stringify({ created: initRes.created, overwritten: overwrite, config: redacted }, null, 2)}\n`,
    );
    return 0;
  }

  const lines: string[] = [
    `Zimo Init (${initRes.created ? "created" : "existing config preserved — pass --overwrite to replace"})`,
    `  ZIMO_HOME:         ${redacted.zimoHome}`,
    `  config.json:       ${redacted.configPath}`,
    `  .env file:         ${redacted.envFilePath} (${redacted.envFileExists ? "exists" : "optional — put API key env vars here"})`,
    `  AllowedWorkspaces: ${redacted.allowedWorkspaces.join(", ") || "(none)"}`,
    `  Runner LLM:        ${
      redacted.runner.configured
        ? `${redacted.runner.provider}/${redacted.runner.model}${redacted.runner.baseUrl ? ` @ ${redacted.runner.baseUrl}` : ""} (apiKeyEnv=${redacted.runner.apiKeyEnv}, apiKeyConfigured=${String(redacted.runner.apiKeyConfigured)})`
        : "not configured yet — run `zimo init --overwrite --provider <name> --model <id> [--base-url <url>] [--api-key-env <ENV>]`"
    }`,
  ];
  if (redacted.runner.configured && !redacted.runner.apiKeyConfigured && redacted.runner.apiKeyEnv) {
    lines.push(
      `  Next step:         Set ${redacted.runner.apiKeyEnv} in your shell or in ${redacted.envFilePath} (plaintext keys are never written to config.json).`,
    );
  }
  writeOut(`${lines.join("\n")}\n`);
  return 0;
}

async function handleDoctor(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  loadedConfig: LoadedZimoConfig,
  env: NodeJS.ProcessEnv,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
): Promise<number> {
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10);
  const sqliteCheck = await checkNodeSqliteAvailable();
  const proxyCheck = checkProxyEnvironment(env);
  const redacted = redactConfigForDisplay(loadedConfig);

  let hostInfo = null;
  let workers = null;
  let hostError: string | null = null;

  const client = makeHostClient(false);
  try {
    hostInfo = await client.hostInfo();
    const listRes = await client.listWorkers({ refresh: true });
    workers = listRes.workers;
  } catch (err) {
    hostError = err instanceof Error ? err.message : String(err);
  } finally {
    await client.close();
  }

  const report = {
    node: {
      version: nodeVersion,
      supported: nodeMajor >= 24,
    },
    sqlite: sqliteCheck,
    proxy: proxyCheck,
    config: redacted,
    host: hostInfo
      ? { ok: true, ...hostInfo }
      : { ok: false, error: hostError },
    workers: workers ?? [],
  };

  if (jsonOutput) {
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
    return hostError || !sqliteCheck.available ? 1 : 0;
  }

  const lines: string[] = [
    "Zimo Doctor",
    `  Node.js:           v${nodeVersion} (${nodeMajor >= 24 ? "OK" : "REQUIRES >= 24"})`,
    `  node:sqlite:       ${sqliteCheck.available ? "OK" : `UNAVAILABLE (${sqliteCheck.error ?? "unknown"})`}`,
    `  ZIMO_HOME:         ${redacted.zimoHome}`,
    `  config.json:       ${redacted.configPath} (${redacted.configFileExists ? "exists" : "not created yet — run `zimo init`"})`,
    `  .env:              ${redacted.envFilePath} (${redacted.envFileExists ? "loaded" : "not present"})`,
    `  Runner LLM:        ${
      redacted.runner.configured
        ? `${redacted.runner.provider}/${redacted.runner.model}${redacted.runner.baseUrl ? ` @ ${redacted.runner.baseUrl}` : ""} (apiKeyEnv=${redacted.runner.apiKeyEnv}, apiKeyConfigured=${String(redacted.runner.apiKeyConfigured)})`
        : "not configured (run `zimo init --provider <p> --model <m>`, set ZIMO_LLM_*, or use `zimo run --direct`)"
    }`,
    `  AllowedWorkspaces: ${
      redacted.allowedWorkspaces.length > 0
        ? redacted.allowedWorkspaces.join(", ")
        : "(none configured)"
    }`,
  ];

  if (proxyCheck.warning) {
    lines.push(`  Proxy Warning:     ${proxyCheck.warning}`);
  }

  if (hostInfo) {
    lines.push(
      `  Host:              OK (impl=${hostInfo.hostImpl}, protocol=v${hostInfo.protocolVersion})`,
    );
  } else {
    lines.push(`  Host:              ERROR (${hostError ?? "failed to connect"})`);
  }

  if (workers && workers.length > 0) {
    lines.push("", "Workers:");
    for (const w of workers) {
      lines.push(
        `  - ${w.name.padEnd(7)} available=${String(w.available).padEnd(5)} transport=${w.transport.padEnd(10)} auth=${w.authStatus.padEnd(15)} resume=${String(w.supportsResume).padEnd(5)} version=${w.version ?? "n/a"}${w.reason ? ` (${w.reason})` : ""}`,
      );
    }
  }

  writeOut(`${lines.join("\n")}\n`);
  return hostError || !sqliteCheck.available ? 1 : 0;
}

async function handleStatus(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
): Promise<number> {
  const taskId = restArgs[0] ?? getFlag(parsed, "task");
  const runId = getFlag(parsed, "run");
  const limitRaw = getFlag(parsed, "limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;

  const client = makeHostClient(false);
  try {
    const result = await client.queryTask({
      ...(taskId ? { taskId } : {}),
      ...(runId ? { runId } : {}),
      ...(limit !== undefined && !Number.isNaN(limit) ? { limit } : {}),
    });

    if (jsonOutput) {
      writeOut(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    if (result.task) {
      const t = result.task;
      const lines = [
        `Task:      ${t.taskId} (run=${t.runId})`,
        `Status:    ${t.status} (version=${t.version}, planVersion=${t.planVersion})`,
        `Workspace: ${t.workspace}`,
        `Goal:      ${t.goal}`,
      ];
      if (result.latestApproval) {
        const a = result.latestApproval;
        lines.push(
          `Approval:  ${a.approvalId} status=${a.status} planVersion=${a.planVersion}${a.comment ? ` comment="${a.comment}"` : ""}`,
        );
      }
      if (result.executions.length > 0) {
        lines.push("Executions:");
        for (const e of result.executions) {
          lines.push(
            `  - ${e.dispatchId} worker=${e.worker} role=${e.role} mode=${e.mode} status=${e.status} attempt=${e.attempt}`,
          );
        }
      }
      if (result.artifacts.length > 0) {
        lines.push("Artifacts:");
        for (const art of result.artifacts) {
          lines.push(`  - ${art.artifactId} [${art.kind} v${art.version}] ${art.locator}`);
        }
      }
      writeOut(`${lines.join("\n")}\n`);
      return 0;
    }

    const tasks = result.tasks ?? [];
    if (tasks.length === 0) {
      writeOut("No tasks found.\n");
      return 0;
    }
    const lines = ["Tasks:"];
    for (const t of tasks) {
      lines.push(
        `  - ${t.taskId} [${t.status}] planV=${t.planVersion} run=${t.runId} goal="${t.goal}"`,
      );
    }
    writeOut(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    await client.close();
  }
}

async function handleDecision(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  decision: "APPROVED" | "REJECTED",
  restArgs: readonly string[],
  parsed: ParsedArgs,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const approvalId = restArgs[0];
  if (!approvalId) {
    writeErr(
      `Usage: zimo ${decision === "APPROVED" ? "approve" : "reject"} <approvalId> [--comment "..."] [--reason "..."]\n`,
    );
    return 2;
  }

  const taskId = getFlag(parsed, "task");
  const planVersionRaw = getFlag(parsed, "plan-version");
  const planVersion = planVersionRaw
    ? Number.parseInt(planVersionRaw, 10)
    : undefined;
  const comment = getFlag(parsed, "comment") ?? getFlag(parsed, "reason");
  const nextStatusRaw = getFlag(parsed, "next-status");
  const nextTaskStatus =
    nextStatusRaw === "READY" || nextStatusRaw === "BLOCKED"
      ? nextStatusRaw
      : undefined;

  // Privileged CLI Host session ONLY for explicit human CLI approval/rejection!
  const client = makeHostClient(true);
  try {
    const result = await client.decideApproval({
      approvalId,
      ...(taskId ? { taskId } : {}),
      ...(planVersion !== undefined && !Number.isNaN(planVersion)
        ? { planVersion }
        : {}),
      decision,
      decidedBy: "cli-user",
      ...(comment ? { comment } : {}),
      ...(nextTaskStatus ? { nextTaskStatus } : {}),
    });

    if (jsonOutput) {
      writeOut(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      writeOut(
        [
          `Approval ${result.approvalId}: ${result.status}`,
          `  Task:        ${result.taskId} -> ${result.taskStatus}`,
          `  PlanVersion: v${result.planVersion}`,
          ...(result.comment ? [`  Comment:     ${result.comment}`] : []),
          ...(result.status === "APPROVED"
            ? [
                `  Next step:   zimo run --direct --continue-task ${result.taskId} --approval ${result.approvalId} --workspace <dir>`,
              ]
            : []),
        ].join("\n") + "\n",
      );
    }
    return 0;
  } finally {
    await client.close();
  }
}

async function handleCancel(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const taskId = restArgs[0];
  if (!taskId) {
    writeErr("Usage: zimo cancel <taskId> [--dispatch <dispatchId>] [--reason \"...\"]\n");
    return 2;
  }
  const dispatchId = getFlag(parsed, "dispatch");
  const reason = getFlag(parsed, "reason");

  const client = makeHostClient(false);
  try {
    const result = await client.cancelTask({
      taskId,
      ...(dispatchId ? { dispatchId } : {}),
      ...(reason ? { reason } : {}),
    });
    if (jsonOutput) {
      writeOut(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      writeOut(
        `Cancel task ${result.taskId}: cancelled=${String(result.cancelled)}, status=${result.status}, taskStatus=${result.taskStatus}, forcedKill=${String(result.forcedKill)}\n`,
      );
    }
    return 0;
  } finally {
    await client.close();
  }
}

async function handleRun(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  loadedConfig: LoadedZimoConfig,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  cwd: () => string,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const positionalPrompt = restArgs.join(" ").trim();
  const promptFileRaw = getFlag(parsed, "prompt-file");
  const planFileRaw = getFlag(parsed, "plan-file");
  const continueTaskId = getFlag(parsed, "continue-task");
  const approvalId = getFlag(parsed, "approval");

  const workspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
  const noPlan = parsed.booleans.has("no-plan");
  const direct = parsed.booleans.has("direct");
  const workerRaw = getFlag(parsed, "worker");
  const roleRaw = getFlag(parsed, "role");
  const workflowRaw = getFlag(parsed, "workflow");
  const timeoutRaw = getFlag(parsed, "timeout");
  const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
  const constraints = getFlagAll(parsed, "constraint");
  const acceptance = getFlagAll(parsed, "acceptance");

  if (positionalPrompt && promptFileRaw) {
    writeErr("Provide either a positional prompt or --prompt-file, not both.\n");
    return 2;
  }

  let prompt = positionalPrompt;
  if (promptFileRaw) {
    const promptPath = path.resolve(cwd(), promptFileRaw);
    prompt = fs.readFileSync(promptPath, "utf8").replace(/^\uFEFF/, "").trim();
  }

  const workflow =
    workflowRaw === "plan-then-code" ||
    workflowRaw === "single" ||
    workflowRaw === "parallel"
      ? workflowRaw
      : undefined;

  if (workflowRaw && !workflow) {
    writeErr(
      `Unsupported --workflow "${workflowRaw}". Expected plan-then-code, single, or parallel.\n`,
    );
    return 2;
  }

  if (workflow === "parallel") {
    if (!planFileRaw) {
      writeErr(
        "Usage: zimo run --direct --workflow parallel --plan-file <spec.json> [--workspace <dir>] [--json]\n",
      );
      return 2;
    }
    const planPath = path.resolve(cwd(), planFileRaw);
    const rawSpec = JSON.parse(
      fs.readFileSync(planPath, "utf8").replace(/^\uFEFF/, ""),
    ) as {
      goal?: string;
      workspace?: string;
      branches?: ParallelBranchSpec[];
      synthesize?: ParallelSynthesizeSpec;
      timeoutMs?: number;
      maxConcurrency?: number;
      requireAllBranches?: boolean;
    };

    if (!Array.isArray(rawSpec.branches) || rawSpec.branches.length === 0) {
      writeErr("Parallel --plan-file must contain a non-empty `branches` array.\n");
      return 2;
    }

    const baseWorkspace = path.resolve(
      getFlag(parsed, "workspace") ?? rawSpec.workspace ?? cwd(),
    );
    const branches: ParallelBranchSpec[] = rawSpec.branches.map((b) => ({
      ...b,
      worker: b.worker ? WorkerNameSchema.parse(b.worker) : undefined,
      role: b.role ? WorkerRoleSchema.parse(b.role) : undefined,
      workspace: b.workspace
        ? path.resolve(baseWorkspace, b.workspace)
        : baseWorkspace,
    }));
    const synthesize: ParallelSynthesizeSpec | undefined = rawSpec.synthesize
      ? {
          ...rawSpec.synthesize,
          worker: rawSpec.synthesize.worker
            ? WorkerNameSchema.parse(rawSpec.synthesize.worker)
            : undefined,
          role: rawSpec.synthesize.role
            ? WorkerRoleSchema.parse(rawSpec.synthesize.role)
            : undefined,
          workspace: rawSpec.synthesize.workspace
            ? path.resolve(baseWorkspace, rawSpec.synthesize.workspace)
            : baseWorkspace,
        }
      : undefined;

    const effectiveTimeoutMs =
      timeoutMs !== undefined && !Number.isNaN(timeoutMs)
        ? timeoutMs
        : rawSpec.timeoutMs;

    const client = makeHostClient(false);
    try {
      const result = await runParallelDirectWorkflow(client, {
        workspace: baseWorkspace,
        ...(rawSpec.goal ? { goal: rawSpec.goal } : {}),
        branches,
        ...(synthesize ? { synthesize } : {}),
        ...(effectiveTimeoutMs !== undefined
          ? { timeoutMs: effectiveTimeoutMs }
          : {}),
        ...(rawSpec.maxConcurrency !== undefined
          ? { maxConcurrency: rawSpec.maxConcurrency }
          : {}),
        ...(rawSpec.requireAllBranches !== undefined
          ? { requireAllBranches: rawSpec.requireAllBranches }
          : {}),
      });
      if (jsonOutput) {
        writeOut(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        formatParallelResult(result, writeOut);
      }
      return result.status === "SUCCEEDED" ? 0 : 1;
    } finally {
      await client.close();
    }
  }

  if (!prompt && !continueTaskId) {
    writeErr(
      'Usage: zimo run "<prompt>" --workspace <dir> [--no-plan] [--worker <name>] [--role <role>] [--prompt-file <path>] [--workflow <plan-then-code|single|parallel>] [--direct] [--json]\n',
    );
    return 2;
  }

  let worker: WorkerName | undefined;
  if (workerRaw) {
    worker = WorkerNameSchema.parse(workerRaw);
  }
  let role: WorkerRole | undefined;
  if (roleRaw) {
    role = WorkerRoleSchema.parse(roleRaw);
  }

  const useDirect =
    direct ||
    Boolean(continueTaskId) ||
    Boolean(workflow) ||
    (!loadedConfig.runner && Boolean(worker));

  // NEVER pass privilegedCli=true for run sessions!
  const client = makeHostClient(false);
  try {
    if (useDirect) {
      const result = await runDirectTask(client, {
        ...(prompt ? { prompt } : {}),
        workspace,
        ...(worker ? { worker } : {}),
        ...(role ? { role } : {}),
        ...(workflow ? { workflow } : {}),
        noPlan,
        ...(constraints.length > 0 ? { constraints } : {}),
        ...(acceptance.length > 0 ? { acceptance } : {}),
        ...(timeoutMs !== undefined && !Number.isNaN(timeoutMs)
          ? { timeoutMs }
          : {}),
        ...(continueTaskId ? { continueTaskId } : {}),
        ...(approvalId ? { approvalId } : {}),
      });

      if (jsonOutput) {
        writeOut(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        formatDirectResult(result, workspace, writeOut);
      }
      return result.status === "FAILED" ? 1 : 0;
    }

    const runner = new PiRunner({
      hostClient: client,
      config: loadedConfig,
      defaultWorkspace: workspace,
      env,
    });

    const promptLines = [
      `Workspace: ${workspace}`,
      ...(noPlan
        ? ["Planning preference: --no-plan (skip planning approval gate if appropriate)."]
        : ["Planning preference: Plan first and freeze via request_approval before workspace-write implementation."]),
      ...(worker ? [`Requested worker: ${worker}`] : []),
      ...(role ? [`Requested role: ${role}`] : []),
      ...(constraints.length > 0
        ? [`Constraints: ${constraints.join("; ")}`]
        : []),
      ...(acceptance.length > 0
        ? [`Acceptance criteria: ${acceptance.join("; ")}`]
        : []),
      "",
      `User task: ${prompt}`,
    ];

    const runResult = await runner.prompt(promptLines.join("\n"));

    if (jsonOutput) {
      writeOut(`${JSON.stringify(runResult, null, 2)}\n`);
    } else {
      if (runResult.finalText) {
        writeOut(`${runResult.finalText}\n`);
      }
      if (runResult.waitingForApproval) {
        const a = runResult.waitingForApproval;
        writeOut(
          [
            "",
            "Task is WAITING_USER for plan approval:",
            `  TaskId:      ${a.taskId}`,
            `  ApprovalId:  ${a.approvalId}`,
            `  PlanVersion: v${a.planVersion}`,
            `  PlanPath:    ${a.planPath}`,
            `  Approve:     zimo approve ${a.approvalId}`,
            `  Continue:    zimo run --direct --continue-task ${a.taskId} --approval ${a.approvalId} --workspace "${workspace}"`,
          ].join("\n") + "\n",
        );
      }
    }
    return runResult.errorMessage ? 1 : 0;
  } finally {
    await client.close();
  }
}

function formatDirectResult(
  result: Awaited<ReturnType<typeof runDirectTask>>,
  workspace: string,
  writeOut: (s: string) => void,
): void {
  const lines: string[] = [
    `Workflow: ${result.workflow}`,
    `Status:   ${result.status}`,
    ...(result.runId ? [`RunId:    ${result.runId}`] : []),
    ...(result.taskId ? [`TaskId:   ${result.taskId}`] : []),
    ...(result.workerUsed
      ? [`Worker:   ${result.workerUsed} (${result.roleUsed ?? "unknown"})`]
      : []),
  ];

  if (result.fallbackNotice) {
    lines.push(`Notice:   ${result.fallbackNotice}`);
  }

  if (result.approval) {
    lines.push(
      "",
      "Task is WAITING_USER for human approval:",
      `  ApprovalId:  ${result.approval.approvalId}`,
      `  PlanVersion: v${result.approval.planVersion}`,
      `  PlanPath:    ${result.approval.planPath}`,
      ...(result.planSummary ? [`  Summary:     ${result.planSummary}`] : []),
      "",
      "Next steps:",
      `  1. zimo approve ${result.approval.approvalId}`,
      `  2. zimo run --direct --continue-task ${result.taskId} --approval ${result.approval.approvalId} --workspace "${workspace}"`,
    );
  }

  if (result.executionResult) {
    const exec = result.executionResult;
    lines.push(
      "",
      `DispatchId: ${exec.dispatchId}`,
      `Outcome:    ${exec.outcome ?? exec.status}`,
    );
    if (exec.outputText) {
      lines.push("", exec.outputText);
    } else if (exec.summary) {
      lines.push("", exec.summary);
    }
  }

  if (result.error) {
    lines.push("", `Error: ${result.error}`);
  }

  writeOut(`${lines.join("\n")}\n`);
}

function formatParallelResult(
  result: ParallelDirectRunResult,
  writeOut: (s: string) => void,
): void {
  const lines: string[] = [
    `Workflow:  ${result.workflow}`,
    `Status:    ${result.status}`,
    `RunId:     ${result.runId}`,
    `WallClock: ${result.parallelWallClockMs}ms (sum=${result.sumBranchDurationMs}ms)`,
    "",
    "Branches:",
  ];

  for (const branch of result.branches) {
    lines.push(
      `  - ${branch.id}: ${branch.status} (${branch.workerUsed ?? "none"}/${branch.roleUsed}, ${branch.durationMs}ms, taskId=${branch.taskId || "none"}, dispatchId=${branch.dispatchId ?? "none"})`,
    );
    if (branch.error) {
      lines.push(`    error: ${branch.error}`);
    }
  }

  if (result.synthesis) {
    const s = result.synthesis;
    lines.push(
      "",
      `Synthesis: ${s.status} (${s.workerUsed ?? "none"}/${s.roleUsed}, ${s.durationMs}ms, taskId=${s.taskId || "none"}, dispatchId=${s.dispatchId ?? "none"})`,
    );
    if (s.executionResult?.outputText) {
      lines.push("", s.executionResult.outputText);
    } else if (s.error) {
      lines.push(`Error: ${s.error}`);
    }
  }

  if (result.error && !result.synthesis) {
    lines.push("", `Error: ${result.error}`);
  }

  writeOut(`${lines.join("\n")}\n`);
}

async function handleChat(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  loadedConfig: LoadedZimoConfig,
  parsed: ParsedArgs,
  deps: ZimoCliDependencies,
  env: NodeJS.ProcessEnv,
  cwd: () => string,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const workspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
  const client = makeHostClient(false);
  let runner: PiRunner | null = null;

  if (loadedConfig.runner) {
    runner = new PiRunner({
      hostClient: client,
      config: loadedConfig,
      defaultWorkspace: workspace,
      env,
    });
  }

  const rl = readline.createInterface({
    input: (deps.stdin ?? process.stdin) as NodeJS.ReadableStream,
    output: (deps.stdout ?? process.stdout) as NodeJS.WritableStream,
  });

  writeOut(
    [
      `Zimo Chat (workspace: ${workspace})`,
      runner
        ? `Runner LLM: ${loadedConfig.runner!.provider}/${loadedConfig.runner!.model}`
        : "Runner LLM: not configured (slash commands /workers, /status, /approve, /reject, /cancel, /quit are available).",
      "Type /help for slash commands, /quit to exit.",
    ].join("\n") + "\n",
  );

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question("zimo> ");
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      if (trimmed === "/quit" || trimmed === "/exit") {
        break;
      }

      if (trimmed === "/help") {
        writeOut(
          [
            "Slash commands:",
            "  /workers                     List local worker availability",
            "  /status [taskId]             Query task status",
            "  /approve <approvalId> [msg]  Approve a frozen plan (privileged CLI)",
            "  /reject <approvalId> [msg]   Reject a frozen plan (privileged CLI)",
            "  /cancel <taskId>             Cancel a running task",
            "  /quit                        Exit chat",
          ].join("\n") + "\n",
        );
        continue;
      }

      if (trimmed === "/workers") {
        try {
          const { workers } = await client.listWorkers();
          for (const w of workers) {
            writeOut(
              `  ${w.name.padEnd(7)} available=${String(w.available).padEnd(5)} transport=${w.transport.padEnd(10)} auth=${w.authStatus} version=${w.version ?? "n/a"}\n`,
            );
          }
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (trimmed.startsWith("/status")) {
        const taskId = trimmed.slice("/status".length).trim() || undefined;
        try {
          const res = await client.queryTask(taskId ? { taskId } : {});
          writeOut(`${JSON.stringify(res, null, 2)}\n`);
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (trimmed.startsWith("/approve ") || trimmed.startsWith("/reject ")) {
        const isApprove = trimmed.startsWith("/approve ");
        const parts = trimmed.split(/\s+/);
        const approvalId = parts[1];
        const comment = parts.slice(2).join(" ") || undefined;
        if (!approvalId) {
          writeErr(`Usage: ${isApprove ? "/approve" : "/reject"} <approvalId> [comment]\n`);
          continue;
        }
        const privClient = makeHostClient(true);
        try {
          const res = await privClient.decideApproval({
            approvalId,
            decision: isApprove ? "APPROVED" : "REJECTED",
            decidedBy: "cli-user",
            ...(comment ? { comment } : {}),
          });
          writeOut(
            `Approval ${res.approvalId}: ${res.status} (task ${res.taskId} -> ${res.taskStatus})\n`,
          );
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        } finally {
          await privClient.close();
        }
        continue;
      }

      if (trimmed.startsWith("/cancel ")) {
        const taskId = trimmed.slice("/cancel ".length).trim();
        if (!taskId) {
          writeErr("Usage: /cancel <taskId>\n");
          continue;
        }
        try {
          const res = await client.cancelTask({ taskId });
          writeOut(
            `Cancel ${res.taskId}: cancelled=${String(res.cancelled)}, status=${res.status}\n`,
          );
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (!runner) {
        writeErr(
          "Runner LLM is not configured. Set ZIMO_LLM_PROVIDER + ZIMO_LLM_MODEL (and API key) or use slash commands / `zimo run --direct`.\n",
        );
        continue;
      }

      try {
        const result = await runner.prompt(trimmed);
        if (result.finalText) {
          writeOut(`${result.finalText}\n`);
        }
        if (result.waitingForApproval) {
          const a = result.waitingForApproval;
          writeOut(
            `[WAITING_USER] approvalId=${a.approvalId} planVersion=v${a.planVersion} planPath=${a.planPath}\nUse /approve ${a.approvalId} or /reject ${a.approvalId}.\n`,
          );
        }
      } catch (err) {
        writeErr(`Runner error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  } finally {
    rl.close();
    await client.close();
  }

  return 0;
}

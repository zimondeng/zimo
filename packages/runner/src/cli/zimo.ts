import { execFileSync, spawn } from "node:child_process";
import { ZodError } from "zod";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  ChannelPlatformSchema,
  RPC_METHOD_SCHEMAS,
  RunnerLlmApiSchema,
  SCHEMA_VERSION,
  TraceEventSchema,
  WorkerNameSchema,
  WorkerRoleSchema,
  ZimoRpcError,
  type ChannelPlatform,
  type RunnerLlmApi,
  type TokenOptimizerEngineStatus,
  type TraceEvent,
  type UsageSource,
  type UsageSummaryResult,
  type WorkerName,
  type WorkerRole,
  type RecoveryStatusResult,
} from "@zimo/protocol";
import { PiRunner } from "../agent/pi-runner.js";
import { checkProxyEnvironment } from "../agent/provider.js";
import {
  DEFAULT_LLM_API_KEY_ENV,
  RUNNER_NON_SECRET_ENV_KEYS,
  defaultProviderApiKeyEnv,
  initZimoConfig,
  loadZimoConfig,
  redactConfigForDisplay,
  editModelRoute,
  formatModelRoutes,
  removeZimoEnvKeys,
  resolveEffectiveZimoEnv,
  resolveZimoHome,
  upsertZimoEnvValue,
  type LoadedZimoConfig,
} from "../config/config.js";
import {
  listCcSwitchProviders,
  resolveCcSwitchSelection,
  type CcSwitchAppType,
} from "../config/cc-switch.js";
import {
  syncCcSwitchEcosystem,
  type CcSwitchSyncReport,
} from "../config/cc-switch-sync.js";
import {
  HARD_GUARD_RATIO,
  SOFT_COMPACT_RATIO,
  SuperagentRunner,
} from "../superagent/index.js";
import { ChannelStore, resolveChannelsDbPath } from "../channels/channel-store.js";
import type { ChannelAdapter, ChannelGateway } from "../channels/index.js";
import { runZimoTui } from "../tui/index.js";
import {
  HostClient,
  type HostClientOptions,
  type HostRpcClient,
} from "../rpc/host-client.js";
import type {
  runDirectTask,
  ParallelBranchSpec,
  ParallelDirectRunResult,
  ParallelSynthesizeSpec,
} from "./direct-orchestrator.js";
import {
  DEFAULT_GITHUB_REPO,
  detectInstallContext,
  getUpdateStatus,
  maybeSpawnBackgroundUpdate,
  performUpdate,
  rollbackUpdate,
  setAutoUpdateEnabled,
  type UpdateStatusReport,
} from "../update/index.js";
import {
  formatRecoveryLines,
  formatTaskPhase,
  formatTaskStatusLines,
} from "./task-format.js";
import { VALUE_FLAGS, type ParsedArgs } from "./entry.js";

export interface ZimoCliDependencies {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  stdin?: NodeJS.ReadableStream;
  env?: NodeJS.ProcessEnv;
  cwd?: () => string;
  createHostClient?: (options: HostClientOptions) => HostRpcClient;
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const values = parsed.flags.get(name);
  return values ? values[values.length - 1] : undefined;
}

function getFlagAll(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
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

export async function runCommand(
  parsed: ParsedArgs,
  deps: ZimoCliDependencies,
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

  const command = parsed.positionals[0] ?? "chat";
  const restArgs = parsed.positionals.slice(1);
  const jsonOutput = parsed.booleans.has("json");

  const zimoHomeFlag = getFlag(parsed, "zimo-home");
  const extraAllowedWorkspaces = getFlagAll(parsed, "allowed-workspace");

  // Detached background silent auto-update worker (spawned by maybeSpawnBackgroundUpdate).
  if (command === "__bg-update") {
    try {
      const zimoHome = resolveZimoHome(zimoHomeFlag, env);
      const installDir = getFlag(parsed, "install-dir")?.trim();
      const repo = getFlag(parsed, "repo")?.trim();
      const manifestUrl = getFlag(parsed, "manifest-url")?.trim();
      await performUpdate({
        zimoHome,
        ...(installDir ? { installDir } : {}),
        ...(repo ? { repo } : {}),
        ...(manifestUrl ? { manifestUrl } : {}),
        env,
        background: true,
        silent: true,
      });
    } catch {
      // Background auto-update must always exit silently.
    }
    return 0;
  }

  // `update` runs before loadZimoConfig so it works prior to `zimo init` or when Host is broken.
  if (command === "update") {
    return handleUpdate(parsed, restArgs, zimoHomeFlag, env, jsonOutput, writeOut, writeErr);
  }

  // `init` runs interactive CC Switch / manual wizard on TTY when no explicit non-interactive flags are passed.
  if (command === "init") {
    const stdinStream = (deps.stdin ?? process.stdin) as NodeJS.ReadableStream & {
      isTTY?: boolean;
    };
    const hasNonInteractiveFlag =
      jsonOutput ||
      parsed.booleans.has("list-ccswitch") ||
      parsed.booleans.has("from-ccswitch") ||
      parsed.booleans.has("sync-all") ||
      parsed.flags.has("sync") ||
      parsed.flags.has("provider") ||
      parsed.flags.has("model") ||
      parsed.flags.has("ccswitch-provider") ||
      parsed.flags.has("base-url");
    const shouldWizard =
      !hasNonInteractiveFlag &&
      (parsed.booleans.has("interactive") || Boolean(stdinStream.isTTY));

    if (shouldWizard) {
      const { runInitWizard } = await import("./init-wizard.js");
      const zimoHome = resolveZimoHome(zimoHomeFlag, env);
      const defaultWorkspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
      const ccSwitchDbPath = getFlag(parsed, "ccswitch-db")?.trim();
      await runInitWizard({
        zimoHome,
        defaultWorkspace,
        ...(ccSwitchDbPath ? { ccSwitchDbPath } : {}),
        env,
        stdin: stdinStream,
        stdout,
        stderr,
      });
      return 0;
    }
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
    const bgDecision = maybeSpawnBackgroundUpdate({
      zimoHome: loadedConfig.zimoHome,
      env,
    });
    if (bgDecision.pendingRestartVersion && !jsonOutput) {
      writeErr(
        `[zimo] Updated to v${bgDecision.pendingRestartVersion} in the background. Restart zimo to use the new version.\n`,
      );
    }
  } catch {
    // Non-fatal: never block normal CLI execution on update check errors.
  }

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

      case "worktree":
        return await handleWorktree(
          makeHostClient,
          restArgs,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "complete":
        return await handleComplete(
          makeHostClient,
          restArgs,
          parsed,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "merge":
        return await handleMerge(
          makeHostClient,
          restArgs,
          parsed,
          cwd,
          jsonOutput,
          writeOut,
          writeErr,
        );

      case "channel":
        return await handleChannel(
          makeHostClient,
          loadedConfig,
          effectiveEnv,
          restArgs,
          parsed,
          jsonOutput,
          cwd,
          writeOut,
          writeErr,
        );

      case "memory":
        return await handleMemory(parsed, makeHostClient, cwd(), writeOut, writeErr);
      case "usage":
        return await handleUsage(
          makeHostClient,
          loadedConfig,
          restArgs,
          parsed,
          effectiveEnv,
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
      case "superagent":
      case "tui":
        return await handleChat(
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

async function handleMemory(
  parsed: ParsedArgs,
  makeClient: (privileged: boolean) => HostRpcClient,
  cwd: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const [, command, arg, extra] = parsed.positionals;
  const flag = (key: string) => getFlag(parsed, key);
  const has = (key: string) => parsed.booleans.has(key);
  const number = (key: string) => flag(key) === undefined ? undefined : Number(flag(key));
  const bad = (message: string) => {
    err('Argument error: ' + message + '\n');
    return 2;
  };
  const flags: Record<string, string> = {
    stats: "",
    backfill: "dry-run limit",
    search: "workspace run task worker limit layer kind category status",
    read: "workspace run task worker limit entry dispatch session kind from-seq to-seq order max-chars",
    brief: "workspace run task scope scope-id max-chars refresh no-global",
    note: "slug category title body body-file source from-manual scope scope-id tag status superseded-by",
    profile: "scope key value source expires-at include-expired",
    sql: "param max-rows timeout",
  };
  if (!command || !Object.hasOwn(flags, command)) return bad("Unknown memory command");
  const needsArg = ["search", "sql", "profile", "note"].includes(command);
  if (extra !== undefined || needsArg !== (arg !== undefined)) return bad("Invalid memory arguments");
  const allowed = new Set(["zimo-home", "json", "mock-workers", ...flags[command]!.split(" ")]);
  for (const key of [...parsed.flags.keys(), ...parsed.booleans]) {
    const repeatable = key === "tag" || key === "param" || key === "source"
      || (command === "search" && (key === "kind" || key === "category"));
    if (!repeatable && getFlagAll(parsed, key).length > 1) return bad("Repeated flag --" + key);
    if (!allowed.has(key) || VALUE_FLAGS.has(key) !== parsed.flags.has(key)) return bad("Invalid flag --" + key);
  }
  const workspace = flag("workspace");
  const runId = flag("run");
  const taskId = flag("task");
  const context = { workspace, runId, taskId };
  const filters = { ...context, worker: flag("worker"), limit: number("limit") };
  const sourceEntryIds = parsed.flags.get("source");
  const schemaVersion = SCHEMA_VERSION;
  const client = makeClient(false);
  const schemas = RPC_METHOD_SCHEMAS;
  try {
    let result;
    switch (command) {
      case "stats":
        result = await client.memoryStats();
        break;
      case "backfill":
        result = await client.memoryBackfill(schemas.memory_backfill.params.parse({
          schemaVersion, dryRun: has("dry-run"), limit: number("limit"),
        }));
        break;
      case "search":
        result = await client.memorySearch(schemas.memory_search.params.parse({
          schemaVersion, ...filters, query: arg, layer: flag("layer"), kinds: parsed.flags.get("kind"),
          categories: parsed.flags.get("category"), status: flag("status"),
        }));
        break;
      case "read":
        result = await client.memoryRead(schemas.memory_read.params.parse({
          schemaVersion, ...filters, entryId: flag("entry"), dispatchId: flag("dispatch"),
          sessionId: flag("session"), kind: flag("kind"), fromSeq: number("from-seq"),
          toSeq: number("to-seq"), order: flag("order"), maxChars: number("max-chars"),
        }));
        break;
      case "brief": {
        const scopeType = flag("scope") ?? (taskId ? "task" : runId ? "run" : workspace ? "workspace" : "global");
        const scopeId = flag("scope-id") ?? (scopeType === "task" ? taskId : scopeType === "run" ? runId : scopeType === "workspace" ? workspace : undefined);
        if (scopeType !== "global" && !scopeId?.trim()) return bad("Missing scope ID");
        result = await client.memoryGetBrief(schemas.memory_get_brief.params.parse({
          schemaVersion, ...context, scopeType, scopeId, maxChars: number("max-chars"),
          forceRefresh: has("refresh"), includeGlobalRules: !has("no-global"),
        }));
        break;
      }
      case "note": {
        if (arg !== "upsert") return bad("Expected note upsert");
        const file = flag("body-file");
        if ((file !== undefined) === parsed.flags.has("body")) return bad("Choose --body or --body-file");
        if (!!sourceEntryIds === has("from-manual")) return bad("Choose --source or --from-manual");
        const scopeType = flag("scope") ?? "global";
        const scopeId = flag("scope-id");
        if (scopeType !== "global" && !scopeId?.trim()) return bad("Missing scope ID");
        if (flag("status") === "superseded" && !flag("superseded-by")) return bad("Missing --superseded-by");
        const title = flag("title");
        const body = file === undefined ? flag("body") : fs.readFileSync(path.resolve(cwd, file), "utf8").replace(/^\uFEFF/, "");
        result = await client.memoryUpsertNote(schemas.memory_upsert_note.params.parse({
          schemaVersion, slug: flag("slug"), category: flag("category"), title, body, scopeType, scopeId,
          runId: scopeType === "run" ? scopeId : undefined,
          taskId: scopeType === "task" ? scopeId : undefined,
          tags: parsed.flags.get("tag"), status: flag("status"), supersededBy: flag("superseded-by"),
          sourceEntryIds, manualSource: has("from-manual") ? { title, content: body } : undefined,
        }));
        break;
      }
      case "profile":
        if (arg !== "list" && !flag("key")?.trim()) return bad("Missing --key");
        if (arg === "set" && flag("value") === undefined) return bad("Missing --value");
        result = await client.memoryProfile(schemas.memory_profile.params.parse({
          schemaVersion, action: arg, scope: flag("scope"), key: flag("key"), value: flag("value"),
          sourceEntryIds, expiresAt: flag("expires-at"), includeExpired: has("include-expired"),
        }));
        break;
      case "sql":
        result = await client.memoryQuerySql(schemas.memory_query_sql.params.parse({
          schemaVersion, sql: arg, params: parsed.flags.get("param"),
          maxRows: number("max-rows"), timeoutMs: number("timeout"),
        }));
        break;
    }
    out((!has("json") && result && "contentMd" in result ? result.contentMd : JSON.stringify(result, null, has("json") ? 0 : 2)) + "\n");
    return 0;
  } catch (error) {
    if (error instanceof ZodError) return bad(error.message);
    throw error;
  } finally {
    await client.close();
  }
}

function parseCcSwitchAppFlag(raw: string | undefined): CcSwitchAppType | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "pi" || normalized === "claude" || normalized === "codex") {
    return normalized;
  }
  throw new Error(
    `Invalid --ccswitch-app "${raw}". Expected pi, claude, or codex.`,
  );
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
  const ccSwitchDb = getFlag(parsed, "ccswitch-db")?.trim();
  let ccSwitchApp: CcSwitchAppType | undefined;
  try {
    ccSwitchApp = parseCcSwitchAppFlag(getFlag(parsed, "ccswitch-app"));
  } catch (err) {
    writeErr(`Argument error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.booleans.has("list-ccswitch")) {
    try {
      const providers = listCcSwitchProviders({
        ...(ccSwitchDb ? { dbPath: ccSwitchDb } : {}),
        ...(ccSwitchApp ? { appType: ccSwitchApp } : {}),
        env,
      });
      if (jsonOutput) {
        writeOut(`${JSON.stringify({ providers }, null, 2)}\n`);
      } else if (providers.length === 0) {
        writeOut("No supported CC Switch providers (pi/claude/codex) found.\n");
      } else {
        const lines = ["CC Switch Providers (API keys redacted):"];
        for (const p of providers) {
          const modelIds = p.models.map((m) => m.id).join(", ") || p.defaultModel || "(none)";
          lines.push(
            `  - [${p.appType}] ${p.id} (${p.name})${p.isCurrent ? " *current*" : ""} api=${p.api} hasKey=${String(p.hasApiKey)} baseUrl=${p.baseUrl ?? "n/a"} models=[${modelIds}]`,
          );
        }
        writeOut(`${lines.join("\n")}\n`);
      }
      return 0;
    } catch (err) {
      writeErr(`CC Switch error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const workspaces = [
    ...getFlagAll(parsed, "workspace"),
    ...getFlagAll(parsed, "allowed-workspace"),
  ];
  let existingWorkspaces: string[] = [];
  const configPath = path.join(zimoHome, "config.json");
  if (fs.existsSync(configPath)) {
    try {
      const prev = loadZimoConfig({ zimoHome, env });
      existingWorkspaces = prev.config.allowedWorkspaces;
    } catch {
      // Allow overwrite to repair invalid config.
    }
  }
  const resolvedWorkspaces =
    workspaces.length > 0
      ? [...existingWorkspaces, ...workspaces.map((w) => path.resolve(w))]
      : existingWorkspaces.length > 0
        ? existingWorkspaces
        : [path.resolve(cwd())];

  const overwrite = parsed.booleans.has("overwrite");
  const fromCcSwitch = parsed.booleans.has("from-ccswitch");
  const apiFlag = getFlag(parsed, "api")?.trim();
  const contextWindowFlag = getFlag(parsed, "context-window")?.trim();

  let parsedApi: RunnerLlmApi | undefined;
  if (apiFlag) {
    const apiResult = RunnerLlmApiSchema.safeParse(apiFlag);
    if (!apiResult.success) {
      writeErr(
        `Argument error: invalid --api "${apiFlag}". Expected openai-completions, openai-responses, or anthropic-messages.\n`,
      );
      return 2;
    }
    parsedApi = apiResult.data;
  }

  let parsedContextWindow: number | undefined;
  if (contextWindowFlag) {
    const n = Number.parseInt(contextWindowFlag, 10);
    if (!Number.isInteger(n) || n <= 0) {
      writeErr(
        `Argument error: invalid --context-window "${contextWindowFlag}". Expected positive integer.\n`,
      );
      return 2;
    }
    parsedContextWindow = n;
  }

  let runner:
    | {
        provider: string;
        model: string;
        api?: RunnerLlmApi;
        baseUrl?: string;
        apiKeyEnv: string;
        contextWindow?: number;
      }
    | undefined;
  let importedApiKey: string | null = null;
  let importedSource: string | null = null;

  if (fromCcSwitch) {
    const ccSwitchProvider = getFlag(parsed, "ccswitch-provider")?.trim();
    const modelOverride = getFlag(parsed, "model")?.trim();
    try {
      const selection = resolveCcSwitchSelection({
        ...(ccSwitchDb ? { dbPath: ccSwitchDb } : {}),
        ...(ccSwitchApp ? { appType: ccSwitchApp } : {}),
        ...(ccSwitchProvider ? { providerId: ccSwitchProvider } : {}),
        ...(modelOverride ? { model: modelOverride } : {}),
        env,
      });
      runner = {
        ...selection.runner,
        ...(parsedApi ? { api: parsedApi } : {}),
        ...(parsedContextWindow !== undefined
          ? { contextWindow: parsedContextWindow }
          : {}),
      };
      importedApiKey = selection.apiKey;
      importedSource = `${selection.summary.appType}/${selection.summary.id}`;
    } catch (err) {
      writeErr(`CC Switch error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const provider = getFlag(parsed, "provider")?.trim();
    const model = getFlag(parsed, "model")?.trim();
    const baseUrl = getFlag(parsed, "base-url")?.trim();
    const apiKeyEnv = getFlag(parsed, "api-key-env")?.trim();

    if ((provider && !model) || (!provider && model)) {
      writeErr(
        "Argument error: --provider and --model must be specified together (e.g. --provider openai --model gpt-5.2).\n",
      );
      return 2;
    }

    runner =
      provider && model
        ? {
            provider,
            model,
            ...(parsedApi ? { api: parsedApi } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            apiKeyEnv:
              apiKeyEnv ??
              defaultProviderApiKeyEnv(provider) ??
              DEFAULT_LLM_API_KEY_ENV,
            ...(parsedContextWindow !== undefined
              ? { contextWindow: parsedContextWindow }
              : {}),
          }
        : undefined;
  }

  const syncAll = parsed.booleans.has("sync-all");
  const syncCsv = getFlag(parsed, "sync")?.trim();
  let syncReport: CcSwitchSyncReport | undefined;

  if (syncAll || syncCsv) {
    const tokens = new Set(
      (syncCsv ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    syncReport = syncCcSwitchEcosystem({
      zimoHome,
      workspace: resolvedWorkspaces[0] ?? path.resolve(cwd()),
      ...(ccSwitchDb ? { ccSwitchDbPath: ccSwitchDb } : {}),
      env,
      modelProfiles: syncAll || tokens.has("profiles"),
      mcp: syncAll || tokens.has("mcp"),
      skills: syncAll || tokens.has("skills"),
      plugins: syncAll || tokens.has("plugins"),
      prompt: syncAll || tokens.has("prompt"),
      sessions: syncAll || tokens.has("sessions"),
    });
  }

  const initRes = initZimoConfig({
    zimoHome,
    env,
    allowedWorkspaces: resolvedWorkspaces,
    ...(runner ? { runner } : {}),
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
    overwrite,
  });

  if (runner && (initRes.created || overwrite)) {
    removeZimoEnvKeys(zimoHome, RUNNER_NON_SECRET_ENV_KEYS);
  }

  let envUpdated = false;
  if (importedApiKey && (initRes.created || overwrite)) {
    upsertZimoEnvValue(zimoHome, DEFAULT_LLM_API_KEY_ENV, importedApiKey);
    envUpdated = true;
  }

  const reloaded = loadZimoConfig({ zimoHome, env });
  const redacted = redactConfigForDisplay(reloaded);

  if (jsonOutput) {
    writeOut(
      `${JSON.stringify({ created: initRes.created, overwritten: overwrite, ...(importedSource ? { importedFromCcSwitch: importedSource, envUpdated } : {}), ...(syncReport ? { syncReport } : {}), config: redacted }, null, 2)}\n`,
    );
    return 0;
  }

  const runnerSummary = redacted.runner.configured
    ? `${redacted.runner.provider}/${redacted.runner.model}${redacted.runner.effort ? ` (${redacted.runner.effort})` : ""}${redacted.runner.api ? ` [${redacted.runner.api}]` : ""}${redacted.runner.baseUrl ? ` @ ${redacted.runner.baseUrl}` : ""}${redacted.runner.contextWindow ? ` ctx=${redacted.runner.contextWindow}` : ""} (apiKeyEnv=${redacted.runner.apiKeyEnv}, apiKeyConfigured=${String(redacted.runner.apiKeyConfigured)})`
    : "not configured yet — run `zimo init --from-ccswitch --overwrite` or `zimo init --overwrite --provider <name> --model <id>`";

  const lines: string[] = [
    `Zimo Init (${initRes.created ? "created" : "existing config preserved — pass --overwrite to replace"})`,
    `  ZIMO_HOME:         ${redacted.zimoHome}`,
    `  config.json:       ${redacted.configPath}`,
    `  .env file:         ${redacted.envFilePath} (${redacted.envFileExists ? (envUpdated ? "updated (key saved, redacted)" : "exists") : "optional — put API key env vars here"})`,
    ...(importedSource ? [`  CC Switch source:  ${importedSource}`] : []),
    `  AllowedWorkspaces: ${redacted.allowedWorkspaces.join(", ") || "(none)"}`,
    `  Runner LLM:        ${runnerSummary}`,
    ...(syncReport
      ? [
          `  Synced ecosystem:  profiles=${syncReport.modelProfilesCount}, mcp=${syncReport.mcpServersCount} (secrets->.env: ${syncReport.mcpSecretsExtracted}), skills=${syncReport.skillsCount}, plugins=${syncReport.pluginsCount}, prompt=${syncReport.promptSynced ? syncReport.promptSource ?? "yes" : "no"}, sessions=+${syncReport.sessionsImported}/${syncReport.sessionsScanned} (skipped=${syncReport.sessionsSkippedExisting})`,
        ]
      : []),
  ];
  if (redacted.runner.configured && !redacted.runner.apiKeyConfigured && redacted.runner.apiKeyEnv) {
    lines.push(
      `  Next step:         Set ${redacted.runner.apiKeyEnv} in your shell or in ${redacted.envFilePath} (plaintext keys are never written to config.json).`,
    );
  }
  writeOut(`${lines.join("\n")}\n`);
  return 0;
}

function formatUpdateStatusLines(status: UpdateStatusReport): string[] {
  const lines = [
    "Zimo Update Status",
    `  Install Mode:      ${status.managed ? "managed (GitHub Releases)" : "source/dev checkout"}`,
    `  Install Dir:       ${status.installDir}`,
    `  Running Version:   v${status.runningVersion}`,
    `  Active Version:    ${status.activeVersion ? `v${status.activeVersion}` : "n/a"}`,
    `  Previous Version:  ${status.previousVersion ? `v${status.previousVersion}` : "n/a"}`,
    `  Installed Slots:   ${status.installedVersions.length > 0 ? status.installedVersions.map((v) => `v${v}`).join(", ") : "(none)"}`,
    `  Target:            ${status.target ?? `unsupported (${process.platform}-${process.arch})`}`,
    `  Repository:        ${status.repo}`,
    `  Auto-Update:       ${status.autoUpdateEnabled ? "enabled" : "disabled"}`,
    `  Lock Active:       ${String(status.lockActive)}`,
  ];
  if (status.pendingRestartVersion) {
    lines.push(`  Pending Restart:   v${status.pendingRestartVersion} (restart zimo to activate)`);
  }
  if (status.lastCheckedAt) {
    lines.push(
      `  Last Check:        ${status.lastCheckResult ?? "unknown"} at ${status.lastCheckedAt}${status.latestVersion ? ` (latest=v${status.latestVersion})` : ""}`,
    );
  }
  if (status.lastAppliedAt) {
    lines.push(`  Last Applied:      ${status.lastAppliedAt}${status.stagedVersion ? ` (v${status.stagedVersion})` : ""}`);
  }
  if (status.lastError) {
    lines.push(`  Last Error:        ${status.lastError}`);
  }
  return lines;
}

async function handleUpdate(
  parsed: ParsedArgs,
  restArgs: readonly string[],
  zimoHomeFlag: string | undefined,
  env: NodeJS.ProcessEnv,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const zimoHome = resolveZimoHome(zimoHomeFlag, env);
  const installDir = getFlag(parsed, "install-dir")?.trim();
  const repo = getFlag(parsed, "repo")?.trim();
  const manifestUrl = getFlag(parsed, "manifest-url")?.trim();
  const autoFlag = getFlag(parsed, "auto")?.trim().toLowerCase();
  const baseOpts = {
    zimoHome,
    env,
    ...(installDir ? { installDir } : {}),
    ...(repo ? { repo } : {}),
    ...(manifestUrl ? { manifestUrl } : {}),
  };

  if (autoFlag !== undefined) {
    if (autoFlag !== "on" && autoFlag !== "off") {
      writeErr("Usage: zimo update --auto <on|off> [--json]\n");
      return 2;
    }
    const context = detectInstallContext(baseOpts);
    const enabled = autoFlag === "on";
    const state = setAutoUpdateEnabled(context.installDir, enabled);
    if (jsonOutput) {
      writeOut(`${JSON.stringify({ status: "ok", installDir: context.installDir, autoUpdateEnabled: state.autoUpdateEnabled }, null, 2)}\n`);
    } else {
      writeOut(`Auto-update ${enabled ? "enabled" : "disabled"} (${context.installDir}).\n`);
    }
    return 0;
  }

  if (parsed.booleans.has("status")) {
    const status = getUpdateStatus(baseOpts);
    if (jsonOutput) {
      writeOut(`${JSON.stringify(status, null, 2)}\n`);
    } else {
      writeOut(`${formatUpdateStatusLines(status).join("\n")}\n`);
    }
    return 0;
  }

  const targetVersionRaw =
    restArgs[0] ?? getFlag(parsed, "to") ?? getFlag(parsed, "version");
  const context = detectInstallContext(baseOpts);
  const explicitTargetDir = Boolean(installDir || env["ZIMO_INSTALL_DIR"]?.trim());

  if (parsed.booleans.has("rollback")) {
    if (!context.managed && !explicitTargetDir) {
      const message =
        "Rollback is only available for managed GitHub Releases installations.";
      if (jsonOutput) {
        writeOut(`${JSON.stringify({ status: "skipped", managed: false, error: message }, null, 2)}\n`);
      } else {
        writeErr(`${message}\n`);
      }
      return 1;
    }
    const res = rollbackUpdate({
      ...baseOpts,
      ...(targetVersionRaw ? { targetVersion: targetVersionRaw } : {}),
    });
    if (jsonOutput) {
      writeOut(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.status === "rolled-back") {
      writeOut(
        `Rolled back zimo to v${res.activeVersion} (previous: ${res.previousVersion ? `v${res.previousVersion}` : "n/a"}).\n`,
      );
    } else {
      writeErr(`Rollback failed: ${res.error ?? "unknown error"}\n`);
    }
    return res.status === "rolled-back" ? 0 : 1;
  }

  const checkOnly = parsed.booleans.has("check");
  if (!checkOnly && !context.managed && !explicitTargetDir) {
    const targetRepo = repo || env["ZIMO_GITHUB_REPO"]?.trim() || DEFAULT_GITHUB_REPO;
    const installHint =
      process.platform === "win32"
        ? `irm https://raw.githubusercontent.com/${targetRepo}/main/scripts/install.ps1 | iex`
        : `curl -fsSL https://raw.githubusercontent.com/${targetRepo}/main/scripts/install.sh | sh`;
    const message = [
      `This zimo (v${context.runningVersion}) is running from a source/dev checkout, not a managed installation.`,
      "To update a source checkout: git pull && pnpm install && pnpm build",
      `To switch to the managed self-updating installation: ${installHint}`,
    ].join("\n");
    if (jsonOutput) {
      writeOut(
        `${JSON.stringify({ status: "skipped", managed: false, runningVersion: context.runningVersion, installHint, error: message }, null, 2)}\n`,
      );
    } else {
      writeErr(`${message}\n`);
    }
    return 1;
  }

  const res = await performUpdate({
    ...baseOpts,
    ...(targetVersionRaw ? { targetVersion: targetVersionRaw } : {}),
    force: parsed.booleans.has("force"),
    checkOnly,
    silent: jsonOutput,
    onProgress: (msg) => {
      writeOut(`${msg}\n`);
    },
  });

  if (jsonOutput) {
    writeOut(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.status === "up-to-date") {
    writeOut(`zimo is up to date (v${res.activeVersion ?? res.currentVersion}).\n`);
  } else if (res.status === "update-available") {
    writeOut(
      `Update available: v${res.activeVersion ?? res.currentVersion} -> v${res.targetVersion}. Run \`zimo update\` to install.\n`,
    );
  } else if (res.status === "updated") {
    writeOut(
      `Active version is now v${res.activeVersion}${res.previousVersion ? ` (previous: v${res.previousVersion})` : ""}. Restart any open zimo sessions to use it.\n`,
    );
  } else if (res.status === "locked") {
    writeErr(`${res.error ?? "Another update is already running."}\n`);
  } else if (res.status === "error") {
    writeErr(`Update failed: ${res.error ?? "unknown error"}\n`);
  }

  if (res.status === "error" || res.status === "locked") {
    return 1;
  }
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
  let tokenOptimizer: TokenOptimizerEngineStatus | null = null;
  let recovery: RecoveryStatusResult | null = null;
  let hostError: string | null = null;

  const client = makeHostClient(false);
  try {
    hostInfo = await client.hostInfo();
    const listRes = await client.listWorkers({ refresh: true });
    workers = listRes.workers;
    try {
      const usageRes = await client.usageSummary({ limit: 1 });
      tokenOptimizer = usageRes.engine;
    } catch {
      // Non-fatal: fall back to local detection below.
    }
    try {
      recovery = await client.recoveryStatus();
    } catch {
      // Non-fatal in older Hosts/mocks.
    }
  } catch (err) {
    hostError = err instanceof Error ? err.message : String(err);
  } finally {
    await client.close();
  }

  if (!tokenOptimizer) {
    tokenOptimizer = detectTokenOptimizerEngineForCli(loadedConfig, env);
  }

  const installation = getUpdateStatus({ zimoHome: loadedConfig.zimoHome, env });

  const report = {
    node: {
      version: nodeVersion,
      supported: nodeMajor >= 24,
    },
    sqlite: sqliteCheck,
    proxy: proxyCheck,
    installation,
    config: redacted,
    tokenOptimizer,
    ...(recovery ? { recovery } : {}),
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
    `  Install Mode:      ${installation.managed ? `managed (running=v${installation.runningVersion}, active=${installation.activeVersion ? `v${installation.activeVersion}` : "n/a"}, dir=${installation.installDir})` : `source/dev (v${installation.runningVersion})`}`,
    `  Auto-Update:       ${installation.autoUpdateEnabled ? "enabled" : "disabled"}${installation.pendingRestartVersion ? ` (restart to use v${installation.pendingRestartVersion})` : ""}${installation.lastCheckedAt ? ` (lastCheck=${installation.lastCheckResult ?? "unknown"} @ ${installation.lastCheckedAt})` : ""}`,
    `  ZIMO_HOME:         ${redacted.zimoHome}`,
    `  config.json:       ${redacted.configPath} (${redacted.configFileExists ? "exists" : "not created yet — run `zimo init`"})`,
    `  .env:              ${redacted.envFilePath} (${redacted.envFileExists ? "loaded" : "not present"})`,
    `  Runner LLM:        ${
      redacted.runner.configured
        ? `${redacted.runner.provider}/${redacted.runner.model}${redacted.runner.effort ? ` (${redacted.runner.effort})` : ""}${redacted.runner.api ? ` [${redacted.runner.api}]` : ""}${redacted.runner.baseUrl ? ` @ ${redacted.runner.baseUrl}` : ""}${redacted.runner.contextWindow ? ` ctx=${redacted.runner.contextWindow}` : ""} (apiKeyEnv=${redacted.runner.apiKeyEnv}, apiKeyConfigured=${String(redacted.runner.apiKeyConfigured)})`
        : "not configured (run `zimo init --from-ccswitch --overwrite`, `zimo init --provider <p> --model <m>`, set ZIMO_LLM_*, or use `zimo run --direct`)"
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

  lines.push(
    `  Token Optimizer:   ${
      tokenOptimizer.available
        ? `OK (repo=${tokenOptimizer.repoDir}, python=${tokenOptimizer.pythonPath})`
        : `${tokenOptimizer.enabled ? "NOT INSTALLED" : "DISABLED"} (${tokenOptimizer.reason ?? "clone alexgreensh/token-optimizer to ~/.zimo/tools/token-optimizer"})`
    }`,
  );

  if (recovery) {
    lines.push(
      `  Recovery Audit:    unknown=${recovery.unknownExecutions.length} pendingApprovals=${recovery.pendingApprovals.length} approvedUnconsumed=${recovery.approvedUnconsumed.length} blocked=${recovery.blockedTasks.length} cancelled=${recovery.explicitlyCancelledTasks.length} liveExternal=${recovery.liveExternalCount}`,
    );
  }

  const channelSummary = summarizeChannelsForCli(loadedConfig, env);
  const enabledNames = channelSummary.platforms
    .filter((p) => p.enabled)
    .map((p) => `${p.platform}(${p.secretsConfigured ? "ready" : "missing-env"})`);
  lines.push(
    `  Channels:          ${enabledNames.length > 0 ? enabledNames.join(", ") : "none enabled"} (activeBindings=${channelSummary.activeBindings})`,
  );

  if (workers && workers.length > 0) {
    lines.push("", "Workers:", ...formatModelRoutes(loadedConfig.config, workers));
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
    if (parsed.booleans.has("recovery")) {
      const recovery = await client.recoveryStatus();
      if (jsonOutput) {
        writeOut(`${JSON.stringify(recovery, null, 2)}\n`);
        return 0;
      }
      writeOut(`${formatRecoveryLines(recovery).join("\n")}\n`);
      return 0;
    }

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
      writeOut(`${formatTaskStatusLines(result).join("\n")}\n`);
      return 0;
    }

    const tasks = result.tasks ?? [];
    if (tasks.length === 0) {
      writeOut("No tasks found.\n");
      return 0;
    }
    const mergeStatus = await client.mergeManage({
      action: "status",
      ...(runId ? { runId } : {}),
    });
    const latestIntByTask = new Map<string, NonNullable<typeof mergeStatus.integrations>[number]>();
    for (const item of mergeStatus.integrations ?? []) {
      latestIntByTask.set(item.taskId, item);
    }
    const lines = ["Tasks:"];
    for (const t of tasks) {
      const phase = formatTaskPhase(t, latestIntByTask.get(t.taskId) ?? null);
      lines.push(
        `  - ${t.taskId} [${phase}] planV=${t.planVersion} run=${t.runId} goal="${t.goal}"`,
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
  const authorizeAutoMerge = parsed.booleans.has("authorize-merge");
  const targetBranch = getFlag(parsed, "target-branch");
  const mergeScopeRaw = getFlag(parsed, "merge-scope");
  const mergeScope =
    mergeScopeRaw === "task" || mergeScopeRaw === "run" ? mergeScopeRaw : undefined;
  const mergeTaskIds = getFlagAll(parsed, "merge-task");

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
      ...(authorizeAutoMerge ? { authorizeAutoMerge: true } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      ...(mergeScope ? { mergeScope } : {}),
      ...(mergeTaskIds.length > 0 ? { mergeTaskIds } : {}),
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
          ...(result.mergeAuthorization
            ? [
                `  AutoMerge:   ${result.mergeAuthorization.authorizationId} (target=${result.mergeAuthorization.targetBranch}, scope=${result.mergeAuthorization.scope})`,
              ]
            : []),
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

async function handleComplete(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const taskId = restArgs[0] ?? getFlag(parsed, "task");
  if (!taskId) {
    writeErr(
      'Usage: zimo complete <taskId> [--criterion <c>] [--evidence-artifact <id>] [--evidence-summary <s>] [--dispatch <id>] [--no-changes-reason "..."] [--no-auto-merge] [--json]\n',
    );
    return 2;
  }
  const criteria = getFlagAll(parsed, "criterion");
  const evidenceArtifacts = getFlagAll(parsed, "evidence-artifact");
  const evidenceSummaries = getFlagAll(parsed, "evidence-summary");
  const dispatchId = getFlag(parsed, "dispatch");
  const noChangesReason = getFlag(parsed, "no-changes-reason");
  const autoProcessMerge = !parsed.booleans.has("no-auto-merge");

  const checks = criteria.map((criterion, idx) => {
    const evidenceArtifactId = evidenceArtifacts[idx] ?? evidenceArtifacts[0];
    const evidenceSummary = evidenceSummaries[idx] ?? evidenceSummaries[0];
    return {
      criterion,
      passed: true,
      ...(evidenceArtifactId ? { evidenceArtifactId } : {}),
      ...(evidenceSummary ? { evidenceSummary } : {}),
      ...(dispatchId ? { dispatchId } : {}),
      verifiedBy: "cli-user",
    };
  });

  const client = makeHostClient(false);
  try {
    const res = await client.completeTask({
      taskId,
      checks,
      ...(noChangesReason ? { noChangesReason } : {}),
      autoProcessMerge,
    });
    if (jsonOutput) {
      writeOut(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const lines = [
        `Task ${res.taskId}: status=${res.taskStatus} completed=${String(res.completed)}${res.integrationStage ? ` integration=${res.integrationStage}` : ""}${res.mergedCommit ? ` merged=${res.mergedCommit.slice(0, 12)}` : ""}`,
        ...(res.deliveryId ? [`  Delivery: ${res.deliveryId}`] : []),
        ...(res.reason ? [`  Reason:   ${res.reason}`] : []),
        ...(res.missingCriteria.length > 0 ? [`  Missing:  ${res.missingCriteria.join(", ")}`] : []),
        ...(res.failedCriteria.length > 0 ? [`  Failed:   ${res.failedCriteria.join(", ")}`] : []),
        ...(res.integration?.conflictFiles?.length ? [`  Conflicts:${res.integration.conflictFiles.join(", ")}`] : []),
        ...(res.integration?.nextAction ? [`  Next:     ${res.integration.nextAction}`] : []),
      ];
      writeOut(`${lines.join("\n")}\n`);
    }
    if (res.completed || res.integrationStage === "MERGE_PENDING" || res.integrationStage === "AWAITING_AUTH") {
      return 0;
    }
    return 1;
  } finally {
    await client.close();
  }
}

async function handleMerge(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  cwd: () => string,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const action = restArgs[0] ?? "status";
  const taskId = getFlag(parsed, "task") ?? (action === "cancel" || action === "retry" ? restArgs[1] : undefined);
  const runId = getFlag(parsed, "run");
  const wsFlag = getFlag(parsed, "workspace");
  const workspace = wsFlag ? path.resolve(wsFlag) : undefined;
  const targetBranch = getFlag(parsed, "target-branch");
  const reason = getFlag(parsed, "reason");

  if (action === "authorize" || action === "revoke") {
    const client = makeHostClient(true);
    try {
      const scopeRaw = getFlag(parsed, "scope") ?? getFlag(parsed, "merge-scope");
      const scope = scopeRaw === "task" || scopeRaw === "run" ? scopeRaw : undefined;
      const taskIds = getFlagAll(parsed, "merge-task");
      const authorizationId = getFlag(parsed, "authorization-id");
      const res = await client.mergeAuthorize({
        action: action === "authorize" ? "grant" : "revoke",
        ...(workspace ? { workspace } : action === "authorize" && !taskId ? { workspace: cwd() } : {}),
        ...(targetBranch ? { targetBranch } : {}),
        ...(scope ? { scope } : {}),
        ...(taskId ? { taskId } : {}),
        ...(taskIds.length > 0 ? { taskIds } : {}),
        ...(runId ? { runId } : {}),
        ...(authorizationId ? { authorizationId } : {}),
        ...(reason ? { reason } : {}),
        authorizedBy: "cli-user",
      });
      if (jsonOutput) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else if (action === "authorize" && res.authorization) {
        const a = res.authorization;
        writeOut(
          `Authorized auto-merge ${a.authorizationId}: target=${a.targetBranch} scope=${a.scope} run=${a.runId ?? "-"} tasks=[${a.allowedTaskIds.join(", ")}]\n`,
        );
      } else {
        writeOut(`Revoked ${res.revokedCount ?? 0} merge authorization(s).\n`);
      }
      return 0;
    } finally {
      await client.close();
    }
  }

  if (action !== "status" && action !== "process" && action !== "retry" && action !== "cancel") {
    writeErr("Usage: zimo merge status | authorize | revoke | process | retry | cancel [--task <id>] [--run <id>] [--workspace <dir>] [--target-branch <branch>] [--json]\n");
    return 2;
  }

  const client = makeHostClient(false);
  try {
    const res = await client.mergeManage({
      action,
      ...(taskId ? { taskId } : {}),
      ...(runId ? { runId } : {}),
      ...(workspace ? { workspace } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      ...(reason ? { reason } : {}),
      ...(parsed.booleans.has("retry-cleanup") ? { retryCleanup: true } : {}),
    });
    if (jsonOutput) {
      writeOut(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const list = res.processed ?? res.integrations ?? [];
      if (action === "cancel") {
        writeOut(
          `Merge cancel: cancelled=${String(res.cancelled)}${res.mergedCommit ? ` merged=${res.mergedCommit.slice(0, 12)}` : ""}${res.reason ? ` reason=${res.reason}` : ""}\n`,
        );
      } else if (list.length === 0) {
        writeOut("No merge queue entries.\n");
      } else {
        for (const item of list) {
          writeOut(
            `  ${item.taskId}  ${item.stage}  target=${item.targetBranch}${item.mergedCommit ? `  merged=${item.mergedCommit.slice(0, 12)}` : ""}  cleanup=${item.cleanupStatus}${item.failureReason ? `  reason=${item.failureReason}` : ""}${item.nextAction ? `  next="${item.nextAction}"` : ""}\n`,
          );
        }
      }
    }
    if (action === "retry" || action === "process") {
      const failed = (res.processed ?? []).some(
        (i) => i.stage === "BLOCKED" || i.stage === "REWORK",
      );
      return failed ? 1 : 0;
    }
    return 0;
  } finally {
    await client.close();
  }
}

async function handleWorktree(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  restArgs: readonly string[],
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const action = restArgs[0] ?? "list";
  const taskId = restArgs[1];
  if (action !== "list" && action !== "remove") {
    writeErr("Usage: zimo worktree list | remove <taskId> [--json]\n");
    return 2;
  }
  if (action === "remove" && !taskId) {
    writeErr("Usage: zimo worktree remove <taskId> [--json]\n");
    return 2;
  }
  const client = makeHostClient(false);
  try {
    const res = await client.worktreeManage({
      action,
      ...(taskId ? { taskId } : {}),
    });
    if (jsonOutput) {
      writeOut(`${JSON.stringify(res, null, 2)}\n`);
      return action === "remove" && res.removed === false ? 1 : 0;
    }
    if (action === "list") {
      const list = res.worktrees ?? [];
      if (list.length === 0) {
        writeOut("No managed worktrees.\n");
      } else {
        for (const wt of list) {
          writeOut(
            `  ${wt.taskId}  ${wt.branch}${wt.targetBranch ? ` -> ${wt.targetBranch}` : ""}  cleanup=${wt.cleanupStatus ?? "PENDING"}  ${wt.effectiveWorkspace ?? wt.path}${wt.cleanupError ? `  err=${wt.cleanupError}` : ""}\n`,
          );
        }
      }
      return 0;
    }
    writeOut(
      `Worktree ${taskId}: removed=${String(res.removed)} reason=${res.reason ?? "unknown"}${res.dirtyPaths?.length ? ` dirty=[${res.dirtyPaths.join(", ")}]` : ""}\n`,
    );
    return res.removed ? 0 : 1;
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
  const useWorktree = parsed.booleans.has("no-worktree")
    ? false
    : parsed.booleans.has("worktree")
      ? true
      : undefined;
  const targetBranch = getFlag(parsed, "target-branch");
  const includeBaselineDrafts = parsed.booleans.has("include-drafts") ? true : undefined;
  const dependsOn = getFlagAll(parsed, "depends-on");
  const queueOnConflict = parsed.booleans.has("queue-on-conflict") ? true : undefined;
  const priorityRaw = getFlag(parsed, "priority");
  const priority = priorityRaw !== undefined ? Number.parseInt(priorityRaw, 10) : undefined;
  const rawCandidate = getFlag(parsed, "candidate");
  const candidate = rawCandidate === undefined ? undefined : Number(rawCandidate);
  if (candidate !== undefined && (!Number.isSafeInteger(candidate) || candidate < 1)) {
    writeErr("Expected a positive --candidate number.\n");
    return 2;
  }
  const complexity = getFlag(parsed, "complexity");
  if (complexity !== undefined && complexity !== "simple" && complexity !== "complex") {
    writeErr("Expected --complexity simple|complex.\n");
    return 2;
  }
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
      const { runParallelDirectWorkflow } = await import("./direct-orchestrator.js");
      const result = await runParallelDirectWorkflow(client, {
        candidate,
        modelRoutes: loadedConfig.config.modelRoutes,
        complexity,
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
      'Usage: zimo run "<prompt>" --workspace <dir> [--no-plan] [--worker <name>] [--role <role>] [--complexity simple|complex] [--candidate <n>] [--prompt-file <path>] [--workflow <plan-then-code|single|parallel>] [--direct] [--json]\n',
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
      const { runDirectTask } = await import("./direct-orchestrator.js");
      const result = await runDirectTask(client, {
        candidate,
        modelRoutes: loadedConfig.config.modelRoutes,
        complexity,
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
        ...(useWorktree !== undefined ? { useWorktree } : {}),
        ...(targetBranch ? { targetBranch } : {}),
        ...(includeBaselineDrafts !== undefined ? { includeBaselineDrafts } : {}),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        ...(queueOnConflict !== undefined ? { queueOnConflict } : {}),
        ...(priority !== undefined && !Number.isNaN(priority) ? { priority } : {}),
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
      ...(candidate ? [`Requested model route candidate: ${candidate}`] : []),
      ...(complexity ? [`Developer complexity: ${complexity}`] : []),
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
    ...(result.target ? [`Target:   ${result.target.model} (${result.target.effort ?? "default"})`] : []),
    ...(result.workerUsed
      ? [`Worker:   ${result.workerUsed} (${result.roleUsed ?? "unknown"})`]
      : []),
  ];

  if (result.fallbackNotice) {
    lines.push(`Notice:   ${result.fallbackNotice}`);
  }
  if (result.worktreePath) {
    lines.push(
      `Worktree: ${result.worktreePath} (branch=${result.worktreeBranch ?? "n/a"}, target=${result.targetBranch ?? "n/a"}, base=${result.baseCommit?.slice(0, 12) ?? "n/a"})`,
    );
  }
  if (result.baseline?.warnings?.length) {
    for (const w of result.baseline.warnings) {
      lines.push(`Baseline: ${w}`);
    }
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
      `  - ${branch.id}: ${branch.status} (${branch.workerUsed ?? "none"}/${branch.roleUsed}${branch.target ? ` ${branch.target.model}@${branch.target.effort ?? "default"}` : ""}, ${branch.durationMs}ms, taskId=${branch.taskId || "none"}, dispatchId=${branch.dispatchId ?? "none"})`,
    );
    if (branch.error) {
      lines.push(`    error: ${branch.error}`);
    }
  }

  if (result.synthesis) {
    const s = result.synthesis;
    lines.push(
      "",
      `Synthesis: ${s.status} (${s.workerUsed ?? "none"}/${s.roleUsed}${s.target ? ` ${s.target.model}@${s.target.effort ?? "default"}` : ""}, ${s.durationMs}ms, taskId=${s.taskId || "none"}, dispatchId=${s.dispatchId ?? "none"})`,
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
  initialConfig: LoadedZimoConfig,
  parsed: ParsedArgs,
  deps: ZimoCliDependencies,
  env: NodeJS.ProcessEnv,
  cwd: () => string,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const workspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
  const startNew = parsed.booleans.has("new");
  const continueLatest = parsed.booleans.has("continue");
  if (continueLatest && (startNew || parsed.flags.has("session"))) {
    writeErr("--continue cannot be combined with --session or --new.\n");
    return 1;
  }
  const resumeSessionId = getFlag(parsed, "session")?.trim();
  const forcePlain = parsed.booleans.has("plain");
  const ccSwitchDbPath = getFlag(parsed, "ccswitch-db")?.trim();

  const stdinStream = (deps.stdin ?? process.stdin) as NodeJS.ReadableStream & {
    isTTY?: boolean;
  };
  const stdoutStream = (deps.stdout ?? process.stdout) as Pick<
    NodeJS.WriteStream,
    "write"
  > & { isTTY?: boolean };
  const isTty = Boolean(stdinStream.isTTY);
  const canUseTui = isTty && Boolean(stdoutStream.isTTY) && !forcePlain;

  let loadedConfig = initialConfig;
  let effectiveEnv = env;

  if (!loadedConfig.runner && canUseTui) {
    const promptRl = readline.createInterface({
      input: stdinStream,
      output: stdoutStream as NodeJS.WritableStream,
    });
    let answer = "";
    try {
      answer = (
        await promptRl.question(
          "未检测到已配置的模型，是否现在运行初始化向导（支持自动检测 CC Switch）？[Y/n]: ",
        )
      )
        .trim()
        .toLowerCase();
    } catch {
      answer = "n";
    } finally {
      promptRl.close();
    }
    if (answer === "" || answer === "y" || answer === "yes") {
      const { runInitWizard } = await import("./init-wizard.js");
      await runInitWizard({
        zimoHome: loadedConfig.zimoHome,
        defaultWorkspace: workspace,
        ...(ccSwitchDbPath ? { ccSwitchDbPath } : {}),
        env,
        stdin: stdinStream,
        stdout: stdoutStream,
        stderr: deps.stderr ?? process.stderr,
      });
      loadedConfig = loadZimoConfig({
        zimoHome: loadedConfig.zimoHome,
        env,
        extraAllowedWorkspaces: getFlagAll(parsed, "allowed-workspace"),
      });
      effectiveEnv = resolveEffectiveZimoEnv(
        loadedConfig.zimoHome,
        env,
      ).effectiveEnv;
    }
  }

  // Ensure the active workspace is authorized for this interactive session.
  const normalizedWsKey =
    process.platform === "win32" ? workspace.toLowerCase() : workspace;
  const hasWs = loadedConfig.allowedWorkspaces.some(
    (w) =>
      (process.platform === "win32" ? path.resolve(w).toLowerCase() : path.resolve(w)) ===
      normalizedWsKey,
  );
  const sessionConfig: LoadedZimoConfig = hasWs
    ? loadedConfig
    : {
        ...loadedConfig,
        allowedWorkspaces: [...loadedConfig.allowedWorkspaces, workspace],
      };

  const makeHostClient = createClientFactory(deps, sessionConfig, parsed);
  const client = makeHostClient(false);

  if (canUseTui && sessionConfig.runner) {
    try {
      return await runZimoTui({
        hostClient: client,
        makePrivilegedClient: () => makeHostClient(true),
        loadedConfig: sessionConfig,
        workspace,
        startNew,
        continueLatest,
        ...(resumeSessionId ? { conversationId: resumeSessionId } : {}),
        env: effectiveEnv,
        ...(ccSwitchDbPath ? { runnerOverrides: { ccSwitchDbPath } } : {}),
      });
    } finally {
      await client.close();
    }
  }

  let superagent: SuperagentRunner | null = null;
  let lastStreamEndedWithNewline = true;
  const shownL2Ids = new Set<number>();

  if (sessionConfig.runner) {
    superagent = new SuperagentRunner({
      hostClient: client,
      config: sessionConfig,
      zimoHome: sessionConfig.zimoHome,
      workspace,
      startNew,
      continueLatest,
      ...(resumeSessionId ? { conversationId: resumeSessionId } : {}),
      ...(ccSwitchDbPath ? { ccSwitchDbPath } : {}),
      env: effectiveEnv,
      onTextDelta: (delta) => {
        writeOut(delta);
        lastStreamEndedWithNewline = delta.endsWith("\n");
      },
      onL1Status: (message, activeWorkers) => {
        const suffix =
          activeWorkers.length > 0
            ? ` (active=${activeWorkers.length})`
            : "";
        writeErr(`[L1] ${message}${suffix}\n`);
      },
      onCompaction: (result) => {
        writeErr(
          `[L1] compacted ${result.compactedTurnCount} turns (${Math.round(result.fillRatioBefore * 100)}% -> ${Math.round(result.fillRatioAfter * 100)}%)\n`,
        );
      },
    });
    await superagent.init();
  }

  const rl = readline.createInterface({
    input: stdinStream,
    output: (deps.stdout ?? process.stdout) as NodeJS.WritableStream,
  });
  const lineIterator = isTty ? null : rl[Symbol.asyncIterator]();

  const bannerLines = [`Zimo 1-on-1 Superagent (workspace: ${workspace})`];
  if (superagent) {
    const conv = superagent.getConversation();
    const fill = superagent.getContextStatus();
    const r = sessionConfig.runner!;
    bannerLines.push(
      `  Session: ${conv.conversationId} (${superagent.resumed ? "resumed" : "new"})`,
      `  LLM:     ${r.provider}/${r.model}${r.effort ? ` (${r.effort})` : ""}${r.api ? ` [${r.api}]` : ""} ctx=${fill.contextWindow} fill=${Math.round(fill.fillRatio * 100)}%`,
      `  Tools:   ${superagent.getToolNames().length} (8 orchestration + 4 read-only memory recall + ${superagent.getExtensions().tools.length} ext) | skills=${superagent.getSkills().length}`,
    );
  } else {
    bannerLines.push(
      "  Runner LLM: not configured (run `zimo init` to configure; slash commands are still available).",
    );
  }
  bannerLines.push(
    "Plain REPL accepts new input after background dispatch. No live multi-worker panel or input queue during LLM streaming.",
    "Use /tasks and /inbox for updates, or launch the default TUI for live status and queued input.",
  );
  bannerLines.push("Type /help for slash commands, /quit to exit.");
  writeOut(`${bannerLines.join("\n")}\n`);

  const printPendingL2 = (): void => {
    if (!superagent) {
      return;
    }
    const pending = superagent.peekOutbox();
    for (const item of pending) {
      if (shownL2Ids.has(item.id)) {
        continue;
      }
      shownL2Ids.add(item.id);
      writeOut(`[L2] ${item.summary}\n`);
    }
  };

  try {
    while (true) {
      printPendingL2();

      let line: string;
      if (isTty) {
        try {
          line = await rl.question("zimo> ");
        } catch {
          break;
        }
      } else {
        writeOut("zimo> ");
        const next = await lineIterator!.next();
        if (next.done) {
          break;
        }
        line = next.value;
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
            "  /routes [category worker/model@effort ... | clear]  View or edit routing",
            "  /workers                     List local worker availability",
            "  /tasks [runId]               List recent tasks from Host SQLite",
            "  /status [taskId]             Query task status details",
            "  /inbox                       Show recent L2 outbox notifications",
            "  /usage                       Show ACP token & cost summary",
            "  /memory <query>              Search SQLite memory (L1/L2)",
            "  /context                     Show context fill vs 0.6E soft / 0.95E hard",
            "  /compact                     Compact older turns into a checkpoint now",
            "  /new [title]                 Start a fresh 1-on-1 conversation",
            "  /fork [title]                Fork current conversation into a new branch",
            "  /sessions [query]            List or search saved conversations",
            "  /resume <conversationId>     Switch to a saved conversation",
            "  /model [id]                  List or switch active LLM model",
            "  /skills                      List discovered SKILL.md skills",
            "  /skill:<name>                Activate a skill",
            "  /extensions                  List loaded extensions",
            "  /mcp                         List synced MCP servers",
            "  /plugins                     List synced CLI plugins",
            "  /prompt                      Show synced SYSTEM_PROMPT.md preview",
            "  /reload                      Reload skills and extensions",
            "  /brief                       Refresh and print L0 memory brief",
            "  /approve <approvalId> [msg]  Approve a frozen plan (privileged CLI)",
            "  /reject <approvalId> [msg]   Reject a frozen plan (privileged CLI)",
            "  /cancel <taskId>             Cancel a running task",
            "  /quit                        Exit chat",
          ].join("\n") + "\n",
        );
        continue;
      }

      if (trimmed === "/routes" || trimmed.startsWith("/routes ")) {
        const arg = trimmed.slice(7).trim();
        try {
          const summary = arg
            ? (superagent ? superagent.setModelRoute(arg) : editModelRoute(sessionConfig, arg))
            : formatModelRoutes(superagent ? { modelRoutes: superagent.getModelRoutes() } : sessionConfig.config).join("\n");
          writeOut((summary || "Using default worker routing.") + "\n");
        } catch (error) {
          writeErr(String(error) + "\n");
        }
        continue;
      }

      if (trimmed === "/workers") {
        try {
          const { workers } = await client.listWorkers();
          for (const line of formatModelRoutes(superagent ? { modelRoutes: superagent.getModelRoutes() } : sessionConfig.config, workers)) writeOut(line + "\n");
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

      if (trimmed === "/tasks" || trimmed.startsWith("/tasks ")) {
        const runId = trimmed.slice("/tasks".length).trim() || undefined;
        try {
          const res = await client.queryTask(runId ? { runId, limit: 20 } : { limit: 20 });
          const tasks = res.tasks ?? (res.task ? [res.task] : []);
          if (tasks.length === 0) {
            writeOut("No tasks recorded yet.\n");
          } else {
            for (const t of tasks) {
              writeOut(
                `  ${t.taskId}  status=${t.status.padEnd(12)} v${t.planVersion}  goal=${t.goal.slice(0, 64)}\n`,
              );
            }
          }
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (trimmed === "/inbox") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const items = superagent.attentionGate.listRecentOutbox(undefined, 20);
        if (items.length === 0) {
          writeOut("Inbox empty.\n");
        } else {
          for (const item of items) {
            writeOut(
              `  [${item.level}] ${item.delivered ? "read" : "new "}/${item.processed ? "done  " : "queued"} ${item.createdAt} ${item.summary}\n`,
            );
          }
        }
        continue;
      }

      if (trimmed === "/usage") {
        try {
          const summary = await client.usageSummary({ limit: 10 });
          writeOut(formatUsageSummaryTable(summary));
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (trimmed.startsWith("/memory ")) {
        const query = trimmed.slice("/memory ".length).trim();
        if (!query) {
          writeErr("Usage: /memory <query>\n");
          continue;
        }
        try {
          const res = await client.memorySearch({
            query,
            layer: "all",
            status: "active",
            workspace,
            limit: 8,
          });
          if (res.hits.length === 0) {
            writeOut("No memory hits.\n");
          } else {
            for (const h of res.hits) {
              writeOut(`  [${h.layer}] ${h.id} ${h.title}: ${h.snippet}\n`);
            }
          }
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (trimmed === "/context") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const conv = superagent.getConversation();
        const fill = superagent.getContextStatus();
        const activeCount = superagent.store.getActiveTurns(conv.conversationId).length;
        const totalCount = superagent.store.getAllTurns(conv.conversationId, 2000).length;
        writeOut(
          [
            `Session: ${conv.conversationId}`,
            `  Turns:   ${activeCount} active / ${totalCount} stored in SQLite`,
            `  Tokens:  ~${fill.usedTokens} / ${fill.contextWindow} (${Math.round(fill.fillRatio * 100)}%)`,
            `  Gates:   soft=${Math.round(SOFT_COMPACT_RATIO * 100)}% (0.6E), hard=${Math.round(HARD_GUARD_RATIO * 100)}% (0.95E)`,
            `  Checkpoint: ${conv.summaryCheckpoint ? "present" : "none"}`,
          ].join("\n") + "\n",
        );
        continue;
      }

      if (trimmed === "/compact") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const res = superagent.forceCompact();
        if (res.compacted) {
          writeOut(
            `Compacted ${res.compactedTurnCount} turns (${res.remainingTurnCount} active kept; fill ${Math.round(res.fillRatioBefore * 100)}% -> ${Math.round(res.fillRatioAfter * 100)}%).\n`,
          );
        } else {
          writeOut(
            `Nothing to compact (${res.remainingTurnCount} active turns, fill ${Math.round(res.fillRatioBefore * 100)}%).\n`,
          );
        }
        continue;
      }

      if (trimmed === "/new" || trimmed.startsWith("/new ")) {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const title = trimmed.slice("/new".length).trim() || undefined;
        const conv = superagent.startNewConversation(title);
        writeOut(`Started new 1-on-1 conversation: ${conv.conversationId}\n`);
        continue;
      }

      if (trimmed === "/fork" || trimmed.startsWith("/fork ")) {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const title = trimmed.slice("/fork".length).trim() || undefined;
        const conv = superagent.forkConversation(title ? { title } : undefined);
        writeOut(`Forked conversation: ${conv.conversationId} (from ${conv.parentConversationId})\n`);
        continue;
      }

      if (trimmed === "/model" || trimmed.startsWith("/model ")) {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const target = trimmed.slice("/model".length).trim();
        if (!target) {
          const models = superagent.listModels();
          for (const m of models) {
            writeOut(`  ${m.id}  ${m.label}  key=${m.apiKeyConfigured ? "ok" : "missing"}\n`);
          }
        } else {
          try {
            const switched = await superagent.switchModel(target, { persist: true });
            writeOut(`Switched model to ${switched.provider}/${switched.model} (ctx=${switched.contextWindow})\n`);
          } catch (err) {
            writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
        continue;
      }

      if (trimmed === "/skills") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const skills = superagent.getSkills();
        if (skills.length === 0) {
          writeOut("No skills discovered.\n");
        } else {
          for (const s of skills) {
            writeOut(`  ${s.name} [${s.source}]: ${s.description}\n`);
          }
        }
        continue;
      }

      if (trimmed.startsWith("/skill:")) {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const name = trimmed.slice("/skill:".length).trim().split(/\s+/)[0] ?? "";
        const skill = superagent.activateSkill(name);
        writeOut(skill ? `Activated skill: ${skill.name}\n` : `Skill not found: ${name}\n`);
        continue;
      }

      if (trimmed === "/extensions") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const ext = superagent.getExtensions();
        writeOut(`Extensions: ${ext.extensions.length} (errors: ${ext.errors.length})\n`);
        for (const e of ext.extensions) {
          writeOut(`  ${e.name} [${e.source}] cmds=[${e.commands.join(",")}] tools=[${e.tools.join(",")}]\n`);
        }
        for (const er of ext.errors) {
          writeErr(`  ! ${er.filePath}: ${er.error}\n`);
        }
        continue;
      }

      if (trimmed === "/mcp") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const servers = superagent.getMcpServers();
        if (servers.length === 0) {
          writeOut("No synced MCP servers.\n");
        } else {
          for (const s of servers) {
            writeOut(`  ${s.name} [${s.transport}] src=${s.source}\n`);
          }
        }
        continue;
      }

      if (trimmed === "/plugins") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const plugins = superagent.getSyncedPlugins();
        if (plugins.length === 0) {
          writeOut("No synced plugins.\n");
        } else {
          for (const p of plugins) {
            writeOut(`  ${p.name} [${p.source}] enabled=${String(p.enabled)}\n`);
          }
        }
        continue;
      }

      if (trimmed === "/prompt") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const p = superagent.getUserSystemPrompt();
        writeOut(p ? `${p}\n` : "No synced SYSTEM_PROMPT.md configured.\n");
        continue;
      }

      if (trimmed === "/reload") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const stats = await superagent.reload();
        writeOut(`Reloaded: ${stats.skills} skills, ${stats.extensions} extensions, ${stats.errors} errors\n`);
        continue;
      }

      if (trimmed === "/brief") {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const brief = await superagent.refreshMemoryBrief();
        writeOut(brief ? `${brief}\n` : "No L0 memory brief yet.\n");
        continue;
      }

      if (/^\/sessions(?:\s|$)/.test(trimmed)) {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const currentId = superagent.getConversation().conversationId;
        const query = trimmed.slice("/sessions".length).trim();
        const sessions = superagent.listConversations(20, query);
        if (query && !sessions.length) writeOut("No matching conversations in this workspace.\n");
        for (const s of sessions) {
          writeOut(
            `  ${s.conversationId}${s.conversationId === currentId ? " *active*" : ""} updated=${s.updatedAt} title=${s.title ?? "(untitled)"}\n`,
          );
        }
        continue;
      }

      if (trimmed.startsWith("/resume ")) {
        if (!superagent) {
          writeErr("Superagent session not active (configure Runner LLM first).\n");
          continue;
        }
        const targetId = trimmed.slice("/resume ".length).trim();
        if (!targetId) {
          writeErr("Usage: /resume <conversationId>\n");
          continue;
        }
        try {
          const conv = superagent.resumeConversation(targetId);
          writeOut(`Resumed conversation: ${conv.conversationId}\n`);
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
          const outcome = superagent
            ? await superagent.handleApprovalDecision({
                approvalId,
                taskId: res.taskId,
                planVersion: res.planVersion,
                decision: res.status === "APPROVED" ? "APPROVED" : "REJECTED",
                autoContinue: false,
                comment,
              })
            : null;
          writeOut(
            `Approval ${res.approvalId}: ${res.status} (task ${res.taskId} -> ${res.taskStatus}${outcome ? `, effect=${outcome.effect}` : ""})\n`,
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
          if (res.cancelled || res.status === "CANCELLED") {
            superagent?.markTaskCancelled(taskId);
          }
          writeOut(
            `Cancel ${res.taskId}: cancelled=${String(res.cancelled)}, status=${res.status}\n`,
          );
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        continue;
      }

      if (!superagent) {
        writeErr(
          "Runner LLM is not configured. Run `zimo init --from-ccswitch --overwrite`, set ZIMO_LLM_PROVIDER + ZIMO_LLM_MODEL, or use slash commands / `zimo run --direct`.\n",
        );
        continue;
      }

      try {
        const result = await superagent.sendMessage(trimmed);
        if (result.streamed) {
          if (!lastStreamEndedWithNewline) {
            writeOut("\n");
          }
        } else if (result.finalText) {
          writeOut(`${result.finalText}\n`);
        }
        if (result.waitingForApproval) {
          const a = result.waitingForApproval;
          writeOut(
            `[L2 WAITING_USER] approvalId=${a.approvalId} planVersion=v${a.planVersion} planPath=${a.planPath}\nUse /approve ${a.approvalId} or /reject ${a.approvalId}.\n`,
          );
        }
      } catch (err) {
        writeErr(`Runner error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  } finally {
    rl.close();
    superagent?.close();
    await client.close();
  }

  return 0;
}

const WORKER_DASHBOARD_META: Record<
  WorkerName,
  { runtime: "antigravity" | "codex" | "claude" | "grok"; port: number; rollup: string }
> = {
  agy: { runtime: "antigravity", port: 24847, rollup: "antigravity-rollup" },
  codex: { runtime: "codex", port: 24843, rollup: "collect" },
  claude: { runtime: "claude", port: 24842, rollup: "collect" },
  grok: { runtime: "grok", port: 24848, rollup: "grok-rollup" },
};

function expandHomeCli(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveTokenOptimizerMeasurePath(repoDir: string): string | null {
  for (const candidate of [
    path.join(repoDir, "skills", "token-optimizer", "scripts", "measure.py"),
    path.join(repoDir, "scripts", "measure.py"),
  ]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function locateTokenOptimizerForCli(
  loadedConfig: LoadedZimoConfig,
  env: NodeJS.ProcessEnv,
): string | null {
  const candidates: string[] = [];
  if (loadedConfig.config.tokenOptimizer?.repoDir) {
    candidates.push(path.resolve(expandHomeCli(loadedConfig.config.tokenOptimizer.repoDir)));
  }
  if (env["TOKEN_OPTIMIZER_DIR"]?.trim()) {
    candidates.push(path.resolve(expandHomeCli(env["TOKEN_OPTIMIZER_DIR"])));
  }
  candidates.push(path.join(loadedConfig.zimoHome, "tools", "token-optimizer"));
  candidates.push(path.join(os.homedir(), ".claude", "token-optimizer"));
  candidates.push(path.join(os.homedir(), ".claude", "skills", "token-optimizer"));

  for (const candidate of candidates) {
    if (resolveTokenOptimizerMeasurePath(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isUsablePythonCli(binPath: string): boolean {
  if (binPath.replace(/\//g, "\\").toLowerCase().includes("\\windowsapps\\python")) {
    return false;
  }
  try {
    const out = execFileSync(binPath, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 3_000,
    });
    return /Python 3\./i.test(out);
  } catch {
    return false;
  }
}

function locatePythonForCli(
  loadedConfig: LoadedZimoConfig,
  env: NodeJS.ProcessEnv,
): string | null {
  for (const direct of [
    loadedConfig.config.tokenOptimizer?.pythonPath,
    env["TOKEN_OPTIMIZER_PYTHON"]?.trim(),
  ]) {
    if (direct && isUsablePythonCli(direct)) {
      return direct;
    }
  }
  const locator = process.platform === "win32" ? "where.exe" : "which";
  for (const name of ["python", "python3"]) {
    try {
      const raw = execFileSync(locator, [name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 3_000,
      });
      for (const line of raw.split(/\r?\n/)) {
        const match = line.trim();
        if (match && fs.existsSync(match) && isUsablePythonCli(match)) {
          return match;
        }
      }
    } catch {
      // Try next name.
    }
  }
  return null;
}

function detectTokenOptimizerEngineForCli(
  loadedConfig: LoadedZimoConfig,
  env: NodeJS.ProcessEnv,
): TokenOptimizerEngineStatus {
  const enabled = loadedConfig.config.tokenOptimizer?.enabled !== false;
  const repoDir = enabled ? locateTokenOptimizerForCli(loadedConfig, env) : null;
  const pythonPath = enabled ? locatePythonForCli(loadedConfig, env) : null;
  if (!enabled) {
    return { available: false, enabled: false, repoDir: null, pythonPath: null, reason: "disabled" };
  }
  if (!repoDir) {
    return {
      available: false,
      enabled: true,
      repoDir: null,
      pythonPath,
      reason: "token-optimizer repo not found (expected ~/.zimo/tools/token-optimizer or TOKEN_OPTIMIZER_DIR)",
    };
  }
  if (!pythonPath) {
    return {
      available: false,
      enabled: true,
      repoDir,
      pythonPath: null,
      reason: "Python 3 executable not found (set TOKEN_OPTIMIZER_PYTHON)",
    };
  }
  return { available: true, enabled: true, repoDir, pythonPath, reason: null };
}

function hasAntigravityConsentCli(env: NodeJS.ProcessEnv): boolean {
  const home = env["TOKEN_OPTIMIZER_ANTIGRAVITY_HOME"]?.trim()
    ? path.resolve(expandHomeCli(env["TOKEN_OPTIMIZER_ANTIGRAVITY_HOME"]))
    : path.join(os.homedir(), ".gemini");
  const cfgPath = path.join(home, "token-optimizer", "config.json");
  if (!fs.existsSync(cfgPath)) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    return Boolean(parsed["antigravity_consent"] && parsed["enterprise_consent_shown"] !== false);
  } catch {
    return false;
  }
}

function isPortReachable(port: number, host = "127.0.0.1", timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    }
  } catch {
    // Non-fatal.
  }
}

function formatNumOrDash(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return value.toLocaleString("en-US");
}

function formatUsdOrDash(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return `$${value.toFixed(4)}`;
}

function formatPctOrDash(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return `${(value * 100).toFixed(1)}%`;
}

function formatUsageSummaryTable(res: UsageSummaryResult): string {
  const lines: string[] = [
    "Zimo ACP Usage & Cost Summary",
    `  Generated:         ${res.generatedAt}`,
    `  Token Optimizer:   ${
      res.engine.available
        ? `OK (${res.engine.repoDir})`
        : `${res.engine.enabled ? "UNAVAILABLE" : "DISABLED"} (${res.engine.reason ?? "n/a"})`
    }`,
    `  Backfilled:        ${res.backfilledCount}`,
    "",
    `Totals: executions=${res.totals.executions} (ok=${res.totals.succeeded}, fail=${res.totals.failed}, cancel=${res.totals.cancelled}) | activeMs=${res.totals.activeMs}`,
    `  Tokens:  in=${formatNumOrDash(res.totals.inputTokens)}  out=${formatNumOrDash(res.totals.outputTokens)}  cacheRead=${formatNumOrDash(res.totals.cacheReadTokens)}  reasoning=${formatNumOrDash(res.totals.reasoningTokens)}  cacheHit=${formatPctOrDash(res.totals.cacheHitRate)}`,
    `  Cost:    total=${formatUsdOrDash(res.totals.costUsd)} (measured=${formatUsdOrDash(res.totals.measuredCostUsd)}, est=${formatUsdOrDash(res.totals.estimatedCostUsd)}) | coverage=${res.totals.withCost}/${res.totals.executions}`,
    `  Quality: avg=${res.totals.avgQualityScore !== null ? res.totals.avgQualityScore.toFixed(1) : "-"} (${res.totals.withQuality}/${res.totals.executions} scored)`,
    "",
    "By ACP Worker:",
  ];

  for (const w of res.byWorker) {
    const costLabel =
      w.costUsd === null
        ? "-"
        : `${formatUsdOrDash(w.costUsd)}${w.withEstimatedCost > 0 && w.withMeasuredCost === 0 ? " (est)" : w.withEstimatedCost > 0 ? " (mix)" : ""}`;
    const qualityLabel =
      w.avgQualityScore !== null
        ? `${w.avgQualityScore.toFixed(1)}${w.latestGrade ? ` (${w.latestGrade})` : ""}`
        : "-";
    lines.push(
      `  - ${w.worker.padEnd(7)} runs=${String(w.executions).padEnd(3)} in=${formatNumOrDash(w.inputTokens).padEnd(9)} out=${formatNumOrDash(w.outputTokens).padEnd(7)} cacheR=${formatNumOrDash(w.cacheReadTokens).padEnd(9)} hit=${formatPctOrDash(w.cacheHitRate).padEnd(6)} cost=${costLabel.padEnd(14)} q=${qualityLabel.padEnd(9)} port=:${w.dashboardPort}${w.models.length > 0 ? ` models=[${w.models.join(", ")}]` : ""}`,
    );
  }

  if (res.recentExecutions.length > 0) {
    lines.push("", "Recent Executions (up to 15):");
    for (const item of res.recentExecutions.slice(0, 15)) {
      const u = item.usage;
      const costStr =
        u?.costUsd != null
          ? `${formatUsdOrDash(u.costUsd)}${u.costEstimated ? " est" : ""}`
          : "-";
      const qStr =
        u?.qualityScore != null
          ? `${u.qualityScore.toFixed(1)}${u.qualityGrade ? `/${u.qualityGrade}` : ""}`
          : "-";
      lines.push(
        `  - ${item.dispatchId.slice(0, 14)} ${item.worker.padEnd(6)} ${item.transport.padEnd(10)} ${item.status.padEnd(9)} in=${formatNumOrDash(u?.inputTokens).padEnd(8)} out=${formatNumOrDash(u?.outputTokens).padEnd(6)} cacheR=${formatNumOrDash(u?.cacheReadTokens).padEnd(8)} cost=${costStr.padEnd(12)} q=${qStr.padEnd(7)} ms=${item.durationMs ?? "-"} model=${item.model ?? "-"}${item.target ? ` requested=${item.target.model}@${item.target.effort ?? "default"}` : ""}`.trimEnd(),
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

async function handleUsageDashboard(
  loadedConfig: LoadedZimoConfig,
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const rawWorker = getFlag(parsed, "worker") ?? "claude";
  const workerParsed = WorkerNameSchema.safeParse(rawWorker);
  if (!workerParsed.success) {
    writeErr(`Invalid --worker "${rawWorker}". Use agy, codex, claude, or grok.\n`);
    return 2;
  }
  const worker = workerParsed.data;
  const meta = WORKER_DASHBOARD_META[worker];
  const url = `http://127.0.0.1:${meta.port}/token-optimizer`;
  const noOpen = parsed.booleans.has("no-open");
  const grantConsent = parsed.booleans.has("grant-consent");

  if (await isPortReachable(meta.port)) {
    if (!noOpen) openUrlInBrowser(url);
    const payload = {
      ok: true,
      worker,
      runtime: meta.runtime,
      port: meta.port,
      url,
      alreadyRunning: true,
      started: false,
      requiresConsent: false,
      message: `Dashboard for ${worker} (${meta.runtime}) is already running at ${url}`,
    };
    writeOut(jsonOutput ? `${JSON.stringify(payload, null, 2)}\n` : `${payload.message}\n`);
    return 0;
  }

  const engine = detectTokenOptimizerEngineForCli(loadedConfig, env);
  if (!engine.available || !engine.repoDir || !engine.pythonPath) {
    const payload = {
      ok: false,
      worker,
      runtime: meta.runtime,
      port: meta.port,
      url,
      alreadyRunning: false,
      started: false,
      requiresConsent: false,
      message: engine.reason ?? "token-optimizer engine unavailable",
    };
    if (jsonOutput) writeOut(`${JSON.stringify(payload, null, 2)}\n`);
    else writeErr(`${payload.message}\n`);
    return 1;
  }

  const measurePath = resolveTokenOptimizerMeasurePath(engine.repoDir)!;
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    TOKEN_OPTIMIZER_RUNTIME: meta.runtime,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
  };

  if (worker === "agy" && !hasAntigravityConsentCli(env)) {
    if (!grantConsent) {
      const payload = {
        ok: false,
        worker,
        runtime: meta.runtime,
        port: meta.port,
        url,
        alreadyRunning: false,
        started: false,
        requiresConsent: true,
        message:
          "Antigravity native dashboard rollup requires R20 consent in ~/.gemini/token-optimizer/config.json. Re-run with --grant-consent to grant it (no global CLI hooks will be installed).",
      };
      if (jsonOutput) writeOut(`${JSON.stringify(payload, null, 2)}\n`);
      else writeErr(`${payload.message}\n`);
      return 1;
    }
    try {
      execFileSync(engine.pythonPath, [measurePath, "consent", "--grant"], {
        env: childEnv,
        stdio: "ignore",
        windowsHide: true,
        timeout: 15_000,
      });
    } catch (err) {
      const msg = `Failed to grant Antigravity consent: ${err instanceof Error ? err.message : String(err)}`;
      if (jsonOutput) writeOut(`${JSON.stringify({ ok: false, worker, runtime: meta.runtime, port: meta.port, url, message: msg }, null, 2)}\n`);
      else writeErr(`${msg}\n`);
      return 1;
    }
  }

  // Run non-fatal rollup so dashboard shows fresh local session data.
  try {
    execFileSync(engine.pythonPath, [measurePath, meta.rollup, "--quiet"], {
      env: childEnv,
      stdio: "ignore",
      windowsHide: true,
      timeout: 60_000,
    });
  } catch {
    // Non-fatal: dashboard can still render existing history.
  }

  const proc = spawn(
    engine.pythonPath,
    [measurePath, "dashboard", "--serve", "--port", String(meta.port), "--host", "127.0.0.1"],
    {
      env: childEnv,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  proc.unref();

  let live = false;
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    if (await isPortReachable(meta.port)) {
      live = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  if (live && !noOpen) {
    openUrlInBrowser(url);
  }

  const payload = {
    ok: live,
    worker,
    runtime: meta.runtime,
    port: meta.port,
    url,
    alreadyRunning: false,
    started: live,
    requiresConsent: false,
    message: live
      ? `Started ${worker} (${meta.runtime}) token-optimizer dashboard at ${url}`
      : `Spawned ${worker} (${meta.runtime}) dashboard process, but port ${meta.port} did not become reachable within 6s.`,
  };
  if (jsonOutput) writeOut(`${JSON.stringify(payload, null, 2)}\n`);
  else writeOut(`${payload.message}\n`);
  return live ? 0 : 1;
}

async function handleUsage(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  loadedConfig: LoadedZimoConfig,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  jsonOutput: boolean,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  if (restArgs[0] === "dashboard") {
    return await handleUsageDashboard(
      loadedConfig,
      parsed,
      env,
      jsonOutput,
      writeOut,
      writeErr,
    );
  }

  const rawWorker = getFlag(parsed, "worker");
  let worker: WorkerName | undefined;
  if (rawWorker) {
    const wp = WorkerNameSchema.safeParse(rawWorker);
    if (!wp.success) {
      writeErr(`Invalid --worker "${rawWorker}". Use agy, codex, claude, or grok.\n`);
      return 2;
    }
    worker = wp.data;
  }

  const runId = getFlag(parsed, "run");
  const taskId = getFlag(parsed, "task");
  const rawDays = getFlag(parsed, "days");
  const sinceDays = rawDays ? Number.parseInt(rawDays, 10) : undefined;
  if (rawDays !== undefined && (!Number.isInteger(sinceDays) || sinceDays! < 1 || sinceDays! > 365)) {
    writeErr(`Invalid --days "${rawDays}". Must be an integer between 1 and 365.\n`);
    return 2;
  }
  const rawLimit = getFlag(parsed, "limit");
  const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
  if (rawLimit !== undefined && (!Number.isInteger(limit) || limit! < 1 || limit! > 500)) {
    writeErr(`Invalid --limit "${rawLimit}". Must be an integer between 1 and 500.\n`);
    return 2;
  }
  const backfill = parsed.booleans.has("backfill");

  const client = makeHostClient(false);
  try {
    const summary = await client.usageSummary({
      ...(worker ? { worker } : {}),
      ...(runId ? { runId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(sinceDays !== undefined ? { sinceDays } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(backfill ? { backfill: true } : {}),
    });
    if (jsonOutput) {
      writeOut(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      writeOut(formatUsageSummaryTable(summary));
    }
    return 0;
  } finally {
    await client.close();
  }
}

function summarizeChannelsForCli(
  loadedConfig: LoadedZimoConfig,
  env: NodeJS.ProcessEnv,
): {
  platforms: Array<{
    platform: ChannelPlatform;
    enabled: boolean;
    secretsConfigured: boolean;
    allowGroupChats: boolean;
    activeBindings: number;
  }>;
  activeBindings: number;
  recentAuditCount: number;
} {
  const cfg = loadedConfig.config.channels;
  const tgCfg = cfg?.telegram;
  const dtCfg = cfg?.dingtalk;
  const qqCfg = cfg?.qq;

  const counts = new Map<ChannelPlatform, number>([
    ["telegram", 0],
    ["dingtalk", 0],
    ["qq", 0],
  ]);
  let recentAuditCount = 0;
  const dbPath = resolveChannelsDbPath(loadedConfig.zimoHome);
  if (fs.existsSync(dbPath)) {
    const store = new ChannelStore(dbPath);
    try {
      for (const b of store.listBindings({ includeRevoked: false })) {
        counts.set(b.platform, (counts.get(b.platform) ?? 0) + 1);
      }
      recentAuditCount = store.listAudit(50).length;
    } finally {
      store.close();
    }
  }

  const platforms = [
    {
      platform: "telegram" as const,
      enabled: tgCfg?.enabled === true,
      secretsConfigured: Boolean(
        env[tgCfg?.botTokenEnv ?? "ZIMO_TELEGRAM_BOT_TOKEN"]?.trim(),
      ),
      allowGroupChats: tgCfg?.allowGroupChats === true,
      activeBindings: counts.get("telegram") ?? 0,
    },
    {
      platform: "dingtalk" as const,
      enabled: dtCfg?.enabled === true,
      secretsConfigured: Boolean(
        env[dtCfg?.clientIdEnv ?? "ZIMO_DINGTALK_CLIENT_ID"]?.trim() &&
          env[dtCfg?.clientSecretEnv ?? "ZIMO_DINGTALK_CLIENT_SECRET"]?.trim(),
      ),
      allowGroupChats: dtCfg?.allowGroupChats === true,
      activeBindings: counts.get("dingtalk") ?? 0,
    },
    {
      platform: "qq" as const,
      enabled: qqCfg?.enabled === true,
      secretsConfigured: Boolean(
        env[qqCfg?.appIdEnv ?? "ZIMO_QQ_APP_ID"]?.trim() &&
          env[qqCfg?.clientSecretEnv ?? "ZIMO_QQ_CLIENT_SECRET"]?.trim(),
      ),
      allowGroupChats: qqCfg?.allowGroupChats === true,
      activeBindings: counts.get("qq") ?? 0,
    },
  ];
  const activeBindings = platforms.reduce((n, p) => n + p.activeBindings, 0);
  return { platforms, activeBindings, recentAuditCount };
}

function parseChannelPlatformArg(raw: string | undefined): ChannelPlatform | null {
  const res = ChannelPlatformSchema.safeParse(raw?.trim().toLowerCase());
  return res.success ? res.data : null;
}

async function handleChannel(
  makeHostClient: (privilegedCli: boolean) => HostRpcClient,
  loadedConfig: LoadedZimoConfig,
  env: NodeJS.ProcessEnv,
  restArgs: readonly string[],
  parsed: ParsedArgs,
  jsonOutput: boolean,
  cwd: () => string,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): Promise<number> {
  const sub = restArgs[0] ?? "status";

  if (sub === "status") {
    const summary = summarizeChannelsForCli(loadedConfig, env);
    if (jsonOutput) {
      writeOut(`${JSON.stringify(summary, null, 2)}\n`);
      return 0;
    }
    writeOut("Zimo Channel Gateway Status\n");
    for (const p of summary.platforms) {
      writeOut(
        `  - ${p.platform.padEnd(9)} enabled=${String(p.enabled).padEnd(5)} secrets=${String(p.secretsConfigured).padEnd(5)} groups=${String(p.allowGroupChats).padEnd(5)} bindings=${p.activeBindings}\n`,
      );
    }
    writeOut(`  Audit entries (last 50): ${summary.recentAuditCount}\n`);
    return 0;
  }

  const dbPath = resolveChannelsDbPath(loadedConfig.zimoHome);
  const store = new ChannelStore(dbPath);
  try {
    if (sub === "pair") {
      const platform = parseChannelPlatformArg(restArgs[1]);
      if (!platform) {
        writeErr("Usage: zimo channel pair <telegram|dingtalk|qq> [--workspace <dir>] [--conversation <id>] [--label <name>] [--ttl <sec>] [--json]\n");
        return 2;
      }
      const workspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
      const conversationId = getFlag(parsed, "conversation")?.trim() || null;
      const label = getFlag(parsed, "label")?.trim() || null;
      const ttlRaw = getFlag(parsed, "ttl");
      const ttlSec = ttlRaw ? Number(ttlRaw) : 600;
      if (!Number.isFinite(ttlSec) || ttlSec < 30 || ttlSec > 3600) {
        writeErr(`Invalid --ttl "${ttlRaw}". Expected 30..3600 seconds.\n`);
        return 2;
      }
      const pairing = store.createPairingCode({
        platform,
        workspace,
        conversationId,
        label,
        ttlSec,
      });
      if (jsonOutput) {
        writeOut(`${JSON.stringify(pairing, null, 2)}\n`);
      } else {
        writeOut(
          `Pairing code (${platform}): ${pairing.code}\n  Workspace: ${pairing.workspace}\n  Expires:   ${pairing.expiresAt}\n  Send \`/bind ${pairing.code}\` from your private ${platform} chat.\n`,
        );
      }
      return 0;
    }

    if (sub === "bind") {
      const platform = parseChannelPlatformArg(restArgs[1]);
      const externalUserId = restArgs[2]?.trim();
      if (!platform || !externalUserId) {
        writeErr("Usage: zimo channel bind <telegram|dingtalk|qq> <externalUserId> [--chat-id <id>] [--workspace <dir>] [--conversation <id>] [--label <name>] [--json]\n");
        return 2;
      }
      const externalChatId = getFlag(parsed, "chat-id")?.trim() || externalUserId;
      const workspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
      const conversationId =
        getFlag(parsed, "conversation")?.trim() || `conv_channel_${platform}`;
      const label = getFlag(parsed, "label")?.trim() || null;
      const binding = store.bindDirect({
        platform,
        externalUserId,
        externalChatId,
        conversationId,
        workspace,
        label,
      });
      if (jsonOutput) {
        writeOut(`${JSON.stringify(binding, null, 2)}\n`);
      } else {
        writeOut(`Bound ${binding.bindingId}: ${platform}:${externalUserId} -> ${conversationId}\n`);
      }
      return 0;
    }

    if (sub === "list") {
      const includeRevoked = parsed.booleans.has("all");
      const bindings = store.listBindings({ includeRevoked });
      if (jsonOutput) {
        writeOut(`${JSON.stringify({ bindings }, null, 2)}\n`);
      } else if (bindings.length === 0) {
        writeOut("No channel bindings.\n");
      } else {
        for (const b of bindings) {
          writeOut(
            `  ${b.bindingId} [${b.status}] ${b.platform}:${b.externalUserId} -> ${b.conversationId}${b.label ? ` (${b.label})` : ""}\n`,
          );
        }
      }
      return 0;
    }

    if (sub === "revoke") {
      const bindingId = restArgs[1]?.trim();
      if (!bindingId) {
        writeErr("Usage: zimo channel revoke <bindingId> [--json]\n");
        return 2;
      }
      const revoked = store.revokeBinding(bindingId);
      if (jsonOutput) {
        writeOut(`${JSON.stringify({ bindingId, revoked }, null, 2)}\n`);
      } else {
        writeOut(`Revoke ${bindingId}: revoked=${String(revoked)}\n`);
      }
      return revoked ? 0 : 1;
    }

    if (sub === "start") {
      const { ChannelGateway, TelegramChannelAdapter, DingTalkChannelAdapter, QqChannelAdapter } =
        await import("../channels/index.js");
      const platformFilter = getFlag(parsed, "platform")
        ? parseChannelPlatformArg(getFlag(parsed, "platform"))
        : null;
      if (getFlag(parsed, "platform") && !platformFilter) {
        writeErr(`Invalid --platform "${getFlag(parsed, "platform")}". Use telegram, dingtalk, or qq.\n`);
        return 2;
      }
      const workspace = path.resolve(getFlag(parsed, "workspace") ?? cwd());
      const cfg = loadedConfig.config.channels;
      const adapters: ChannelAdapter[] = [];
      const allowGroup: Partial<Record<ChannelPlatform, boolean>> = {};

      if (
        cfg?.telegram?.enabled &&
        (!platformFilter || platformFilter === "telegram")
      ) {
        const token = env[cfg.telegram.botTokenEnv]?.trim();
        if (!token) {
          writeErr(`Missing env var ${cfg.telegram.botTokenEnv} for Telegram.\n`);
          return 2;
        }
        allowGroup.telegram = cfg.telegram.allowGroupChats;
        adapters.push(
          new TelegramChannelAdapter({
            botToken: token,
            ...(cfg.telegram.apiBaseUrl ? { apiBaseUrl: cfg.telegram.apiBaseUrl } : {}),
            pollTimeoutSec: cfg.telegram.pollTimeoutSec,
          }),
        );
      }
      if (
        cfg?.dingtalk?.enabled &&
        (!platformFilter || platformFilter === "dingtalk")
      ) {
        const clientId = env[cfg.dingtalk.clientIdEnv]?.trim();
        const clientSecret = env[cfg.dingtalk.clientSecretEnv]?.trim();
        if (!clientId || !clientSecret) {
          writeErr(`Missing ${cfg.dingtalk.clientIdEnv} / ${cfg.dingtalk.clientSecretEnv} for DingTalk.\n`);
          return 2;
        }
        allowGroup.dingtalk = cfg.dingtalk.allowGroupChats;
        adapters.push(
          new DingTalkChannelAdapter({
            clientId,
            clientSecret,
            ...(cfg.dingtalk.openApiBaseUrl
              ? { openApiBaseUrl: cfg.dingtalk.openApiBaseUrl }
              : {}),
          }),
        );
      }
      if (cfg?.qq?.enabled && (!platformFilter || platformFilter === "qq")) {
        const appId = env[cfg.qq.appIdEnv]?.trim();
        const clientSecret = env[cfg.qq.clientSecretEnv]?.trim();
        if (!appId || !clientSecret) {
          writeErr(`Missing ${cfg.qq.appIdEnv} / ${cfg.qq.clientSecretEnv} for QQ Bot.\n`);
          return 2;
        }
        allowGroup.qq = cfg.qq.allowGroupChats;
        adapters.push(
          new QqChannelAdapter({
            appId,
            clientSecret,
            sandbox: cfg.qq.sandbox,
            ...(cfg.qq.apiBaseUrl ? { apiBaseUrl: cfg.qq.apiBaseUrl } : {}),
            ...(cfg.qq.tokenUrl ? { tokenUrl: cfg.qq.tokenUrl } : {}),
          }),
        );
      }

      if (adapters.length === 0) {
        writeErr("No enabled channel adapters configured. Enable channels.{telegram,dingtalk,qq} in config.json and set their env secrets.\n");
        return 2;
      }

      const runnerClient = makeHostClient(false);
      const privClient = makeHostClient(true);
      let gateway: ChannelGateway | null = null;
      const runner = new SuperagentRunner({
        hostClient: runnerClient,
        workspace,
        zimoHome: loadedConfig.zimoHome,
        config: loadedConfig,
        env,
        onApprovalRequested: (approval) => {
          void gateway?.notifyApprovalRequested(approval);
        },
        onL2Event: (ev) => {
          void gateway?.notifyL2Event(ev);
        },
      });
      gateway = new ChannelGateway({
        store,
        runner,
        privilegedHostClient: privClient,
        adapters,
        defaultWorkspace: workspace,
        allowGroupChatsByPlatform: allowGroup,
      });

      await runner.init();
      await gateway.start();
      writeOut(
        `Zimo Channel Gateway running (${adapters.map((a) => a.platform).join(", ")}). Press Ctrl+C to stop.\n`,
      );

      await new Promise<void>((resolve) => {
        const stop = () => resolve();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      await gateway.stop();
      runner.close();
      await runnerClient.close();
      await privClient.close();
      return 0;
    }

    writeErr("Usage: zimo channel pair|bind|list|revoke|status|start\n");
    return 2;
  } finally {
    store.close();
  }
}

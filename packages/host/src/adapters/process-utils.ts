import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import {
  createUnavailableUsage,
  type Usage,
  type WorkerHooks,
} from "@zimo/protocol";

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

export interface ResolvedBinaryCommand {
  command: string;
  argsPrefix: string[];
  resolvedPath: string;
}

export interface SpawnProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: SpawnOptions["stdio"];
}

export interface CommandCaptureOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export interface CommandCaptureResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error: string | null;
}

function normalizeForComparison(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolvePathAllowingMissingTail(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let current = absolute;

  while (true) {
    if (fs.existsSync(current)) {
      const realBase = fs.realpathSync(current);
      return tailSegments.length > 0
        ? path.join(realBase, ...tailSegments.reverse())
        : realBase;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return absolute;
    }
    tailSegments.push(path.basename(current));
    current = parent;
  }
}

export function isPathInsideWorkspace(
  targetPath: string,
  workspaceRoot: string,
): boolean {
  try {
    const realWorkspace = fs.realpathSync(path.resolve(workspaceRoot));
    const candidateAbs = path.isAbsolute(targetPath)
      ? targetPath
      : path.resolve(realWorkspace, targetPath);
    const resolvedTarget = resolvePathAllowingMissingTail(candidateAbs);

    const normalizedWorkspace = normalizeForComparison(realWorkspace);
    const normalizedTarget = normalizeForComparison(resolvedTarget);

    if (normalizedTarget === normalizedWorkspace) {
      return true;
    }
    const prefix = normalizedWorkspace.endsWith(path.sep)
      ? normalizedWorkspace
      : `${normalizedWorkspace}${path.sep}`;
    return normalizedTarget.startsWith(prefix);
  } catch {
    return false;
  }
}

export function assertPathInsideWorkspace(
  targetPath: string,
  workspaceRoot: string,
): string {
  const realWorkspace = fs.realpathSync(path.resolve(workspaceRoot));
  const candidateAbs = path.isAbsolute(targetPath)
    ? targetPath
    : path.resolve(realWorkspace, targetPath);
  const resolvedTarget = resolvePathAllowingMissingTail(candidateAbs);

  if (!isPathInsideWorkspace(resolvedTarget, realWorkspace)) {
    throw new Error(
      `Path "${targetPath}" escapes allowed workspace "${realWorkspace}"`,
    );
  }
  return resolvedTarget;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as NodeJS.ErrnoException).code
        : undefined;
    return code === "EPERM";
  }
}

export function buildChildEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }

  const hasProxy = Boolean(
    merged["HTTP_PROXY"] ||
      merged["HTTPS_PROXY"] ||
      merged["http_proxy"] ||
      merged["https_proxy"],
  );
  if (hasProxy && !merged["NODE_USE_ENV_PROXY"]) {
    merged["NODE_USE_ENV_PROXY"] = "1";
  }

  return merged;
}

export function resolveExecutable(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (fs.existsSync(candidate)) {
        return path.resolve(candidate);
      }
      continue;
    }

    try {
      const locator = process.platform === "win32" ? "where.exe" : "which";
      const raw = execFileSync(locator, [candidate], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 4000,
      });
      const matches = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && fs.existsSync(line));

      if (matches.length === 0) continue;

      if (process.platform === "win32") {
        const preferredExe = matches.find((m) =>
          m.toLowerCase().endsWith(".exe"),
        );
        if (preferredExe) return preferredExe;
        const preferredCmd = matches.find((m) =>
          m.toLowerCase().endsWith(".cmd"),
        );
        if (preferredCmd) return preferredCmd;
        const preferredBat = matches.find((m) =>
          m.toLowerCase().endsWith(".bat"),
        );
        if (preferredBat) return preferredBat;
      }

      const first = matches[0];
      if (first) return first;
    } catch {
      // Not found on PATH; continue checking next candidate
    }
  }
  return null;
}

export function resolveCodexNativeCommand(
  binaryOverride?: string,
): ResolvedBinaryCommand | null {
  const candidates = binaryOverride
    ? [binaryOverride]
    : process.platform === "win32"
      ? ["codex.cmd", "codex.exe", "codex"]
      : ["codex"];

  const resolved = resolveExecutable(candidates);
  if (!resolved) return null;

  if (process.platform === "win32" && resolved.toLowerCase().endsWith(".cmd")) {
    // npm global codex.cmd wraps node_modules/@openai/codex/bin/codex.js.
    // Running it directly via node.exe avoids cmd.exe quoting issues and exposes the real child PID.
    const directJs = path.join(
      path.dirname(resolved),
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js",
    );
    if (fs.existsSync(directJs)) {
      return {
        command: process.execPath,
        argsPrefix: [directJs],
        resolvedPath: resolved,
      };
    }
  }

  return {
    command: resolved,
    argsPrefix: [],
    resolvedPath: resolved,
  };
}

export function resolveCodexAcpBinary(): ResolvedBinaryCommand | null {
  // 1. Prefer official @agentclientprotocol/codex-acp (TypeScript/Node dist/index.js)
  try {
    const entryJs = requireFromHere.resolve(
      "@agentclientprotocol/codex-acp/dist/index.js",
    );
    if (fs.existsSync(entryJs)) {
      return {
        command: process.execPath,
        argsPrefix: [entryJs],
        resolvedPath: entryJs,
      };
    }
  } catch {
    // Package not installed or different entry path; try package.json bin below
  }

  try {
    const pkgJsonPath = requireFromHere.resolve(
      "@agentclientprotocol/codex-acp/package.json",
    );
    const realPkgJson = fs.realpathSync(pkgJsonPath);
    const pkgDir = path.dirname(realPkgJson);
    const pkg = JSON.parse(fs.readFileSync(realPkgJson, "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const binRel =
      typeof pkg.bin === "string"
        ? pkg.bin
        : pkg.bin?.["codex-acp"] ?? Object.values(pkg.bin ?? {})[0];
    if (binRel) {
      const resolvedBin = path.resolve(pkgDir, binRel);
      if (fs.existsSync(resolvedBin)) {
        return {
          command: resolvedBin.endsWith(".js") || resolvedBin.endsWith(".mjs")
            ? process.execPath
            : resolvedBin,
          argsPrefix:
            resolvedBin.endsWith(".js") || resolvedBin.endsWith(".mjs")
              ? [resolvedBin]
              : [],
          resolvedPath: resolvedBin,
        };
      }
    }
  } catch {
    // Fall back to legacy @zed-industries/codex-acp if present
  }

  try {
    const pkgJsonPath = requireFromHere.resolve(
      "@zed-industries/codex-acp/package.json",
    );
    const realPkgJson = fs.realpathSync(pkgJsonPath);
    const pkgDir = path.dirname(realPkgJson);
    const wrapperJs = path.join(pkgDir, "bin", "codex-acp.js");
    if (fs.existsSync(wrapperJs)) {
      return {
        command: process.execPath,
        argsPrefix: [wrapperJs],
        resolvedPath: wrapperJs,
      };
    }
  } catch {
    // Package not installed
  }
  return null;
}

export function resolveClaudeCodeAcpBinary(): ResolvedBinaryCommand | null {
  // 1. Prefer official @agentclientprotocol/claude-agent-acp (exports "./package.json", bin -> dist/index.js)
  for (const pkgName of [
    "@agentclientprotocol/claude-agent-acp",
    "@zed-industries/claude-code-acp",
  ]) {
    try {
      const pkgJsonPath = requireFromHere.resolve(`${pkgName}/package.json`);
      const realPkgJson = fs.realpathSync(pkgJsonPath);
      const pkgDir = path.dirname(realPkgJson);
      const pkg = JSON.parse(fs.readFileSync(realPkgJson, "utf8")) as {
        bin?: string | Record<string, string>;
      };
      const binRel =
        typeof pkg.bin === "string"
          ? pkg.bin
          : pkg.bin?.["claude-agent-acp"] ??
            pkg.bin?.["claude-code-acp"] ??
            Object.values(pkg.bin ?? {})[0];
      if (binRel) {
        const entryJs = path.resolve(pkgDir, binRel);
        if (fs.existsSync(entryJs)) {
          return {
            command: process.execPath,
            argsPrefix: [entryJs],
            resolvedPath: entryJs,
          };
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function spawnProcess(
  command: string,
  args: string[],
  options: SpawnProcessOptions = {},
): ChildProcess {
  const isWindowsBatch =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(command);

  return spawn(command, args, {
    cwd: options.cwd,
    env: buildChildEnv(options.env),
    stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
    shell: isWindowsBatch,
    windowsHide: true,
  });
}

export function buildWindowsTaskkillArgs(pid: number): string[] {
  return ["/PID", String(pid), "/T", "/F"];
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

export async function terminateProcessTree(
  pid: number | null | undefined,
  child?: ChildProcess | null,
  gracePeriodMs = 5_000,
): Promise<void> {
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return;
  }

  if (child) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process may already be gone
    }
    const exited = await waitForChildExit(child, gracePeriodMs);
    if (exited) {
      return;
    }
  } else if (pid && gracePeriodMs > 0 && process.platform !== "win32") {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(gracePeriodMs, 500)),
    );
  }

  const targetPid = pid ?? child?.pid;
  if (!targetPid) {
    return;
  }

  if (process.platform === "win32") {
    try {
      await execFileAsync(
        "taskkill.exe",
        buildWindowsTaskkillArgs(targetPid),
        {
          windowsHide: true,
          timeout: 10_000,
        },
      );
    } catch {
      // Ignore taskkill errors when the process has already exited (exit 128)
    }
    if (child) {
      await waitForChildExit(child, 2_000);
    }
    return;
  }

  try {
    process.kill(-targetPid, "SIGKILL");
  } catch {
    try {
      process.kill(targetPid, "SIGKILL");
    } catch {
      // Already exited
    }
  }
  if (child) {
    await waitForChildExit(child, 2_000);
  }
}

export async function runCommandCapture(
  command: string,
  args: string[],
  options: CommandCaptureOptions = {},
): Promise<CommandCaptureResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const finish = (exitCode: number | null, error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut, error });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child.pid, child, 500).finally(() => {
        finish(child.exitCode, `Command timed out after ${timeoutMs}ms`);
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits early
    });
    child.on("error", (err) => {
      finish(null, err.message);
    });
    child.on("close", (code) => {
      finish(code, null);
    });

    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

export interface NdjsonLineParser {
  push(chunk: string): void;
  flush(): void;
}

export function createNdjsonLineParser(
  onObject: (obj: Record<string, unknown>, rawLine: string) => void,
  onNonJsonLine?: (rawLine: string) => void,
): NdjsonLineParser {
  let buffer = "";

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        onObject(parsed as Record<string, unknown>, trimmed);
      } else {
        onNonJsonLine?.(trimmed);
      }
    } catch {
      onNonJsonLine?.(trimmed);
    }
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    },
    flush() {
      if (buffer.trim().length > 0) {
        processLine(buffer);
      }
      buffer = "";
    },
  };
}

function asNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

function asNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function extractSessionIdFromObject(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const record = obj as Record<string, unknown>;
  const directKeys = [
    "session_id",
    "sessionId",
    "thread_id",
    "threadId",
    "conversation_id",
    "conversationId",
  ];
  for (const key of directKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function extractUsageFromObject(
  obj: unknown,
  source: Usage["source"] = "worker_cli",
): Usage | null {
  if (!obj || typeof obj !== "object") return null;
  const record = obj as Record<string, unknown>;
  const nested =
    record["usage"] && typeof record["usage"] === "object"
      ? (record["usage"] as Record<string, unknown>)
      : record;

  const inputTokens =
    asNonNegativeInt(nested["input_tokens"]) ??
    asNonNegativeInt(nested["inputTokens"]) ??
    asNonNegativeInt(nested["prompt_tokens"]) ??
    asNonNegativeInt(nested["promptTokens"]);

  const outputTokens =
    asNonNegativeInt(nested["output_tokens"]) ??
    asNonNegativeInt(nested["outputTokens"]) ??
    asNonNegativeInt(nested["completion_tokens"]) ??
    asNonNegativeInt(nested["completionTokens"]);

  const cacheRead =
    asNonNegativeInt(nested["cache_read_input_tokens"]) ??
    asNonNegativeInt(nested["cached_input_tokens"]) ??
    asNonNegativeInt(nested["cachedReadTokens"]) ??
    asNonNegativeInt(nested["cacheReadTokens"]);
  const combinedCache =
    asNonNegativeInt(nested["cache_tokens"]) ??
    asNonNegativeInt(nested["cacheTokens"]);
  const cacheCreate =
    asNonNegativeInt(nested["cache_creation_input_tokens"]) ??
    asNonNegativeInt(nested["cache_write_input_tokens"]) ??
    asNonNegativeInt(nested["cacheCreationTokens"]) ??
    asNonNegativeInt(nested["cacheWriteTokens"]);

  const reasoningTokens =
    asNonNegativeInt(nested["reasoningTokens"]) ??
    asNonNegativeInt(nested["reasoning_tokens"]) ??
    asNonNegativeInt(nested["reasoning_output_tokens"]) ??
    asNonNegativeInt(record["reasoningTokens"]);

  const cacheTokens =
    cacheRead !== null || cacheCreate !== null
      ? (cacheRead ?? 0) + (cacheCreate ?? 0)
      : combinedCache;

  const incomplete =
    nested["usageIsIncomplete"] === true ||
    nested["costIsPartial"] === true ||
    record["usageIsIncomplete"] === true ||
    record["costIsPartial"] === true;

  const rawCostTicks = !incomplete
    ? (asNonNegativeNumber(nested["costUsdTicks"]) ??
      asNonNegativeNumber(record["costUsdTicks"]))
    : null;
  const costFromTicks =
    rawCostTicks !== null && rawCostTicks > 0
      ? rawCostTicks / 10_000_000_000
      : null;

  const costUsd =
    asNonNegativeNumber(record["total_cost_usd"]) ??
    asNonNegativeNumber(record["cost_usd"]) ??
    asNonNegativeNumber(record["costUsd"]) ??
    asNonNegativeNumber(nested["total_cost_usd"]) ??
    asNonNegativeNumber(nested["cost_usd"]) ??
    asNonNegativeNumber(nested["costUsd"]) ??
    costFromTicks;

  if (
    inputTokens === null &&
    outputTokens === null &&
    cacheTokens === null &&
    reasoningTokens === null &&
    costUsd === null
  ) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cacheTokens,
    costUsd,
    source,
    reason: null,
    ...(cacheRead !== null ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheCreate !== null ? { cacheCreationTokens: cacheCreate } : {}),
    ...(reasoningTokens !== null ? { reasoningTokens } : {}),
    ...(costFromTicks !== null
      ? { costSource: "grok_cost_usd_ticks", costEstimated: false }
      : {}),
  };
}

export function mergeUsage(
  current: Usage | null,
  incoming: Usage | null,
): Usage | null {
  if (!incoming) return current;
  if (!current) return incoming;
  return {
    ...((incoming.inputSemantics ?? current.inputSemantics) && { inputSemantics: incoming.inputSemantics ?? current.inputSemantics }),
    inputTokens: incoming.inputTokens ?? current.inputTokens,
    outputTokens: incoming.outputTokens ?? current.outputTokens,
    cacheTokens: incoming.cacheTokens ?? current.cacheTokens,
    costUsd: incoming.costUsd ?? current.costUsd,
    source: incoming.source,
    reason: null,
    ...(incoming.cacheReadTokens !== undefined ||
    current.cacheReadTokens !== undefined
      ? { cacheReadTokens: incoming.cacheReadTokens ?? current.cacheReadTokens }
      : {}),
    ...(incoming.cacheCreationTokens !== undefined ||
    current.cacheCreationTokens !== undefined
      ? {
          cacheCreationTokens:
            incoming.cacheCreationTokens ?? current.cacheCreationTokens,
        }
      : {}),
    ...(incoming.reasoningTokens !== undefined ||
    current.reasoningTokens !== undefined
      ? { reasoningTokens: incoming.reasoningTokens ?? current.reasoningTokens }
      : {}),
    ...(incoming.costSource !== undefined || current.costSource !== undefined
      ? { costSource: incoming.costSource ?? current.costSource }
      : {}),
    ...(incoming.costEstimated !== undefined ||
    current.costEstimated !== undefined
      ? { costEstimated: incoming.costEstimated ?? current.costEstimated }
      : {}),
    ...(incoming.model !== undefined || current.model !== undefined
      ? { model: incoming.model ?? current.model }
      : {}),
    ...(incoming.contextFillPct !== undefined ||
    current.contextFillPct !== undefined
      ? { contextFillPct: incoming.contextFillPct ?? current.contextFillPct }
      : {}),
    ...(incoming.contextWindowTokens !== undefined ||
    current.contextWindowTokens !== undefined
      ? {
          contextWindowTokens:
            incoming.contextWindowTokens ?? current.contextWindowTokens,
        }
      : {}),
    ...(incoming.qualityScore !== undefined ||
    current.qualityScore !== undefined
      ? { qualityScore: incoming.qualityScore ?? current.qualityScore }
      : {}),
    ...(incoming.qualityGrade !== undefined ||
    current.qualityGrade !== undefined
      ? { qualityGrade: incoming.qualityGrade ?? current.qualityGrade }
      : {}),
    ...(incoming.enrichedBy !== undefined || current.enrichedBy !== undefined
      ? { enrichedBy: incoming.enrichedBy ?? current.enrichedBy }
      : {}),
  };
}

export function finalizeUsage(
  observed: Usage | null,
  unavailableReason: string,
): Usage {
  if (!observed) {
    return createUnavailableUsage(unavailableReason);
  }
  return observed;
}

export interface NativeCliRunSpec {
  dispatchId: string;
  worker: import("@zimo/protocol").WorkerName;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdinInput?: string;
  timeoutMs: number;
  agentVersion?: string | null;
  onJsonEvent?: (
    obj: Record<string, unknown>,
    rawLine: string,
    ctx: {
      setSessionId: (id: string) => void;
      appendOutput: (text: string) => void;
      setFinalOutput: (text: string) => void;
      recordUsage: (usage: Usage | null) => void;
      setModel: (model: string) => void;
      setOutcome: (outcome: string) => void;
      setErrorMessage: (msg: string) => void;
    },
  ) => void;
  onNonJsonLine?: (
    rawLine: string,
    ctx: {
      appendOutput: (text: string) => void;
    },
  ) => void;
  readFallbackOutput?: () => string | null;
  cleanup?: () => void;
  unavailableUsageReason?: string;
}

// Forward tool names and lifecycle only. Raw commands and tool results can contain secrets.
function reportNativeTools(obj: Record<string, unknown>, emit: NonNullable<WorkerHooks["onActivity"]>): void {
  const item = obj.item as Record<string, unknown> | undefined;
  if ((obj.type === "item.started" || obj.type === "item.completed") &&
      typeof item?.id === "string" && typeof item.type === "string" &&
      ["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(item.type)) {
    const start = obj.type === "item.started";
    emit({ kind: start ? "tool_call" : "tool_call_update", title: item.type, toolCallId: item.id,
      status: start ? "in_progress" : item.status === "failed" ? "failed" : "completed" });
    return;
  }
  const content = (obj.message as Record<string, unknown> | undefined)?.content ?? obj.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      emit({ kind: "tool_call", title: block.name, toolCallId: block.id, status: "in_progress" });
    } else if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
      emit({ kind: "tool_call_update", toolCallId: block.tool_use_id, status: block.is_error ? "failed" : "completed" });
    }
  }
}

export class NativeCliRunner {
  private readonly activeProcesses = new Map<
    string,
    { child: ChildProcess; cancel: (gracePeriodMs: number) => Promise<void> }
  >();

  async dispatch(
    spec: NativeCliRunSpec,
    hooks: import("@zimo/protocol").WorkerHooks,
  ): Promise<import("@zimo/protocol").WorkerRunHandle> {
    const startedAt = Date.now();
    const child = spawnProcess(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pid = child.pid ?? null;
    hooks.onStarted(pid);

    let stdout = "";
    let stderr = "";
    let outputText = "";
    let finalOutputOverride: string | null = null;
    let nativeSessionId: string | null = null;
    let observedUsage: Usage | null = null;
    let model: string | null = null;
    let outcome: string | null = null;
    let eventErrorMessage: string | null = null;
    let timedOut = false;
    let cancelled = false;
    let cancelRequested = false;

    const eventCtx = {
      setSessionId: (id: string) => {
        if (id && id.trim().length > 0) {
          nativeSessionId = id.trim();
        }
      },
      appendOutput: (text: string) => {
        if (!text) return;
        outputText += text;
        hooks.onProgress(text);
      },
      setFinalOutput: (text: string) => {
        if (text && text.trim().length > 0) {
          finalOutputOverride = text;
        }
      },
      recordUsage: (usage: Usage | null) => {
        observedUsage = mergeUsage(observedUsage, usage);
      },
      setModel: (m: string) => {
        if (m && m.trim().length > 0) {
          if (model !== m.trim()) hooks.onActivity?.({ kind: "settings", model: m.trim() });
          model = m.trim();
        }
      },
      setOutcome: (o: string) => {
        if (o && o.trim().length > 0) {
          outcome = o.trim();
        }
      },
      setErrorMessage: (msg: string) => {
        if (msg && msg.trim().length > 0) {
          eventErrorMessage = msg.trim();
        }
      },
    };

    const ndjson = createNdjsonLineParser(
      (obj, rawLine) => {
        const sid = extractSessionIdFromObject(obj);
        if (sid) eventCtx.setSessionId(sid);
        spec.onJsonEvent?.(obj, rawLine, eventCtx);
        if (hooks.onActivity) reportNativeTools(obj, hooks.onActivity);
      },
      (rawLine) => {
        spec.onNonJsonLine?.(rawLine, { appendOutput: eventCtx.appendOutput });
      },
    );

    const stopProcess = async (gracePeriodMs: number, isTimeout: boolean) => {
      if (cancelRequested) return;
      cancelRequested = true;
      if (isTimeout) {
        timedOut = true;
      } else {
        cancelled = true;
      }
      await terminateProcessTree(pid, child, gracePeriodMs);
    };

    this.activeProcesses.set(spec.dispatchId, {
      child,
      cancel: async (gracePeriodMs: number) => {
        await stopProcess(gracePeriodMs, false);
      },
    });

    const timer = setTimeout(() => {
      void stopProcess(5_000, true);
    }, spec.timeoutMs);

    const done = new Promise<import("@zimo/protocol").WorkerExecutionResult>(
      (resolve) => {
        let settled = false;
        const finish = (
          exitCode: number | null,
          spawnError: string | null,
        ) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.activeProcesses.delete(spec.dispatchId);
          ndjson.flush();

          let resolvedOutput = (finalOutputOverride ?? outputText).trim();
          if (!resolvedOutput && spec.readFallbackOutput) {
            try {
              const fb = spec.readFallbackOutput();
              if (fb && fb.trim().length > 0) {
                resolvedOutput = fb.trim();
              }
            } catch {
              // Ignore fallback read errors
            }
          }

          try {
            spec.cleanup?.();
          } catch {
            // Ignore cleanup errors
          }

          const succeeded =
            !cancelled &&
            !timedOut &&
            !spawnError &&
            !eventErrorMessage &&
            exitCode === 0;

          resolve({
            dispatchId: spec.dispatchId,
            worker: spec.worker,
            transport: "native-cli",
            status: cancelled
              ? "CANCELLED"
              : succeeded
                ? "SUCCEEDED"
                : "FAILED",
            nativeSessionId,
            stdout,
            stderr,
            outputText: resolvedOutput,
            outcome:
              outcome ??
              (cancelled
                ? "cancelled"
                : timedOut
                  ? "timeout"
                  : succeeded
                    ? "end_turn"
                    : "error"),
            usage: finalizeUsage(
              observedUsage,
              spec.unavailableUsageReason ?? "cli_usage_not_exposed",
            ),
            exitCode,
            timedOut,
            cancelled,
            durationMs: Date.now() - startedAt,
            agentVersion: spec.agentVersion ?? null,
            model,
            errorMessage:
              spawnError ??
              eventErrorMessage ??
              (timedOut
                ? `CLI execution timed out after ${spec.timeoutMs}ms`
                : !succeeded && !cancelled
                  ? `CLI exited with code ${String(exitCode)}`
                  : null),
          });
        };

        child.stdout?.on("data", (chunk: Buffer | string) => {
          const text = chunk.toString();
          stdout += text;
          ndjson.push(text);
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          stderr += chunk.toString();
        });
        child.stdin?.on("error", () => {
          // Ignore EPIPE when child exits before consuming stdin
        });
        child.on("error", (err) => {
          finish(null, err.message);
        });
        child.on("close", (code) => {
          finish(code, null);
        });

        if (spec.stdinInput !== undefined) {
          child.stdin?.end(spec.stdinInput);
        } else {
          child.stdin?.end();
        }
      },
    );

    return {
      dispatchId: spec.dispatchId,
      pid,
      done,
    };
  }

  async cancel(
    handle: import("@zimo/protocol").WorkerRunHandle,
    gracePeriodMs = 5_000,
  ): Promise<void> {
    const active = this.activeProcesses.get(handle.dispatchId);
    if (active) {
      await active.cancel(gracePeriodMs);
    } else if (handle.pid) {
      await terminateProcessTree(handle.pid, null, gracePeriodMs);
    }
  }
}

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  QualityGradeSchema,
  type QualityGrade,
  type TokenOptimizerEngineStatus,
  type TokenOptimizerRuntime,
  type Usage,
  type WorkerName,
} from "@zimo/protocol";

export interface WorkerTokenOptimizerMeta {
  runtime: TokenOptimizerRuntime;
  dashboardPort: number;
  rollupCommand: "antigravity-rollup" | "collect" | "grok-rollup";
}

export const WORKER_TOKEN_OPTIMIZER_META: Record<
  WorkerName,
  WorkerTokenOptimizerMeta
> = {
  agy: {
    runtime: "antigravity",
    dashboardPort: 24847,
    rollupCommand: "antigravity-rollup",
  },
  codex: {
    runtime: "codex",
    dashboardPort: 24843,
    rollupCommand: "collect",
  },
  claude: {
    runtime: "claude",
    dashboardPort: 24842,
    rollupCommand: "collect",
  },
  grok: {
    runtime: "grok",
    dashboardPort: 24848,
    rollupCommand: "grok-rollup",
  },
};

export interface TokenOptimizerOptions {
  enabled?: boolean;
  repoDir?: string;
  pythonPath?: string;
  timeoutMs?: number;
  enrichOnFinish?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface TokenOptimizerSessionQuery {
  dispatchId: string;
  worker: WorkerName;
  nativeSessionId: string;
  model?: string | null;
}

export interface TokenOptimizerSessionMetrics {
  ok: boolean;
  worker: WorkerName;
  nativeSessionId: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  reasoningTokens?: number | null;
  costUsd?: number | null;
  costSource?: string | null;
  costEstimated?: boolean;
  model?: string | null;
  contextFillPct?: number | null;
  contextWindowTokens?: number | null;
  qualityScore?: number | null;
  qualityGrade?: QualityGrade | null;
  reason?: string;
}

export interface TokenOptimizerProbeResult {
  ok: boolean;
  pythonVersion?: string;
  repoDir?: string;
  scriptsDir?: string;
  pricingPath?: string | null;
  workers?: WorkerName[];
  reason?: string;
}

function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveTokenOptimizerScriptsDir(repoDir: string): string | null {
  for (const candidate of [
    path.join(repoDir, "skills", "token-optimizer", "scripts"),
    path.join(repoDir, "scripts"),
  ]) {
    if (fs.existsSync(path.join(candidate, "measure.py"))) {
      return candidate;
    }
  }
  return null;
}

export function resolveTokenOptimizerRepoDir(
  zimoHome: string,
  options?: { repoDir?: string; env?: NodeJS.ProcessEnv },
): string | null {
  const env = options?.env ?? process.env;
  const candidates: string[] = [];
  if (options?.repoDir?.trim()) {
    candidates.push(path.resolve(expandHome(options.repoDir)));
  }
  if (env["TOKEN_OPTIMIZER_DIR"]?.trim()) {
    candidates.push(path.resolve(expandHome(env["TOKEN_OPTIMIZER_DIR"])));
  }
  candidates.push(path.join(path.resolve(zimoHome), "tools", "token-optimizer"));
  candidates.push(path.join(os.homedir(), ".claude", "token-optimizer"));
  candidates.push(
    path.join(os.homedir(), ".claude", "skills", "token-optimizer"),
  );

  for (const candidate of candidates) {
    if (resolveTokenOptimizerScriptsDir(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isUsablePythonBinary(binPath: string): boolean {
  const normalized = binPath.replace(/\//g, "\\").toLowerCase();
  if (normalized.includes("\\windowsapps\\python")) {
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

export function resolvePythonExecutable(options?: {
  pythonPath?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const env = options?.env ?? process.env;
  const directCandidates: string[] = [];
  if (options?.pythonPath?.trim()) {
    directCandidates.push(options.pythonPath.trim());
  }
  if (env["TOKEN_OPTIMIZER_PYTHON"]?.trim()) {
    directCandidates.push(env["TOKEN_OPTIMIZER_PYTHON"].trim());
  }

  for (const cand of directCandidates) {
    if (isUsablePythonBinary(cand)) {
      return cand;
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
      const matches = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && fs.existsSync(line));
      for (const match of matches) {
        if (isUsablePythonBinary(match)) {
          return match;
        }
      }
    } catch {
      // Continue trying next candidate.
    }
  }

  return null;
}

export function resolveBridgeScriptPath(): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../scripts/token-optimizer-bridge.py"),
    path.resolve(currentDir, "../../../scripts/token-optimizer-bridge.py"),
    path.resolve(
      process.cwd(),
      "packages/host/scripts/token-optimizer-bridge.py",
    ),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function asNullableInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

function asNullableNonNegNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function mergeEnrichedUsage(
  base: Usage | null,
  enriched: TokenOptimizerSessionMetrics,
  fallbackModel?: string | null,
): Usage {
  const safeBase: Usage = base ?? {
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
    costUsd: null,
    source: "unavailable",
    reason: null,
  };

  const cacheReadTokens =
    asNullableInt(enriched.cacheReadTokens) ?? safeBase.cacheReadTokens ?? null;
  const cacheCreationTokens =
    asNullableInt(enriched.cacheCreationTokens) ??
    safeBase.cacheCreationTokens ??
    null;
  const computedCacheTokens =
    cacheReadTokens !== null || cacheCreationTokens !== null
      ? (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0)
      : safeBase.cacheTokens;

  const reasoningTokens =
    asNullableInt(enriched.reasoningTokens) ?? safeBase.reasoningTokens ?? null;

  const inputTokens =
    safeBase.inputTokens ?? asNullableInt(enriched.inputTokens);
  const outputTokens =
    safeBase.outputTokens ?? asNullableInt(enriched.outputTokens);

  const enrichedCost = asNullableNonNegNumber(enriched.costUsd);
  const validEnrichedCost =
    enrichedCost !== null && enrichedCost > 0 ? enrichedCost : null;

  const hasBaseCost = safeBase.costUsd !== null;
  const costUsd = hasBaseCost ? safeBase.costUsd : validEnrichedCost;
  const costSource = hasBaseCost
    ? (safeBase.costSource ?? "acp_reported")
    : validEnrichedCost !== null
      ? (enriched.costSource ?? "token_optimizer")
      : (enriched.costSource ?? safeBase.costSource ?? null);
  const costEstimated = hasBaseCost
    ? (safeBase.costEstimated ?? false)
    : validEnrichedCost !== null
      ? Boolean(enriched.costEstimated)
      : false;

  const gradeParsed = QualityGradeSchema.safeParse(enriched.qualityGrade);
  const qualityGrade: QualityGrade | null = gradeParsed.success
    ? gradeParsed.data
    : (safeBase.qualityGrade ?? null);
  const qualityScore =
    typeof enriched.qualityScore === "number" &&
    Number.isFinite(enriched.qualityScore) &&
    enriched.qualityScore >= 0 &&
    enriched.qualityScore <= 100
      ? enriched.qualityScore
      : (safeBase.qualityScore ?? null);

  const model =
    (typeof enriched.model === "string" && enriched.model.trim().length > 0
      ? enriched.model.trim()
      : null) ??
    (typeof fallbackModel === "string" && fallbackModel.trim().length > 0
      ? fallbackModel.trim()
      : null) ??
    safeBase.model ??
    null;

  const contextFillPct =
    typeof enriched.contextFillPct === "number" &&
    Number.isFinite(enriched.contextFillPct) &&
    enriched.contextFillPct >= 0
      ? enriched.contextFillPct
      : (safeBase.contextFillPct ?? null);

  const contextWindowTokens =
    typeof enriched.contextWindowTokens === "number" &&
    Number.isInteger(enriched.contextWindowTokens) &&
    enriched.contextWindowTokens > 0
      ? enriched.contextWindowTokens
      : (safeBase.contextWindowTokens ?? null);

  const source =
    safeBase.source === "unavailable" &&
    (inputTokens !== null || outputTokens !== null || costUsd !== null)
      ? "token_optimizer"
      : safeBase.source;

  return {
    inputTokens,
    outputTokens,
    cacheTokens: computedCacheTokens,
    costUsd,
    source,
    reason: source === "unavailable" ? safeBase.reason : null,
    cacheReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    costSource,
    costEstimated,
    model,
    contextFillPct,
    contextWindowTokens,
    qualityScore,
    qualityGrade,
    enrichedBy: "token_optimizer",
  };
}

export class TokenOptimizerTelemetry {
  readonly zimoHome: string;
  readonly enabled: boolean;
  readonly enrichOnFinish: boolean;
  readonly timeoutMs: number;
  readonly repoDir: string | null;
  readonly pythonPath: string | null;
  readonly bridgeScriptPath: string | null;
  private readonly env: NodeJS.ProcessEnv;

  constructor(zimoHome: string, options: TokenOptimizerOptions = {}) {
    this.zimoHome = path.resolve(zimoHome);
    this.env = options.env ?? process.env;
    this.enabled = options.enabled !== false;
    this.enrichOnFinish = options.enrichOnFinish !== false;
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.repoDir = this.enabled
      ? resolveTokenOptimizerRepoDir(this.zimoHome, {
          repoDir: options.repoDir,
          env: this.env,
        })
      : null;
    this.pythonPath = this.enabled
      ? resolvePythonExecutable({
          pythonPath: options.pythonPath,
          env: this.env,
        })
      : null;
    this.bridgeScriptPath = resolveBridgeScriptPath();
  }

  getEngineStatus(): TokenOptimizerEngineStatus {
    if (!this.enabled) {
      return {
        available: false,
        enabled: false,
        repoDir: this.repoDir,
        pythonPath: this.pythonPath,
        reason: "disabled",
      };
    }
    if (!this.repoDir) {
      return {
        available: false,
        enabled: true,
        repoDir: null,
        pythonPath: this.pythonPath,
        reason:
          "token-optimizer repo not found (expected ~/.zimo/tools/token-optimizer or TOKEN_OPTIMIZER_DIR)",
      };
    }
    if (!this.pythonPath) {
      return {
        available: false,
        enabled: true,
        repoDir: this.repoDir,
        pythonPath: null,
        reason: "Python 3 executable not found (set TOKEN_OPTIMIZER_PYTHON)",
      };
    }
    if (!this.bridgeScriptPath) {
      return {
        available: false,
        enabled: true,
        repoDir: this.repoDir,
        pythonPath: this.pythonPath,
        reason: "token-optimizer-bridge.py not found in @zimo/host/scripts",
      };
    }
    return {
      available: true,
      enabled: true,
      repoDir: this.repoDir,
      pythonPath: this.pythonPath,
      reason: null,
    };
  }

  isEnabled(): boolean {
    return this.getEngineStatus().available;
  }

  async probe(timeoutMs?: number): Promise<TokenOptimizerProbeResult> {
    const status = this.getEngineStatus();
    if (!status.available) {
      return { ok: false, reason: status.reason ?? "unavailable" };
    }
    const raw = await this.runBridge(
      ["--repo", this.repoDir!, "--action", "probe"],
      undefined,
      timeoutMs ?? Math.min(this.timeoutMs, 6_000),
    );
    if (!raw) {
      return { ok: false, reason: "bridge_failed_or_timed_out" };
    }
    return raw as unknown as TokenOptimizerProbeResult;
  }

  async inspectSessions(
    queries: readonly TokenOptimizerSessionQuery[],
    timeoutMs?: number,
  ): Promise<Map<string, TokenOptimizerSessionMetrics>> {
    const resultMap = new Map<string, TokenOptimizerSessionMetrics>();
    if (!this.isEnabled() || queries.length === 0) {
      return resultMap;
    }

    const payload = JSON.stringify(queries);
    const raw = await this.runBridge(
      ["--repo", this.repoDir!, "--action", "inspect-batch"],
      payload,
      timeoutMs ?? this.timeoutMs,
    );
    if (!raw || raw["ok"] !== true) {
      return resultMap;
    }
    const results = raw["results"];
    if (!results || typeof results !== "object" || Array.isArray(results)) {
      return resultMap;
    }
    for (const [dispatchId, entry] of Object.entries(
      results as Record<string, unknown>,
    )) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        resultMap.set(dispatchId, entry as TokenOptimizerSessionMetrics);
      }
    }
    return resultMap;
  }

  async enrichExecution(input: {
    dispatchId: string;
    worker: WorkerName;
    nativeSessionId: string;
    baseUsage: Usage | null;
    model?: string | null;
    timeoutMs?: number;
  }): Promise<Usage | null> {
    if (!this.isEnabled() || !this.enrichOnFinish) {
      return null;
    }
    try {
      const map = await this.inspectSessions(
        [
          {
            dispatchId: input.dispatchId,
            worker: input.worker,
            nativeSessionId: input.nativeSessionId,
            model: input.model ?? null,
          },
        ],
        input.timeoutMs ?? 4_000,
      );
      const metrics = map.get(input.dispatchId);
      if (!metrics || !metrics.ok) {
        return null;
      }
      return mergeEnrichedUsage(input.baseUsage, metrics, input.model);
    } catch {
      return null;
    }
  }

  private runBridge(
    args: string[],
    stdinPayload: string | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> {
    const pythonPath = this.pythonPath;
    const bridgeScriptPath = this.bridgeScriptPath;
    if (!pythonPath || !bridgeScriptPath) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (value: Record<string, unknown> | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };

      let child;
      try {
        child = spawn(pythonPath, [bridgeScriptPath, ...args], {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...this.env,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
          },
          windowsHide: true,
        });
      } catch {
        finish(null);
        return;
      }

      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill errors.
        }
        finish(null);
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.stdin?.on("error", () => {
        // Ignore EPIPE.
      });
      child.on("error", () => finish(null));
      child.on("close", (code) => {
        if (code !== 0) {
          if (stderr.trim()) {
            process.stderr.write(
              `[zimo-host] token-optimizer bridge exited ${String(code)}: ${stderr.trim().slice(0, 400)}\n`,
            );
          }
          finish(null);
          return;
        }
        try {
          const parsed: unknown = JSON.parse(stdout.trim());
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            finish(parsed as Record<string, unknown>);
            return;
          }
        } catch {
          // Ignore invalid JSON.
        }
        finish(null);
      });

      if (stdinPayload !== undefined) {
        child.stdin?.end(stdinPayload, "utf8");
      } else {
        child.stdin?.end();
      }
    });
  }
}

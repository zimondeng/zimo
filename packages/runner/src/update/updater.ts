import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  acquireUpdateLock,
  detectInstallContext,
  getTmpDir,
  isUpdateLockActive,
  readUpdateState,
  resolveReleaseTarget,
  writeCurrentPointerAtomic,
  writeManagedShims,
  writeUpdateStateAtomic,
  type InstallContext,
} from "./layout.js";
import { compareSemver, isNewerVersion, isValidSemver, normalizeVersionInput } from "./semver.js";
import {
  DEFAULT_GITHUB_REPO,
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  ReleaseManifestSchema,
  type ReleaseAsset,
  type ReleaseManifest,
  type ReleaseTarget,
  type UpdateState,
} from "./types.js";

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const SMOKE_TEST_TIMEOUT_MS = 15_000;

export interface ResolveManifestUrlOptions {
  repo?: string;
  targetVersion?: string;
  manifestUrl?: string;
  releaseBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
}

export interface UpdateBaseOptions {
  installDir?: string;
  zimoHome?: string;
  env?: NodeJS.ProcessEnv;
  entryScriptPath?: string;
  runningVersion?: string;
  repo?: string;
  manifestUrl?: string;
  releaseBaseUrl?: string;
  target?: ReleaseTarget;
  timeoutMs?: number;
}

export interface PerformUpdateOptions extends UpdateBaseOptions {
  targetVersion?: string;
  force?: boolean;
  checkOnly?: boolean;
  background?: boolean;
  silent?: boolean;
  onProgress?: (message: string) => void;
}

export interface CheckForUpdateResult {
  status: "up-to-date" | "update-available" | "error";
  currentVersion: string;
  activeVersion: string | null;
  latestVersion?: string;
  target?: ReleaseTarget;
  asset?: ReleaseAsset;
  manifest?: ReleaseManifest;
  manifestUrl?: string;
  error?: string;
}

export interface PerformUpdateResult {
  status:
    | "updated"
    | "up-to-date"
    | "update-available"
    | "locked"
    | "skipped"
    | "error";
  currentVersion: string;
  previousVersion: string | null;
  activeVersion: string | null;
  targetVersion?: string;
  manifestUrl?: string;
  error?: string;
}

export interface RollbackUpdateResult {
  status: "rolled-back" | "error";
  previousVersion: string | null;
  activeVersion: string | null;
  error?: string;
}

export interface UpdateStatusReport {
  managed: boolean;
  installDir: string;
  runningVersion: string;
  activeVersion: string | null;
  previousVersion: string | null;
  installedVersions: string[];
  target: ReleaseTarget | null;
  repo: string;
  autoUpdateEnabled: boolean;
  lockActive: boolean;
  pendingRestartVersion: string | null;
  lastCheckedAt: string | null;
  lastCheckResult: UpdateState["lastCheckResult"] | null;
  latestVersion: string | null;
  stagedVersion: string | null;
  lastAppliedAt: string | null;
  lastError: string | null;
}

export interface BackgroundUpdateDecision {
  spawned: boolean;
  pendingRestartVersion: string | null;
  reason?: string;
}

export interface MaybeSpawnBackgroundUpdateOptions extends UpdateBaseOptions {
  intervalMs?: number;
}

interface GitHubReleaseAsset {
  name?: unknown;
  url?: unknown;
  browser_download_url?: unknown;
}

interface GitHubReleaseResponse {
  assets?: unknown;
}

interface ResolvedRemoteRelease {
  manifest: ReleaseManifest;
  manifestUrl: string;
  githubToken?: string;
  apiAssetUrls?: Map<string, string>;
}

function resolveRepo(repo?: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = repo?.trim() || env["ZIMO_GITHUB_REPO"]?.trim() || DEFAULT_GITHUB_REPO;
  return value;
}

function resolveGithubToken(env: NodeJS.ProcessEnv): string | undefined {
  const token = env["ZIMO_GITHUB_TOKEN"]?.trim() || env["GITHUB_TOKEN"]?.trim();
  return token || undefined;
}

export function resolveManifestUrl(options: ResolveManifestUrlOptions = {}): string {
  const env = options.env ?? process.env;
  const explicitUrl = options.manifestUrl?.trim() || env["ZIMO_UPDATE_MANIFEST_URL"]?.trim();
  if (explicitUrl) {
    return explicitUrl;
  }
  const repo = resolveRepo(options.repo, env);
  const baseRaw =
    options.releaseBaseUrl?.trim() ||
    env["ZIMO_RELEASE_BASE_URL"]?.trim() ||
    `https://github.com/${repo}/releases`;
  const base = baseRaw.replace(/\/+$/, "");
  if (options.targetVersion) {
    const ver = normalizeVersionInput(options.targetVersion);
    return `${base}/download/v${ver}/latest.json`;
  }
  return `${base}/latest/download/latest.json`;
}

function hasProxyEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env["HTTPS_PROXY"] ||
      env["https_proxy"] ||
      env["HTTP_PROXY"] ||
      env["http_proxy"] ||
      env["ALL_PROXY"] ||
      env["all_proxy"],
  );
}

function isLocalhostUrl(urlStr: string): boolean {
  try {
    const hostname = new URL(urlStr).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function getCurlBinary(): string {
  return process.platform === "win32" ? "curl.exe" : "curl";
}

function fetchBufferWithCurl(
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Buffer {
  const maxSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = ["-fsSL", "--max-time", String(maxSec)];
  for (const [k, v] of Object.entries(headers)) {
    args.push("-H", `${k}: ${v}`);
  }
  args.push(urlStr);
  return execFileSync(getCurlBinary(), args, {
    env,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function downloadFileWithCurl(
  urlStr: string,
  destPath: string,
  headers: Record<string, string>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): void {
  const maxSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = ["-fsSL", "--max-time", String(maxSec), "-o", destPath];
  for (const [k, v] of Object.entries(headers)) {
    args.push("-H", `${k}: ${v}`);
  }
  args.push(urlStr);
  execFileSync(getCurlBinary(), args, {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
}

async function fetchBuffer(
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  try {
    const res = await fetch(urlStr, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} for ${urlStr}`);
    }
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (!isLocalhostUrl(urlStr) && hasProxyEnv(env)) {
      try {
        return fetchBufferWithCurl(urlStr, headers, timeoutMs, env);
      } catch {
        // Throw the original fetch error if curl also fails.
      }
    }
    throw err;
  }
}

function computeFileSha256AndSize(filePath: string): { sha256: string; size: number } {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return { sha256: hash.digest("hex"), size: data.byteLength };
}

async function downloadToFileWithSha256(
  urlStr: string,
  destPath: string,
  headers: Record<string, string>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<{ sha256: string; size: number }> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    const res = await fetch(urlStr, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} for ${urlStr}`);
    }
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf);
      return {
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        size: buf.byteLength,
      };
    }

    const hash = crypto.createHash("sha256");
    let size = 0;
    const out = fs.createWriteStream(destPath);
    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          hash.update(value);
          size += value.byteLength;
          if (!out.write(value)) {
            await new Promise<void>((resolve, reject) => {
              out.once("drain", resolve);
              out.once("error", reject);
            });
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    } catch (err) {
      out.destroy();
      throw err;
    }
    return { sha256: hash.digest("hex"), size };
  } catch (err) {
    try {
      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
    } catch {
      // Ignore cleanup failure.
    }
    if (!isLocalhostUrl(urlStr) && hasProxyEnv(env)) {
      downloadFileWithCurl(urlStr, destPath, headers, timeoutMs, env);
      return computeFileSha256AndSize(destPath);
    }
    throw err;
  }
}

async function fetchRemoteRelease(
  options: UpdateBaseOptions & { targetVersion?: string },
  context: InstallContext,
): Promise<ResolvedRemoteRelease> {
  const env = options.env ?? process.env;
  const repo = resolveRepo(options.repo, env);
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const hasExplicitOverride = Boolean(
    options.manifestUrl?.trim() ||
      env["ZIMO_UPDATE_MANIFEST_URL"]?.trim() ||
      options.releaseBaseUrl?.trim() ||
      env["ZIMO_RELEASE_BASE_URL"]?.trim(),
  );
  const githubToken = hasExplicitOverride ? undefined : resolveGithubToken(env);
  const userAgent = `zimo-updater/${context.runningVersion}`;

  if (githubToken) {
    const targetVer = options.targetVersion
      ? normalizeVersionInput(options.targetVersion)
      : undefined;
    const apiUrl = `https://api.github.com/repos/${repo}/releases/${targetVer ? `tags/v${targetVer}` : "latest"}`;
    const apiHeaders: Record<string, string> = {
      "User-Agent": userAgent,
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${githubToken}`,
    };
    const relBuf = await fetchBuffer(apiUrl, apiHeaders, timeoutMs, env);
    const relJson = JSON.parse(relBuf.toString("utf8")) as GitHubReleaseResponse;
    const rawAssets = Array.isArray(relJson.assets) ? (relJson.assets as GitHubReleaseAsset[]) : [];
    const apiAssetUrls = new Map<string, string>();
    for (const item of rawAssets) {
      if (typeof item.name === "string" && typeof item.url === "string") {
        apiAssetUrls.set(item.name, item.url);
      }
    }
    const manifestAssetUrl = apiAssetUrls.get("latest.json");
    if (!manifestAssetUrl) {
      throw new Error(`Release asset "latest.json" not found in ${apiUrl}`);
    }
    const manifestBuf = await fetchBuffer(
      manifestAssetUrl,
      {
        "User-Agent": userAgent,
        Accept: "application/octet-stream",
        Authorization: `Bearer ${githubToken}`,
      },
      timeoutMs,
      env,
    );
    const manifest = ReleaseManifestSchema.parse(
      JSON.parse(manifestBuf.toString("utf8")) as unknown,
    );
    return { manifest, manifestUrl: apiUrl, githubToken, apiAssetUrls };
  }

  const manifestUrl = resolveManifestUrl({
    repo: options.repo,
    targetVersion: options.targetVersion,
    manifestUrl: options.manifestUrl,
    releaseBaseUrl: options.releaseBaseUrl,
    env,
  });
  const manifestBuf = await fetchBuffer(
    manifestUrl,
    { "User-Agent": userAgent, Accept: "application/json" },
    timeoutMs,
    env,
  );
  const manifest = ReleaseManifestSchema.parse(
    JSON.parse(manifestBuf.toString("utf8")) as unknown,
  );
  return { manifest, manifestUrl };
}

function findStagedRoot(extractDir: string): string {
  const hasLayout = (dir: string): boolean =>
    fs.existsSync(path.join(dir, "runtime")) && fs.existsSync(path.join(dir, "app"));

  if (hasLayout(extractDir)) {
    return extractDir;
  }

  const entries = fs.readdirSync(extractDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory());
  if (dirs.length === 1) {
    const nested = path.join(extractDir, dirs[0]!.name);
    if (hasLayout(nested)) {
      return nested;
    }
  }

  throw new Error(
    `Extracted archive at ${extractDir} is missing required runtime/ and app/ directories.`,
  );
}

export function extractReleaseArchive(
  archivePath: string,
  archiveType: "zip" | "tar.gz",
  destDir: string,
): string {
  fs.mkdirSync(destDir, { recursive: true });
  if (archiveType === "tar.gz") {
    execFileSync("tar", ["-xzf", archivePath, "-C", destDir], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
  } else if (process.platform === "win32") {
    try {
      execFileSync("tar.exe", ["-xf", archivePath, "-C", destDir], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch {
      const escapedSrc = archivePath.replace(/'/g, "''");
      const escapedDst = destDir.replace(/'/g, "''");
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDst}' -Force`,
        ],
        {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        },
      );
    }
  } else {
    try {
      execFileSync("unzip", ["-q", archivePath, "-d", destDir], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch {
      execFileSync("tar", ["-xf", archivePath, "-C", destDir], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    }
  }

  return findStagedRoot(destDir);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveRuntimeNodeBinary(versionDir: string): string {
  const winNode = path.join(versionDir, "runtime", "node.exe");
  const posixNode = path.join(versionDir, "runtime", "node");
  if (process.platform === "win32") {
    return fs.existsSync(winNode) ? winNode : posixNode;
  }
  return fs.existsSync(posixNode) ? posixNode : winNode;
}

export function smokeTestVersionDir(
  versionDir: string,
  expectedVersion: string,
): { ok: true } | { ok: false; error: string } {
  const nodeBin = resolveRuntimeNodeBinary(versionDir);
  const entryJs = path.join(versionDir, "app", "dist", "bin", "zimo.js");

  if (!fs.existsSync(nodeBin)) {
    return { ok: false, error: `Missing runtime binary: ${nodeBin}` };
  }
  if (!fs.existsSync(entryJs)) {
    return { ok: false, error: `Missing CLI entry: ${entryJs}` };
  }

  if (process.platform !== "win32") {
    try {
      fs.chmodSync(nodeBin, 0o755);
      fs.chmodSync(entryJs, 0o755);
    } catch {
      // Best-effort chmod.
    }
  }

  const res = spawnSync(
    nodeBin,
    ["--no-warnings=ExperimentalWarning", entryJs, "--version"],
    {
      encoding: "utf8",
      timeout: SMOKE_TEST_TIMEOUT_MS,
      windowsHide: true,
      env: {
        ...process.env,
        ZIMO_NO_UPDATE_CHECK: "1",
        ZIMO_DISABLE_AUTO_UPDATE: "1",
      },
    },
  );

  if (res.error) {
    return { ok: false, error: `Smoke test failed to start: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    return {
      ok: false,
      error: `Smoke test exited with status ${String(res.status)}${detail ? `: ${detail}` : ""}`,
    };
  }

  const out = (res.stdout ?? "").trim();
  const verPattern = new RegExp(`(?:^|\\s)v?${escapeRegExp(expectedVersion)}(?:$|\\s)`);
  if (!verPattern.test(out)) {
    return {
      ok: false,
      error: `Smoke test version mismatch: expected ${expectedVersion}, got "${out}"`,
    };
  }

  return { ok: true };
}

function moveDir(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EXDEV") {
      fs.cpSync(src, dest, { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

export function pruneOldVersions(
  installDir: string,
  keepVersions: ReadonlySet<string>,
): string[] {
  const versionsDir = path.join(installDir, "versions");
  if (!fs.existsSync(versionsDir)) {
    return [];
  }
  const removed: string[] = [];
  for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isValidSemver(entry.name)) {
      continue;
    }
    if (keepVersions.has(entry.name)) {
      continue;
    }
    const targetPath = path.join(versionsDir, entry.name);
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      removed.push(entry.name);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        // Locked by another running zimo process (common on Windows).
        continue;
      }
    }
  }
  return removed;
}

export async function checkForUpdate(
  options: UpdateBaseOptions & { targetVersion?: string } = {},
): Promise<CheckForUpdateResult> {
  const env = options.env ?? process.env;
  const context = detectInstallContext(options);
  const target = options.target ?? resolveReleaseTarget();
  const baseVersion = context.activeVersion ?? context.runningVersion;
  const prevState = readUpdateState(context.installDir);
  const nowIso = new Date().toISOString();

  if (!target) {
    const error = `Unsupported platform/architecture: ${process.platform}-${process.arch}`;
    return {
      status: "error",
      currentVersion: context.runningVersion,
      activeVersion: context.activeVersion,
      error,
    };
  }

  try {
    const { manifest, manifestUrl } = await fetchRemoteRelease(options, context);
    const asset = manifest.assets[target];
    if (!asset) {
      const error = `Release v${manifest.version} does not provide an asset for ${target}`;
      writeUpdateStateAtomic(context.installDir, {
        ...prevState,
        lastCheckedAt: nowIso,
        lastCheckResult: "error",
        lastError: error,
      });
      return {
        status: "error",
        currentVersion: context.runningVersion,
        activeVersion: context.activeVersion,
        latestVersion: manifest.version,
        target,
        manifest,
        manifestUrl,
        error,
      };
    }

    const available = isNewerVersion(manifest.version, baseVersion);
    writeUpdateStateAtomic(context.installDir, {
      ...prevState,
      lastCheckedAt: nowIso,
      lastCheckResult: available ? "update-available" : "up-to-date",
      latestVersion: manifest.version,
      lastError: null,
    });

    return {
      status: available ? "update-available" : "up-to-date",
      currentVersion: context.runningVersion,
      activeVersion: context.activeVersion,
      latestVersion: manifest.version,
      target,
      asset,
      manifest,
      manifestUrl,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    try {
      writeUpdateStateAtomic(context.installDir, {
        ...prevState,
        lastCheckedAt: nowIso,
        lastCheckResult: "error",
        lastError: error,
      });
    } catch {
      // Best-effort state persistence.
    }
    return {
      status: "error",
      currentVersion: context.runningVersion,
      activeVersion: context.activeVersion,
      target,
      error,
    };
  }
}

export async function performUpdate(
  options: PerformUpdateOptions = {},
): Promise<PerformUpdateResult> {
  const env = options.env ?? process.env;
  const repo = resolveRepo(options.repo, env);
  const context = detectInstallContext(options);
  const baseVersion = context.activeVersion ?? context.runningVersion;
  const emit = (msg: string): void => {
    if (!options.silent) {
      options.onProgress?.(msg);
    }
  };

  if (options.checkOnly) {
    const check = await checkForUpdate(options);
    return {
      status: check.status,
      currentVersion: context.runningVersion,
      previousVersion: context.previousVersion,
      activeVersion: context.activeVersion,
      ...(check.latestVersion ? { targetVersion: check.latestVersion } : {}),
      ...(check.manifestUrl ? { manifestUrl: check.manifestUrl } : {}),
      ...(check.error ? { error: check.error } : {}),
    };
  }

  const target = options.target ?? resolveReleaseTarget();
  if (!target) {
    return {
      status: "error",
      currentVersion: context.runningVersion,
      previousVersion: context.previousVersion,
      activeVersion: context.activeVersion,
      error: `Unsupported platform/architecture: ${process.platform}-${process.arch}`,
    };
  }

  const lock = acquireUpdateLock(
    context.installDir,
    options.background ? "background" : "foreground",
  );
  if (!lock) {
    return {
      status: "locked",
      currentVersion: context.runningVersion,
      previousVersion: context.previousVersion,
      activeVersion: context.activeVersion,
      error: "Another zimo update process is already running.",
    };
  }

  const tmpDir = getTmpDir(context.installDir);
  let archivePath: string | null = null;
  let extractDir: string | null = null;
  let backupDir: string | null = null;
  let finalVersionDir: string | null = null;
  let committed = false;

  try {
    const prevState = readUpdateState(context.installDir);
    const nowIso = new Date().toISOString();
    const explicitTargetVersion = options.targetVersion
      ? normalizeVersionInput(options.targetVersion)
      : undefined;

    emit("Checking for updates...");
    const release = await fetchRemoteRelease(
      { ...options, targetVersion: explicitTargetVersion },
      context,
    );
    const { manifest, manifestUrl, githubToken, apiAssetUrls } = release;
    const targetVer = manifest.version;

    if (explicitTargetVersion && targetVer !== explicitTargetVersion) {
      throw new Error(
        `Manifest version mismatch: requested ${explicitTargetVersion}, got ${targetVer}`,
      );
    }

    if (
      !explicitTargetVersion &&
      !options.force &&
      compareSemver(targetVer, baseVersion) <= 0
    ) {
      writeUpdateStateAtomic(context.installDir, {
        ...prevState,
        lastCheckedAt: nowIso,
        lastCheckResult: "up-to-date",
        latestVersion: targetVer,
        lastError: null,
      });
      return {
        status: "up-to-date",
        currentVersion: context.runningVersion,
        previousVersion: context.previousVersion,
        activeVersion: context.activeVersion,
        targetVersion: targetVer,
        manifestUrl,
      };
    }

    const asset = manifest.assets[target];
    if (!asset) {
      throw new Error(`Release v${targetVer} does not provide an asset for ${target}`);
    }

    finalVersionDir = path.join(context.versionsDir, targetVer);

    if (fs.existsSync(finalVersionDir)) {
      if (context.managed && targetVer === context.runningVersion) {
        throw new Error(
          `Cannot overwrite the currently running version (${targetVer}) in place.`,
        );
      }
      if (!options.force) {
        const existingSmoke = smokeTestVersionDir(finalVersionDir, targetVer);
        if (existingSmoke.ok) {
          emit(`Version ${targetVer} is already installed; activating...`);
          writeManagedShims(context.installDir);
          const prevActive = context.activeVersion;
          const previousVersion =
            prevActive && prevActive !== targetVer
              ? prevActive
              : context.currentPointer?.previousVersion;
          writeCurrentPointerAtomic(context.installDir, {
            schemaVersion: 1,
            version: targetVer,
            ...(previousVersion ? { previousVersion } : {}),
            channel: manifest.channel,
            repo,
            updatedAt: new Date().toISOString(),
          });
          const keep = new Set<string>([targetVer, context.runningVersion]);
          if (previousVersion) {
            keep.add(previousVersion);
          }
          pruneOldVersions(context.installDir, keep);
          writeUpdateStateAtomic(context.installDir, {
            ...prevState,
            lastCheckedAt: nowIso,
            lastCheckResult: "updated",
            latestVersion: targetVer,
            stagedVersion: targetVer,
            lastAppliedAt: new Date().toISOString(),
            lastError: null,
          });
          committed = true;
          return {
            status: "updated",
            currentVersion: context.runningVersion,
            previousVersion: previousVersion ?? null,
            activeVersion: targetVer,
            targetVersion: targetVer,
            manifestUrl,
          };
        }
      }
    }

    fs.mkdirSync(tmpDir, { recursive: true });
    const stamp = `${process.pid}-${Date.now()}`;
    const safeFileName = path.basename(asset.fileName);
    archivePath = path.join(tmpDir, `${stamp}-${safeFileName}`);
    extractDir = path.join(tmpDir, `extract-${targetVer}-${stamp}`);

    const downloadUrl =
      githubToken && apiAssetUrls?.get(asset.fileName)
        ? apiAssetUrls.get(asset.fileName)!
        : asset.url;
    const downloadHeaders: Record<string, string> = {
      "User-Agent": `zimo-updater/${context.runningVersion}`,
      ...(githubToken
        ? {
            Accept: "application/octet-stream",
            Authorization: `Bearer ${githubToken}`,
          }
        : {}),
    };

    emit(`Downloading zimo v${targetVer} (${target})...`);
    const downloadTimeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    const { sha256, size } = await downloadToFileWithSha256(
      downloadUrl,
      archivePath,
      downloadHeaders,
      downloadTimeoutMs,
      env,
    );

    if (sha256.toLowerCase() !== asset.sha256.toLowerCase()) {
      throw new Error(
        `SHA-256 verification failed for ${asset.fileName}: expected ${asset.sha256.toLowerCase()}, got ${sha256.toLowerCase()}`,
      );
    }
    if (asset.size !== undefined && size !== asset.size) {
      throw new Error(
        `Size verification failed for ${asset.fileName}: expected ${asset.size} bytes, got ${size} bytes`,
      );
    }

    emit(`Extracting zimo v${targetVer}...`);
    const stagedRoot = extractReleaseArchive(archivePath, asset.archiveType, extractDir);

    fs.mkdirSync(context.versionsDir, { recursive: true });
    if (fs.existsSync(finalVersionDir)) {
      backupDir = path.join(tmpDir, `backup-${targetVer}-${stamp}`);
      moveDir(finalVersionDir, backupDir);
    }
    moveDir(stagedRoot, finalVersionDir);

    emit(`Verifying zimo v${targetVer}...`);
    const smoke = smokeTestVersionDir(finalVersionDir, targetVer);
    if (!smoke.ok) {
      try {
        fs.rmSync(finalVersionDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
      if (backupDir && fs.existsSync(backupDir)) {
        try {
          moveDir(backupDir, finalVersionDir);
          backupDir = null;
        } catch {
          // Ignore restore failure; report original smoke test error.
        }
      }
      throw new Error(smoke.error);
    }

    writeManagedShims(context.installDir);
    const prevActive = context.activeVersion;
    const previousVersion =
      prevActive && prevActive !== targetVer
        ? prevActive
        : context.currentPointer?.previousVersion;

    writeCurrentPointerAtomic(context.installDir, {
      schemaVersion: 1,
      version: targetVer,
      ...(previousVersion ? { previousVersion } : {}),
      channel: manifest.channel,
      repo,
      updatedAt: new Date().toISOString(),
    });
    committed = true;

    const keep = new Set<string>([targetVer, context.runningVersion]);
    if (previousVersion) {
      keep.add(previousVersion);
    }
    pruneOldVersions(context.installDir, keep);

    writeUpdateStateAtomic(context.installDir, {
      ...prevState,
      lastCheckedAt: nowIso,
      lastCheckResult: "updated",
      latestVersion: targetVer,
      stagedVersion: targetVer,
      lastAppliedAt: new Date().toISOString(),
      lastError: null,
    });

    emit(`Updated zimo to v${targetVer}.`);
    return {
      status: "updated",
      currentVersion: context.runningVersion,
      previousVersion: previousVersion ?? null,
      activeVersion: targetVer,
      targetVersion: targetVer,
      manifestUrl,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (!committed && backupDir && finalVersionDir && fs.existsSync(backupDir) && !fs.existsSync(finalVersionDir)) {
      try {
        moveDir(backupDir, finalVersionDir);
        backupDir = null;
      } catch {
        // Best-effort restore.
      }
    }
    try {
      const prevState = readUpdateState(context.installDir);
      writeUpdateStateAtomic(context.installDir, {
        ...prevState,
        lastCheckedAt: new Date().toISOString(),
        lastCheckResult: "error",
        lastError: error,
      });
    } catch {
      // Best-effort state persistence.
    }
    return {
      status: "error",
      currentVersion: context.runningVersion,
      previousVersion: context.previousVersion,
      activeVersion: context.activeVersion,
      error,
    };
  } finally {
    if (archivePath) {
      try {
        fs.rmSync(archivePath, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    if (extractDir) {
      try {
        fs.rmSync(extractDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    if (backupDir) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    lock.release();
  }
}

export function rollbackUpdate(
  options: UpdateBaseOptions & { targetVersion?: string } = {},
): RollbackUpdateResult {
  const context = detectInstallContext(options);
  const env = options.env ?? process.env;
  const repo = resolveRepo(options.repo, env);
  const currentActive = context.activeVersion;
  const targetVer = options.targetVersion
    ? normalizeVersionInput(options.targetVersion)
    : context.previousVersion;

  if (!targetVer) {
    return {
      status: "error",
      previousVersion: context.previousVersion,
      activeVersion: currentActive,
      error: "No previous version recorded for rollback.",
    };
  }

  const versionDir = path.join(context.versionsDir, targetVer);
  if (!fs.existsSync(versionDir)) {
    return {
      status: "error",
      previousVersion: context.previousVersion,
      activeVersion: currentActive,
      error: `Rollback target version v${targetVer} is not installed at ${versionDir}.`,
    };
  }

  const smoke = smokeTestVersionDir(versionDir, targetVer);
  if (!smoke.ok) {
    return {
      status: "error",
      previousVersion: context.previousVersion,
      activeVersion: currentActive,
      error: `Rollback target v${targetVer} failed verification: ${smoke.error}`,
    };
  }

  const lock = acquireUpdateLock(context.installDir, "foreground");
  if (!lock) {
    return {
      status: "error",
      previousVersion: context.previousVersion,
      activeVersion: currentActive,
      error: "Another zimo update process is already running.",
    };
  }

  try {
    writeManagedShims(context.installDir);
    const nextPrevious =
      currentActive && currentActive !== targetVer ? currentActive : undefined;
    writeCurrentPointerAtomic(context.installDir, {
      schemaVersion: 1,
      version: targetVer,
      ...(nextPrevious ? { previousVersion: nextPrevious } : {}),
      channel: context.currentPointer?.channel ?? "stable",
      repo: context.currentPointer?.repo ?? repo,
      updatedAt: new Date().toISOString(),
    });
    const prevState = readUpdateState(context.installDir);
    writeUpdateStateAtomic(context.installDir, {
      ...prevState,
      stagedVersion: targetVer,
      lastAppliedAt: new Date().toISOString(),
      lastError: null,
    });
    return {
      status: "rolled-back",
      previousVersion: nextPrevious ?? null,
      activeVersion: targetVer,
    };
  } finally {
    lock.release();
  }
}

export function setAutoUpdateEnabled(installDir: string, enabled: boolean): UpdateState {
  const prevState = readUpdateState(installDir);
  const nextState: UpdateState = {
    ...prevState,
    autoUpdateEnabled: enabled,
  };
  writeUpdateStateAtomic(installDir, nextState);
  return nextState;
}

export function getUpdateStatus(options: UpdateBaseOptions = {}): UpdateStatusReport {
  const env = options.env ?? process.env;
  const context = detectInstallContext(options);
  const state = readUpdateState(context.installDir);
  const pendingRestartVersion =
    context.managed &&
    context.activeVersion &&
    isNewerVersion(context.activeVersion, context.runningVersion)
      ? context.activeVersion
      : null;

  return {
    managed: context.managed,
    installDir: context.installDir,
    runningVersion: context.runningVersion,
    activeVersion: context.activeVersion,
    previousVersion: context.previousVersion,
    installedVersions: context.installedVersions,
    target: options.target ?? resolveReleaseTarget(),
    repo: context.currentPointer?.repo ?? resolveRepo(options.repo, env),
    autoUpdateEnabled: state.autoUpdateEnabled,
    lockActive: isUpdateLockActive(context.installDir),
    pendingRestartVersion,
    lastCheckedAt: state.lastCheckedAt ?? null,
    lastCheckResult: state.lastCheckResult ?? null,
    latestVersion: state.latestVersion ?? null,
    stagedVersion: state.stagedVersion ?? null,
    lastAppliedAt: state.lastAppliedAt ?? null,
    lastError: state.lastError ?? null,
  };
}

export function maybeSpawnBackgroundUpdate(
  options: MaybeSpawnBackgroundUpdateOptions = {},
): BackgroundUpdateDecision {
  const env = options.env ?? process.env;
  const context = detectInstallContext(options);
  const state = readUpdateState(context.installDir);
  const pendingRestartVersion =
    context.managed &&
    context.activeVersion &&
    isNewerVersion(context.activeVersion, context.runningVersion)
      ? context.activeVersion
      : null;

  if (
    env["ZIMO_DISABLE_AUTO_UPDATE"] === "1" ||
    env["ZIMO_NO_UPDATE_CHECK"] === "1"
  ) {
    return { spawned: false, pendingRestartVersion, reason: "disabled-by-env" };
  }
  if (env["CI"] === "1" || env["CI"] === "true") {
    return { spawned: false, pendingRestartVersion, reason: "ci-environment" };
  }
  if (state.autoUpdateEnabled === false) {
    return { spawned: false, pendingRestartVersion, reason: "disabled-in-state" };
  }
  if (!context.managed && env["ZIMO_FORCE_AUTO_UPDATE"] !== "1") {
    return { spawned: false, pendingRestartVersion, reason: "unmanaged-install" };
  }
  if (!fs.existsSync(context.entryScriptPath)) {
    return { spawned: false, pendingRestartVersion, reason: "missing-entrypoint" };
  }
  if (isUpdateLockActive(context.installDir)) {
    return { spawned: false, pendingRestartVersion, reason: "lock-active" };
  }

  const parsedEnvInterval = Number.parseInt(env["ZIMO_AUTO_UPDATE_INTERVAL_MS"] ?? "", 10);
  const intervalMs =
    options.intervalMs ??
    (Number.isFinite(parsedEnvInterval) && parsedEnvInterval >= 0
      ? parsedEnvInterval
      : DEFAULT_UPDATE_CHECK_INTERVAL_MS);

  if (state.lastCheckedAt && intervalMs > 0) {
    const lastMs = Date.parse(state.lastCheckedAt);
    if (Number.isFinite(lastMs) && Date.now() - lastMs < intervalMs) {
      return { spawned: false, pendingRestartVersion, reason: "within-interval" };
    }
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    ZIMO_INSTALL_DIR: context.installDir,
    ZIMO_MANAGED_VERSION: context.runningVersion,
    ZIMO_NO_UPDATE_CHECK: "1",
    ZIMO_DISABLE_AUTO_UPDATE: "1",
  };
  if (options.manifestUrl) {
    childEnv["ZIMO_UPDATE_MANIFEST_URL"] = options.manifestUrl;
  }
  if (options.releaseBaseUrl) {
    childEnv["ZIMO_RELEASE_BASE_URL"] = options.releaseBaseUrl;
  }
  if (options.repo) {
    childEnv["ZIMO_GITHUB_REPO"] = options.repo;
  }

  const child = spawn(
    process.execPath,
    [
      "--no-warnings=ExperimentalWarning",
      context.entryScriptPath,
      "__bg-update",
      "--zimo-home",
      options.zimoHome ?? context.installDir,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv,
    },
  );
  child.unref();

  return { spawned: true, pendingRestartVersion };
}

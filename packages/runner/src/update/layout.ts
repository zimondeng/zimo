import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveZimoHome } from "../config/config.js";
import { compareSemver, isValidSemver } from "./semver.js";
import {
  CurrentPointerSchema,
  STALE_UPDATE_LOCK_MS,
  UpdateLockPayloadSchema,
  UpdateStateSchema,
  type CurrentPointer,
  type ReleaseTarget,
  type UpdateState,
} from "./types.js";

export interface InstallContext {
  installDir: string;
  managed: boolean;
  runningVersion: string;
  activeVersion: string | null;
  previousVersion: string | null;
  installedVersions: string[];
  currentPointer: CurrentPointer | null;
  entryScriptPath: string;
  binDir: string;
  versionsDir: string;
}

export interface DetectInstallContextOptions {
  installDir?: string;
  zimoHome?: string;
  env?: NodeJS.ProcessEnv;
  entryScriptPath?: string;
  runningVersion?: string;
}

export interface UpdateLockHandle {
  release(): void;
}

const MANAGED_ENTRY_RE = /^(.*)[/\\]versions[/\\]([^/\\]+)[/\\]app[/\\]dist[/\\]bin[/\\]zimo\.js$/i;

export function resolveReleaseTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseTarget | null {
  if (platform === "win32" && arch === "x64") {
    return "win32-x64";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "darwin-arm64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "darwin-x64";
  }
  if (platform === "linux" && arch === "x64") {
    return "linux-x64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "linux-arm64";
  }
  return null;
}

export function resolveRunnerPackageVersion(fromUrl: string = import.meta.url): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", fromUrl));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && isValidSemver(parsed.version)) {
      return parsed.version;
    }
  } catch {
    // Fall back to default package version.
  }
  return "0.1.0";
}

export function getBinDir(installDir: string): string {
  return path.join(installDir, "bin");
}

export function getVersionsDir(installDir: string): string {
  return path.join(installDir, "versions");
}

export function getCurrentPointerPath(installDir: string): string {
  return path.join(installDir, "current.json");
}

export function getCurrentVersionPath(installDir: string): string {
  return path.join(installDir, "current-version");
}

export function getUpdateStatePath(installDir: string): string {
  return path.join(installDir, "update-state.json");
}

export function getUpdateLockPath(installDir: string): string {
  return path.join(installDir, "update.lock");
}

export function getTmpDir(installDir: string): string {
  return path.join(installDir, "tmp");
}

export function writeFileAtomic(
  filePath: string,
  content: string | Buffer,
  mode?: number,
): void {
  const parentDir = path.dirname(filePath);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content);
    if (mode !== undefined && process.platform !== "win32") {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function readCurrentPointer(installDir: string): CurrentPointer | null {
  const pointerPath = getCurrentPointerPath(installDir);
  if (!fs.existsSync(pointerPath)) {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
    const parsed = CurrentPointerSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function readActiveVersion(installDir: string): string | null {
  const versionPath = getCurrentVersionPath(installDir);
  if (fs.existsSync(versionPath)) {
    try {
      const value = fs.readFileSync(versionPath, "utf8").trim();
      if (isValidSemver(value)) {
        return value;
      }
    } catch {
      // Fall through to current.json.
    }
  }
  return readCurrentPointer(installDir)?.version ?? null;
}

export function writeCurrentPointerAtomic(
  installDir: string,
  pointer: CurrentPointer,
): void {
  const validated = CurrentPointerSchema.parse(pointer);
  writeFileAtomic(
    getCurrentPointerPath(installDir),
    `${JSON.stringify(validated, null, 2)}\n`,
  );
  writeFileAtomic(getCurrentVersionPath(installDir), `${validated.version}\n`);
}

export function readUpdateState(installDir: string): UpdateState {
  const statePath = getUpdateStatePath(installDir);
  if (!fs.existsSync(statePath)) {
    return { schemaVersion: 1, autoUpdateEnabled: true };
  }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const parsed = UpdateStateSchema.safeParse(raw);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Return default state if corrupted.
  }
  return { schemaVersion: 1, autoUpdateEnabled: true };
}

export function writeUpdateStateAtomic(
  installDir: string,
  state: UpdateState,
): void {
  const validated = UpdateStateSchema.parse(state);
  writeFileAtomic(
    getUpdateStatePath(installDir),
    `${JSON.stringify(validated, null, 2)}\n`,
  );
}

export function listInstalledVersions(installDir: string): string[] {
  const versionsDir = getVersionsDir(installDir);
  if (!fs.existsSync(versionsDir)) {
    return [];
  }
  try {
    const entries = fs.readdirSync(versionsDir, { withFileTypes: true });
    const versions: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && isValidSemver(entry.name)) {
        versions.push(entry.name);
      }
    }
    versions.sort((a, b) => compareSemver(b, a));
    return versions;
  } catch {
    return [];
  }
}

function defaultEntryScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "../bin/zimo.js");
}

function matchManagedEntryPath(entryPath: string): { root: string; version: string } | null {
  const resolved = path.resolve(entryPath);
  const match = MANAGED_ENTRY_RE.exec(resolved);
  if (!match) {
    return null;
  }
  const root = match[1];
  const version = match[2];
  if (!root || !version || !isValidSemver(version)) {
    return null;
  }
  return { root: path.resolve(root), version };
}

export function detectInstallContext(
  options: DetectInstallContextOptions = {},
): InstallContext {
  const env = options.env ?? process.env;
  const entryScriptPath = path.resolve(options.entryScriptPath ?? defaultEntryScriptPath());
  const managedMatch = matchManagedEntryPath(entryScriptPath);

  const envInstallDir = env["ZIMO_INSTALL_DIR"]?.trim();
  const installDir = path.resolve(
    options.installDir?.trim() ||
      envInstallDir ||
      managedMatch?.root ||
      resolveZimoHome(options.zimoHome, env),
  );

  const versionsDir = getVersionsDir(installDir);
  const binDir = getBinDir(installDir);
  const hasManagedLayout =
    fs.existsSync(getCurrentVersionPath(installDir)) && fs.existsSync(versionsDir);
  const managed = Boolean(envInstallDir || managedMatch || hasManagedLayout);

  const envManagedVersion = env["ZIMO_MANAGED_VERSION"]?.trim();
  const runningVersion =
    options.runningVersion && isValidSemver(options.runningVersion)
      ? options.runningVersion
      : managedMatch?.version ??
        (envManagedVersion && isValidSemver(envManagedVersion)
          ? envManagedVersion
          : resolveRunnerPackageVersion());

  const currentPointer = readCurrentPointer(installDir);
  const activeVersion = readActiveVersion(installDir);
  const previousVersion = currentPointer?.previousVersion ?? null;
  const installedVersions = listInstalledVersions(installDir);

  return {
    installDir,
    managed,
    runningVersion,
    activeVersion,
    previousVersion,
    installedVersions,
    currentPointer,
    entryScriptPath,
    binDir,
    versionsDir,
  };
}

export interface RenderedShims {
  cmd: string;
  ps1: string;
  sh: string;
}

export function renderShims(): RenderedShims {
  const cmd = [
    "@ECHO off",
    "SETLOCAL",
    'for %%I in ("%~dp0..") do set "ZIMO_ROOT=%%~fI"',
    'set "ZIMO_CUR_FILE=%ZIMO_ROOT%\\current-version"',
    'if not exist "%ZIMO_CUR_FILE%" (',
    '  echo zimo installation is incomplete: missing "%ZIMO_CUR_FILE%" 1>&2',
    "  exit /b 1",
    ")",
    'set "ZIMO_ACTIVE_VER="',
    'set /p ZIMO_ACTIVE_VER=<"%ZIMO_CUR_FILE%"',
    'if not defined ZIMO_ACTIVE_VER (',
    '  echo zimo installation is incomplete: empty "%ZIMO_CUR_FILE%" 1>&2',
    "  exit /b 1",
    ")",
    'set "ZIMO_ACTIVE_VER=%ZIMO_ACTIVE_VER: =%"',
    'set "ZIMO_NODE=%ZIMO_ROOT%\\versions\\%ZIMO_ACTIVE_VER%\\runtime\\node.exe"',
    'set "ZIMO_ENTRY=%ZIMO_ROOT%\\versions\\%ZIMO_ACTIVE_VER%\\app\\dist\\bin\\zimo.js"',
    'if not exist "%ZIMO_NODE%" (',
    '  echo zimo runtime not found: "%ZIMO_NODE%" 1>&2',
    "  exit /b 1",
    ")",
    'if not exist "%ZIMO_ENTRY%" (',
    '  echo zimo entrypoint not found: "%ZIMO_ENTRY%" 1>&2',
    "  exit /b 1",
    ")",
    'set "ZIMO_INSTALL_DIR=%ZIMO_ROOT%"',
    'set "ZIMO_MANAGED_VERSION=%ZIMO_ACTIVE_VER%"',
    'if not defined NODE_USE_ENV_PROXY set "NODE_USE_ENV_PROXY=1"',
    '"%ZIMO_NODE%" --no-warnings=ExperimentalWarning "%ZIMO_ENTRY%" %*',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");

  const ps1 = [
    "#!/usr/bin/env pwsh",
    '$zimoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)',
    '$curFile = Join-Path $zimoRoot "current-version"',
    'if (-not (Test-Path -LiteralPath $curFile)) {',
    '  [Console]::Error.WriteLine("zimo installation is incomplete: missing $curFile")',
    "  exit 1",
    "}",
    '$activeVer = (Get-Content -LiteralPath $curFile -Raw).Trim()',
    'if ([string]::IsNullOrWhiteSpace($activeVer)) {',
    '  [Console]::Error.WriteLine("zimo installation is incomplete: empty $curFile")',
    "  exit 1",
    "}",
    '$nodeBin = Join-Path $zimoRoot "versions\\$activeVer\\runtime\\node.exe"',
    'if (-not (Test-Path -LiteralPath $nodeBin)) {',
    '  $nodeBin = Join-Path $zimoRoot "versions/$activeVer/runtime/node"',
    "}",
    '$entryJs = Join-Path $zimoRoot "versions\\$activeVer\\app\\dist\\bin\\zimo.js"',
    'if (-not (Test-Path -LiteralPath $nodeBin)) {',
    '  [Console]::Error.WriteLine("zimo runtime not found: $nodeBin")',
    "  exit 1",
    "}",
    'if (-not (Test-Path -LiteralPath $entryJs)) {',
    '  [Console]::Error.WriteLine("zimo entrypoint not found: $entryJs")',
    "  exit 1",
    "}",
    '$env:ZIMO_INSTALL_DIR = $zimoRoot',
    '$env:ZIMO_MANAGED_VERSION = $activeVer',
    'if (-not $env:NODE_USE_ENV_PROXY) { $env:NODE_USE_ENV_PROXY = "1" }',
    '& $nodeBin --no-warnings=ExperimentalWarning $entryJs @args',
    "exit $LASTEXITCODE",
    "",
  ].join("\n");

  const sh = [
    "#!/bin/sh",
    "set -eu",
    'SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'ZIMO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"',
    'CUR_FILE="$ZIMO_ROOT/current-version"',
    'if [ ! -f "$CUR_FILE" ]; then',
    '  printf \'zimo installation is incomplete: missing %s\\n\' "$CUR_FILE" >&2',
    "  exit 1",
    "fi",
    'ACTIVE_VER="$(tr -d \'\\r\\n \' < "$CUR_FILE")"',
    'if [ -z "$ACTIVE_VER" ]; then',
    '  printf \'zimo installation is incomplete: empty %s\\n\' "$CUR_FILE" >&2',
    "  exit 1",
    "fi",
    'NODE_BIN="$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node"',
    'if [ ! -f "$NODE_BIN" ] && [ -f "$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node.exe" ]; then',
    '  NODE_BIN="$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node.exe"',
    "fi",
    'ENTRY_JS="$ZIMO_ROOT/versions/$ACTIVE_VER/app/dist/bin/zimo.js"',
    'if [ ! -f "$NODE_BIN" ]; then',
    '  printf \'zimo runtime not found: %s\\n\' "$NODE_BIN" >&2',
    "  exit 1",
    "fi",
    'if [ ! -f "$ENTRY_JS" ]; then',
    '  printf \'zimo entrypoint not found: %s\\n\' "$ENTRY_JS" >&2',
    "  exit 1",
    "fi",
    'export ZIMO_INSTALL_DIR="$ZIMO_ROOT"',
    'export ZIMO_MANAGED_VERSION="$ACTIVE_VER"',
    'export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"',
    'exec "$NODE_BIN" --no-warnings=ExperimentalWarning "$ENTRY_JS" "$@"',
    "",
  ].join("\n");

  return { cmd, ps1, sh };
}

function writeIfChanged(filePath: string, content: string, mode?: number): void {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === content) {
      if (mode !== undefined && process.platform !== "win32") {
        fs.chmodSync(filePath, mode);
      }
      return;
    }
  } catch {
    // Rewrite below.
  }
  writeFileAtomic(filePath, content, mode);
}

export function writeManagedShims(installDir: string): {
  cmdPath: string;
  ps1Path: string;
  shPath: string;
} {
  const binDir = getBinDir(installDir);
  fs.mkdirSync(binDir, { recursive: true });
  const shims = renderShims();
  const cmdPath = path.join(binDir, "zimo.cmd");
  const ps1Path = path.join(binDir, "zimo.ps1");
  const shPath = path.join(binDir, "zimo");

  writeIfChanged(cmdPath, shims.cmd);
  writeIfChanged(ps1Path, shims.ps1);
  writeIfChanged(shPath, shims.sh, 0o755);

  return { cmdPath, ps1Path, shPath };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      return true;
    }
    return false;
  }
}

function isLockStale(lockPath: string): boolean {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const parsed = UpdateLockPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      return true;
    }
    const startedMs = Date.parse(parsed.data.startedAt);
    if (!Number.isFinite(startedMs) || Date.now() - startedMs > STALE_UPDATE_LOCK_MS) {
      return true;
    }
    if (!isProcessAlive(parsed.data.pid)) {
      return true;
    }
    return false;
  } catch {
    try {
      const stat = fs.statSync(lockPath);
      return Date.now() - stat.mtimeMs > STALE_UPDATE_LOCK_MS;
    } catch {
      return true;
    }
  }
}

export function isUpdateLockActive(installDir: string): boolean {
  const lockPath = getUpdateLockPath(installDir);
  if (!fs.existsSync(lockPath)) {
    return false;
  }
  return !isLockStale(lockPath);
}

export function acquireUpdateLock(
  installDir: string,
  mode: "foreground" | "background",
): UpdateLockHandle | null {
  const lockPath = getUpdateLockPath(installDir);
  fs.mkdirSync(installDir, { recursive: true });

  const payload = `${JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    mode,
  })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        release(): void {
          if (released) {
            return;
          }
          released = true;
          try {
            if (fs.existsSync(lockPath)) {
              const raw: unknown = JSON.parse(fs.readFileSync(lockPath, "utf8"));
              const parsed = UpdateLockPayloadSchema.safeParse(raw);
              if (!parsed.success || parsed.data.pid === process.pid) {
                fs.unlinkSync(lockPath);
              }
            }
          } catch {
            // Best-effort unlock.
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      if (attempt === 0 && isLockStale(lockPath)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process may have already removed or replaced it.
        }
        continue;
      }
      return null;
    }
  }

  return null;
}

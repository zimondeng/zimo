import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireUpdateLock,
  compareSemver,
  detectInstallContext,
  getCurrentVersionPath,
  getUpdateLockPath,
  isNewerVersion,
  isUpdateLockActive,
  isValidSemver,
  maybeSpawnBackgroundUpdate,
  normalizeVersionInput,
  performUpdate,
  readActiveVersion,
  readCurrentPointer,
  readUpdateState,
  resolveReleaseTarget,
  rollbackUpdate,
  setAutoUpdateEnabled,
  writeCurrentPointerAtomic,
  writeManagedShims,
} from "../update/index.js";

const runnerDistEntry = fileURLToPath(
  new URL("../../dist/bin/zimo.js", import.meta.url),
);

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows locks during cleanup.
    }
  }
});

function createArchiveFile(
  stageDir: string,
  outFile: string,
  archiveType: "zip" | "tar.gz",
): { sha256: string; size: number } {
  if (archiveType === "tar.gz") {
    execFileSync("tar", ["-czf", outFile, "-C", stageDir, "."], {
      windowsHide: true,
    });
  } else if (process.platform === "win32") {
    try {
      execFileSync(
        "tar.exe",
        ["-a", "--options", "zip:compression=store", "-cf", outFile, "-C", stageDir, "."],
        { windowsHide: true },
      );
    } catch {
      execFileSync("tar.exe", ["-a", "-cf", outFile, "-C", stageDir, "."], {
        windowsHide: true,
      });
    }
  } else {
    execFileSync("zip", ["-0", "-rq", outFile, "."], { cwd: stageDir });
  }
  const buf = fs.readFileSync(outFile);
  return {
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    size: buf.byteLength,
  };
}

function populateVersionSlot(
  slotDir: string,
  version: string,
  options: { exitCode?: number; printedVersion?: string; wrapInSubdir?: boolean } = {},
): void {
  const root = options.wrapInSubdir ? path.join(slotDir, `zimo-v${version}`) : slotDir;
  const runtimeDir = path.join(root, "runtime");
  const binDir = path.join(root, "app", "dist", "bin");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const nodeDest = path.join(
    runtimeDir,
    process.platform === "win32" ? "node.exe" : "node",
  );
  try {
    fs.linkSync(process.execPath, nodeDest);
  } catch {
    fs.copyFileSync(process.execPath, nodeDest);
  }

  const exitCode = options.exitCode ?? 0;
  const printed = options.printedVersion ?? version;
  const entryJs = path.join(binDir, "zimo.js");
  fs.writeFileSync(
    entryJs,
    `process.stdout.write("zimo ${printed}\\n");\nprocess.exitCode = ${exitCode};\n`,
    "utf8",
  );
}

async function startStaticServer(
  files: Map<string, { body: Buffer; contentType: string }>,
): Promise<{ baseUrl: string; hits: string[] }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    hits.push(reqPath);
    const entry = files.get(reqPath);
    if (!entry) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": entry.contentType });
    res.end(entry.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local test HTTP server");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, hits };
}

function buildReleaseArchive(
  workDir: string,
  version: string,
  archiveType: "zip" | "tar.gz",
  options: { exitCode?: number; printedVersion?: string; wrapInSubdir?: boolean } = {},
) {
  const stageDir = path.join(workDir, `stage-${version}-${Math.random().toString(16).slice(2, 6)}`);
  populateVersionSlot(stageDir, version, options);
  const fileName = `zimo-v${version}.${archiveType}`;
  const archivePath = path.join(workDir, fileName);
  const { sha256, size } = createArchiveFile(stageDir, archivePath, archiveType);
  return { fileName, archivePath, sha256, size };
}

function makeManifest(
  baseUrl: string,
  target: string,
  version: string,
  asset: { fileName: string; sha256: string; size: number },
  archiveType: "zip" | "tar.gz",
) {
  return {
    schemaVersion: 1,
    version,
    tag: `v${version}`,
    channel: "stable",
    publishedAt: "2026-12-26T00:00:00Z",
    minNodeMajor: 24,
    assets: {
      [target]: {
        fileName: asset.fileName,
        url: `${baseUrl}/${asset.fileName}`,
        sha256: asset.sha256,
        size: asset.size,
        archiveType,
      },
    },
  };
}

describe("semver utilities", () => {
  it("validates strict semver and rejects traversal or malformed strings", () => {
    expect(isValidSemver("0.1.0")).toBe(true);
    expect(isValidSemver("1.2.3-beta.1")).toBe(true);
    expect(isValidSemver("v0.1.0")).toBe(false);
    expect(isValidSemver("../0.1.0")).toBe(false);
    expect(isValidSemver("0.1.0/../../x")).toBe(false);
    expect(isValidSemver("0.1.0\\foo")).toBe(false);
    expect(isValidSemver(" 0.1.0")).toBe(false);
    expect(isValidSemver("")).toBe(false);

    expect(normalizeVersionInput("v0.2.3")).toBe("0.2.3");
    expect(normalizeVersionInput(" V1.0.0-rc.2 ")).toBe("1.0.0-rc.2");
    expect(() => normalizeVersionInput("../bad")).toThrow();
  });

  it("compares versions and prereleases per SemVer 2.0.0", () => {
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0);
    expect(compareSemver("0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("0.1.0-alpha.1", "0.1.0-alpha.2")).toBe(-1);
    expect(compareSemver("0.1.0-alpha.10", "0.1.0-alpha.2")).toBe(1);
    expect(compareSemver("0.1.0-alpha.1", "0.1.0-beta")).toBe(-1);
    expect(compareSemver("0.1.0-rc.1", "0.1.0")).toBe(-1);
    expect(isNewerVersion("0.2.0", "0.1.0")).toBe(true);
    expect(isNewerVersion("0.1.0", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.1.0-rc.1", "0.1.0")).toBe(false);
  });
});

describe("managed layout and locking", () => {
  it("writes current.json + current-version atomically and generates working shims", () => {
    const installDir = makeTempDir("zimo-layout-");
    populateVersionSlot(path.join(installDir, "versions", "0.1.0"), "0.1.0");
    writeCurrentPointerAtomic(installDir, {
      schemaVersion: 1,
      version: "0.1.0",
      channel: "stable",
      repo: "zimondeng/zimo",
      updatedAt: "2026-12-26T00:00:00Z",
    });

    expect(readActiveVersion(installDir)).toBe("0.1.0");
    expect(readCurrentPointer(installDir)?.version).toBe("0.1.0");
    expect(fs.readFileSync(getCurrentVersionPath(installDir), "utf8").trim()).toBe("0.1.0");

    const shims = writeManagedShims(installDir);
    expect(fs.existsSync(shims.cmdPath)).toBe(true);
    expect(fs.existsSync(shims.ps1Path)).toBe(true);
    expect(fs.existsSync(shims.shPath)).toBe(true);

    const ctx = detectInstallContext({
      installDir,
      entryScriptPath: path.join(installDir, "versions", "0.1.0", "app", "dist", "bin", "zimo.js"),
      env: {},
    });
    expect(ctx.managed).toBe(true);
    expect(ctx.runningVersion).toBe("0.1.0");
    expect(ctx.activeVersion).toBe("0.1.0");

    if (process.platform === "win32") {
      const res = spawnSync("cmd.exe", ["/c", shims.cmdPath, "--version"], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toBe("zimo 0.1.0");
    } else {
      const res = spawnSync(shims.shPath, ["--version"], { encoding: "utf8" });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toBe("zimo 0.1.0");
    }
  });

  it("enforces exclusive locks and reclaims dead-PID stale locks", () => {
    const installDir = makeTempDir("zimo-lock-");
    const first = acquireUpdateLock(installDir, "foreground");
    expect(first).not.toBeNull();
    expect(isUpdateLockActive(installDir)).toBe(true);
    expect(acquireUpdateLock(installDir, "background")).toBeNull();
    first!.release();
    expect(isUpdateLockActive(installDir)).toBe(false);

    // Simulate stale lock from a non-existent PID.
    fs.writeFileSync(
      getUpdateLockPath(installDir),
      JSON.stringify({
        pid: 99999999,
        startedAt: new Date().toISOString(),
        mode: "background",
      }),
      "utf8",
    );
    expect(isUpdateLockActive(installDir)).toBe(false);
    const reclaimed = acquireUpdateLock(installDir, "foreground");
    expect(reclaimed).not.toBeNull();
    reclaimed!.release();
  });
});

describe("end-to-end atomic update, verification, rollback, and background worker", () => {
  const target = resolveReleaseTarget();
  if (!target) {
    throw new Error(`Unsupported test platform: ${process.platform}-${process.arch}`);
  }
  const archiveType: "zip" | "tar.gz" = process.platform === "win32" ? "zip" : "tar.gz";

  it("downloads, verifies SHA-256, smoke-tests, flips pointers, prunes old versions, and rolls back", async () => {
    const installDir = makeTempDir("zimo-e2e-install-");
    const serverWork = makeTempDir("zimo-e2e-server-");

    // Seed v0.1.0 (old) and v0.2.0 (active & running).
    populateVersionSlot(path.join(installDir, "versions", "0.1.0"), "0.1.0");
    populateVersionSlot(path.join(installDir, "versions", "0.2.0"), "0.2.0");
    writeCurrentPointerAtomic(installDir, {
      schemaVersion: 1,
      version: "0.2.0",
      previousVersion: "0.1.0",
      channel: "stable",
      repo: "zimondeng/zimo",
      updatedAt: "2026-12-26T00:00:00Z",
    });

    const v030 = buildReleaseArchive(serverWork, "0.3.0", archiveType, { wrapInSubdir: true });
    const files = new Map<string, { body: Buffer; contentType: string }>();
    const srv = await startStaticServer(files);
    files.set(`/${v030.fileName}`, {
      body: fs.readFileSync(v030.archivePath),
      contentType: "application/octet-stream",
    });
    files.set("/latest.json", {
      body: Buffer.from(JSON.stringify(makeManifest(srv.baseUrl, target, "0.3.0", v030, archiveType))),
      contentType: "application/json",
    });

    const res = await performUpdate({
      installDir,
      runningVersion: "0.2.0",
      manifestUrl: `${srv.baseUrl}/latest.json`,
      target,
      env: {},
    });

    expect(res.status, res.error).toBe("updated");
    expect(res.activeVersion).toBe("0.3.0");
    expect(res.previousVersion).toBe("0.2.0");
    expect(readActiveVersion(installDir)).toBe("0.3.0");
    expect(readCurrentPointer(installDir)?.previousVersion).toBe("0.2.0");
    // v0.1.0 must be pruned; v0.2.0 (previous + running) and v0.3.0 (active) stay.
    expect(fs.existsSync(path.join(installDir, "versions", "0.1.0"))).toBe(false);
    expect(fs.existsSync(path.join(installDir, "versions", "0.2.0"))).toBe(true);
    expect(fs.existsSync(path.join(installDir, "versions", "0.3.0"))).toBe(true);

    // Offline rollback back to v0.2.0.
    const rb = rollbackUpdate({ installDir, env: {} });
    expect(rb.status, rb.error).toBe("rolled-back");
    expect(rb.activeVersion).toBe("0.2.0");
    expect(rb.previousVersion).toBe("0.3.0");
    expect(readActiveVersion(installDir)).toBe("0.2.0");
  }, 30_000);

  it("rejects corrupted SHA-256 and leaves active pointer untouched", async () => {
    const installDir = makeTempDir("zimo-sha-fail-");
    const serverWork = makeTempDir("zimo-sha-server-");
    populateVersionSlot(path.join(installDir, "versions", "0.1.0"), "0.1.0");
    writeCurrentPointerAtomic(installDir, {
      schemaVersion: 1,
      version: "0.1.0",
      channel: "stable",
      repo: "zimondeng/zimo",
      updatedAt: "2026-12-26T00:00:00Z",
    });

    const pkg = buildReleaseArchive(serverWork, "0.2.0", archiveType);
    const files = new Map<string, { body: Buffer; contentType: string }>();
    const srv = await startStaticServer(files);
    files.set(`/${pkg.fileName}`, {
      body: fs.readFileSync(pkg.archivePath),
      contentType: "application/octet-stream",
    });
    files.set("/latest.json", {
      body: Buffer.from(
        JSON.stringify(
          makeManifest(
            srv.baseUrl,
            target,
            "0.2.0",
            { ...pkg, sha256: "0".repeat(64) },
            archiveType,
          ),
        ),
      ),
      contentType: "application/json",
    });

    const res = await performUpdate({
      installDir,
      runningVersion: "0.1.0",
      manifestUrl: `${srv.baseUrl}/latest.json`,
      target,
      env: {},
    });

    expect(res.status).toBe("error");
    expect(res.error).toMatch(/SHA-256 verification failed/i);
    expect(readActiveVersion(installDir)).toBe("0.1.0");
    expect(fs.existsSync(path.join(installDir, "versions", "0.2.0"))).toBe(false);
  }, 30_000);

  it("rejects archives that fail smoke test and keeps active pointer untouched", async () => {
    const installDir = makeTempDir("zimo-smoke-fail-");
    const serverWork = makeTempDir("zimo-smoke-server-");
    populateVersionSlot(path.join(installDir, "versions", "0.1.0"), "0.1.0");
    writeCurrentPointerAtomic(installDir, {
      schemaVersion: 1,
      version: "0.1.0",
      channel: "stable",
      repo: "zimondeng/zimo",
      updatedAt: "2026-12-26T00:00:00Z",
    });

    const broken = buildReleaseArchive(serverWork, "0.2.0", archiveType, {
      exitCode: 1,
      printedVersion: "9.9.9",
    });
    const files = new Map<string, { body: Buffer; contentType: string }>();
    const srv = await startStaticServer(files);
    files.set(`/${broken.fileName}`, {
      body: fs.readFileSync(broken.archivePath),
      contentType: "application/octet-stream",
    });
    files.set("/latest.json", {
      body: Buffer.from(JSON.stringify(makeManifest(srv.baseUrl, target, "0.2.0", broken, archiveType))),
      contentType: "application/json",
    });

    const res = await performUpdate({
      installDir,
      runningVersion: "0.1.0",
      manifestUrl: `${srv.baseUrl}/latest.json`,
      target,
      env: {},
    });

    expect(res.status).toBe("error");
    expect(res.error).toMatch(/Smoke test/i);
    expect(readActiveVersion(installDir)).toBe("0.1.0");
    expect(fs.existsSync(path.join(installDir, "versions", "0.2.0"))).toBe(false);
  }, 30_000);

  it("respects opt-outs, interval throttling, and runs silent detached __bg-update", async () => {
    const installDir = makeTempDir("zimo-bg-install-");
    const serverWork = makeTempDir("zimo-bg-server-");
    populateVersionSlot(path.join(installDir, "versions", "0.1.0"), "0.1.0");
    writeCurrentPointerAtomic(installDir, {
      schemaVersion: 1,
      version: "0.1.0",
      channel: "stable",
      repo: "zimondeng/zimo",
      updatedAt: "2026-12-26T00:00:00Z",
    });

    const optDisable = maybeSpawnBackgroundUpdate({
      installDir,
      entryScriptPath: runnerDistEntry,
      runningVersion: "0.1.0",
      env: { ZIMO_DISABLE_AUTO_UPDATE: "1" },
    });
    expect(optDisable.spawned).toBe(false);
    expect(optDisable.reason).toBe("disabled-by-env");

    const optCi = maybeSpawnBackgroundUpdate({
      installDir,
      entryScriptPath: runnerDistEntry,
      runningVersion: "0.1.0",
      env: { CI: "1" },
    });
    expect(optCi.spawned).toBe(false);
    expect(optCi.reason).toBe("ci-environment");

    setAutoUpdateEnabled(installDir, false);
    const optState = maybeSpawnBackgroundUpdate({
      installDir,
      entryScriptPath: runnerDistEntry,
      runningVersion: "0.1.0",
      env: {},
    });
    expect(optState.spawned).toBe(false);
    expect(optState.reason).toBe("disabled-in-state");
    setAutoUpdateEnabled(installDir, true);

    const v020 = buildReleaseArchive(serverWork, "0.2.0", archiveType);
    const files = new Map<string, { body: Buffer; contentType: string }>();
    const srv = await startStaticServer(files);
    files.set(`/${v020.fileName}`, {
      body: fs.readFileSync(v020.archivePath),
      contentType: "application/octet-stream",
    });
    files.set("/latest.json", {
      body: Buffer.from(JSON.stringify(makeManifest(srv.baseUrl, target, "0.2.0", v020, archiveType))),
      contentType: "application/json",
    });

    expect(fs.existsSync(runnerDistEntry)).toBe(true);
    const spawned = maybeSpawnBackgroundUpdate({
      installDir,
      zimoHome: installDir,
      entryScriptPath: runnerDistEntry,
      runningVersion: "0.1.0",
      manifestUrl: `${srv.baseUrl}/latest.json`,
      intervalMs: 60_000,
      env: {},
    });
    expect(spawned.spawned).toBe(true);

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (readActiveVersion(installDir) === "0.2.0" && !isUpdateLockActive(installDir)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    expect(readActiveVersion(installDir)).toBe("0.2.0");
    expect(readUpdateState(installDir).lastCheckResult).toBe("updated");

    // Subsequent call within interval must throttle and report pendingRestartVersion.
    const next = maybeSpawnBackgroundUpdate({
      installDir,
      zimoHome: installDir,
      entryScriptPath: runnerDistEntry,
      runningVersion: "0.1.0",
      manifestUrl: `${srv.baseUrl}/latest.json`,
      intervalMs: 60_000,
      env: {},
    });
    expect(next.spawned).toBe(false);
    expect(next.reason).toBe("within-interval");
    expect(next.pendingRestartVersion).toBe("0.2.0");
  }, 30_000);

  it("handles `zimo update --status --json` without treating --status as a value flag", () => {
    const installDir = makeTempDir("zimo-cli-status-");
    populateVersionSlot(path.join(installDir, "versions", "0.1.0"), "0.1.0");
    writeCurrentPointerAtomic(installDir, {
      schemaVersion: 1,
      version: "0.1.0",
      channel: "stable",
      repo: "zimondeng/zimo",
      updatedAt: "2026-12-26T00:00:00Z",
    });

    const res = spawnSync(
      process.execPath,
      [runnerDistEntry, "update", "--status", "--json", "--install-dir", installDir],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
        env: { ...process.env, ZIMO_NO_UPDATE_CHECK: "1", ZIMO_DISABLE_AUTO_UPDATE: "1" },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as { managed: boolean; activeVersion: string | null };
    expect(parsed.managed).toBe(true);
    expect(parsed.activeVersion).toBe("0.1.0");
  });
});

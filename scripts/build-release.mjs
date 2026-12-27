import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const DEFAULT_REPO = "zimondeng/zimo";
const SUPPORTED_TARGETS = new Set([
  "win32-x64",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
]);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

function parseArgs(argv) {
  const opts = {
    outDir: path.join(repoRoot, "release-dist"),
    target: `${process.platform}-${process.arch}`,
    version: null,
    nodeBin: process.execPath,
    repo: DEFAULT_REPO,
    skipBuild: false,
    skipSmoke: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out-dir") {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--target") {
      opts.target = argv[++i];
    } else if (arg === "--version") {
      opts.version = argv[++i];
    } else if (arg === "--node-bin") {
      opts.nodeBin = path.resolve(argv[++i]);
    } else if (arg === "--repo") {
      opts.repo = argv[++i];
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--skip-smoke") {
      opts.skipSmoke = true;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return opts;
}

function readPkgVersion(relPath) {
  const pkgPath = path.join(repoRoot, relPath);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return String(pkg.version ?? "");
}

function verifyNodeBinary(nodeBinPath) {
  if (!fs.existsSync(nodeBinPath)) {
    throw new Error(`Node binary not found: ${nodeBinPath}`);
  }
  const res = spawnSync(nodeBinPath, ["-p", "process.versions.node"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`Failed to execute Node binary ${nodeBinPath}: ${res.stderr || res.stdout}`);
  }
  const nodeVersion = res.stdout.trim();
  const major = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10);
  if (major < 24) {
    throw new Error(`Bundled Node runtime must be >= 24.0.0, got v${nodeVersion}`);
  }
  return nodeVersion;
}

function runPnpm(args, env = process.env, cwd = repoRoot) {
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  execFileSync(pnpmCmd, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

function packWorkspacePackage(pkgRelDir, tarballsDir) {
  fs.mkdirSync(tarballsDir, { recursive: true });
  const before = new Set(fs.readdirSync(tarballsDir));
  runPnpm(
    ["pack", "--pack-destination", tarballsDir],
    process.env,
    path.join(repoRoot, pkgRelDir),
  );
  const created = fs
    .readdirSync(tarballsDir)
    .filter((name) => name.endsWith(".tgz") && !before.has(name));
  if (created.length !== 1) {
    throw new Error(
      `Expected 1 tarball from pnpm pack in ${pkgRelDir}, found ${created.length}: ${created.join(", ")}`,
    );
  }
  return created[0];
}

function copyDereferenced(srcPath, destPath, ancestorRealPaths) {
  const realPath = fs.realpathSync(srcPath);
  const stat = fs.statSync(realPath);

  if (stat.isDirectory()) {
    if (ancestorRealPaths.has(realPath)) {
      return;
    }
    const nextAncestors = new Set(ancestorRealPaths);
    nextAncestors.add(realPath);
    fs.mkdirSync(destPath, { recursive: true });
    for (const entry of fs.readdirSync(realPath)) {
      copyDereferenced(path.join(realPath, entry), path.join(destPath, entry), nextAncestors);
    }
    return;
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(realPath, destPath);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(destPath, stat.mode);
    } catch {
      // Ignore chmod failures.
    }
  }
}

function materializeSymlinks(rootDir, ancestorRealPaths = new Set()) {
  const rootReal = fs.realpathSync(rootDir);
  const nextAncestors = new Set(ancestorRealPaths);
  nextAncestors.add(rootReal);

  const entries = fs.readdirSync(rootDir);
  for (const name of entries) {
    const fullPath = path.join(rootDir, name);
    let lstat;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }

    if (lstat.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(fullPath);
      } catch {
        fs.rmSync(fullPath, { recursive: true, force: true });
        continue;
      }

      if (nextAncestors.has(targetReal)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        continue;
      }

      const tmpCopy = `${fullPath}.materialize.${process.pid}`;
      fs.rmSync(tmpCopy, { recursive: true, force: true });
      copyDereferenced(targetReal, tmpCopy, nextAncestors);
      fs.rmSync(fullPath, { recursive: true, force: true });
      fs.renameSync(tmpCopy, fullPath);
      continue;
    }

    if (lstat.isDirectory()) {
      materializeSymlinks(fullPath, nextAncestors);
    }
  }
}

function findRemainingSymlinks(rootDir, results = []) {
  for (const name of fs.readdirSync(rootDir)) {
    const fullPath = path.join(rootDir, name);
    const lstat = fs.lstatSync(fullPath);
    if (lstat.isSymbolicLink()) {
      results.push(fullPath);
      continue;
    }
    if (lstat.isDirectory()) {
      findRemainingSymlinks(fullPath, results);
    }
  }
  return results;
}

function assertRealFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required bundled file (${label}): ${filePath}`);
  }
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`Bundled ${label} must be a regular file: ${filePath}`);
  }
}

function runBundleSmokeTests(stageDir, expectedVersion, selection = "") {
  const isWin = process.platform === "win32";
  const nodeBin = path.join(stageDir, "runtime", isWin ? "node.exe" : "node");
  const entryJs = path.join(stageDir, "app", "dist", "bin", "zimo.js");
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-release-smoke-"));

  try {
    const baseEnv = {
      ...process.env,
      ZIMO_HOME: tempHome,
      ZIMO_NO_UPDATE_CHECK: "1",
      ZIMO_DISABLE_AUTO_UPDATE: "1",
    };
    if (selection) {
      baseEnv.ZIMO_RUST_HOST = selection;
    } else {
      delete baseEnv.ZIMO_RUST_HOST;
    }

    const verRes = spawnSync(
      nodeBin,
      ["--no-warnings=ExperimentalWarning", entryJs, "--version"],
      { encoding: "utf8", env: baseEnv, cwd: tempHome, timeout: 15_000, windowsHide: true },
    );
    if (verRes.status !== 0) {
      throw new Error(`Smoke --version failed (${String(verRes.status)}): ${verRes.stderr || verRes.stdout}`);
    }
    const verOut = verRes.stdout.trim();
    if (!verOut.includes(expectedVersion)) {
      throw new Error(`Smoke --version mismatch: expected ${expectedVersion}, got "${verOut}"`);
    }

    if (!selection) {
      const options = { env: baseEnv, cwd: tempHome, timeout: 15000, windowsHide: true, encoding: "utf8" };
      const help = execFileSync(nodeBin, [entryJs, "--help"], options);
      if (!help.includes("zimo")) throw new Error("Missing bundled CLI help");
      const store = path.join(stageDir, "app/dist/superagent/session-store.js");
      execFileSync(nodeBin, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { pathToFileURL } from "node:url";
        const { SuperagentSessionStore } = await import(pathToFileURL(process.argv[1]));
        let db = new SuperagentSessionStore("runner.sqlite");
        const { conversationId } = db.createConversation(process.cwd(), "Original");
        db.appendTurn({ conversationId, role: "user", content: "needle", messageJson: "{}", estTokens: 1 });
        db.close();
        db = new SuperagentSessionStore("runner.sqlite");
        assert.equal(db.listConversations(process.cwd(), 10, "needle")[0]?.conversationId, conversationId);
        assert.equal(db.getActiveTurns(conversationId)[0]?.content, "needle");
        const fork = db.forkConversation(conversationId);
        assert.equal(fork.parentConversationId, conversationId);
        assert.equal(db.getActiveTurns(fork.conversationId)[0]?.content, "needle");
        db.close();
      `, store], options);
    }
    const docRes = spawnSync(
      nodeBin,
      ["--no-warnings=ExperimentalWarning", entryJs, "doctor", "--mock-workers", "--zimo-home", tempHome, "--json"],
      { encoding: "utf8", env: baseEnv, cwd: tempHome, timeout: 30_000, windowsHide: true },
    );
    if (docRes.status !== 0) {
      throw new Error(`Smoke doctor failed (${String(docRes.status)}): ${docRes.stderr || docRes.stdout}`);
    }
    const report = JSON.parse(docRes.stdout);
    if (!report?.node?.supported) {
      throw new Error(`Smoke doctor reported unsupported Node: ${JSON.stringify(report?.node)}`);
    }
    if (!report?.sqlite?.available) {
      throw new Error(`Smoke doctor reported unavailable sqlite: ${JSON.stringify(report?.sqlite)}`);
    }
    if (!report?.host?.ok || report.host.hostImpl !== "rust") {
      throw new Error(`Smoke doctor reported unhealthy host: ${JSON.stringify(report?.host)}`);
    }
    console.log(`Smoke tests passed (version=${verOut}, node=v${report.node.version}, selection=${selection || "default"}, host=rust)`);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
}

function assertSmokeDoctorFails(stageDir, selection, label) {
  const isWin = process.platform === "win32";
  const nodeBin = path.join(stageDir, "runtime", isWin ? "node.exe" : "node");
  const entryJs = path.join(stageDir, "app", "dist", "bin", "zimo.js");
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-release-smoke-fail-"));
  try {
    const env = { ...process.env, ZIMO_HOME: tempHome, ZIMO_NO_UPDATE_CHECK: "1", ZIMO_DISABLE_AUTO_UPDATE: "1" };
    if (selection) env.ZIMO_RUST_HOST = selection;
    else delete env.ZIMO_RUST_HOST;
    const res = spawnSync(
      nodeBin,
      ["--no-warnings=ExperimentalWarning", entryJs, "doctor", "--mock-workers", "--zimo-home", tempHome, "--json"],
      { encoding: "utf8", env, cwd: tempHome, timeout: 30_000, windowsHide: true },
    );
    if (res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout);
        if (parsed?.host?.ok) throw new Error(`Expected smoke doctor failure (${label}) but host succeeded`);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Expected smoke doctor failure")) throw err;
      }
    }
    console.log(`Verified fail-closed smoke (${label})`);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
}

function createArchive(stageDir, archivePath, archiveType) {
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  fs.rmSync(archivePath, { force: true });

  if (archiveType === "tar.gz") {
    execFileSync("tar", ["-czf", archivePath, "-C", stageDir, "."], {
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    });
    return;
  }

  if (process.platform === "win32") {
    try {
      execFileSync("tar.exe", ["-a", "-cf", archivePath, "-C", stageDir, "."], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      return;
    } catch {
      const escapedSrc = path.join(stageDir, "*").replace(/'/g, "''");
      const escapedDst = archivePath.replace(/'/g, "''");
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Compress-Archive -Path '${escapedSrc}' -DestinationPath '${escapedDst}' -Force`,
        ],
        { stdio: ["ignore", "inherit", "inherit"], windowsHide: true },
      );
      return;
    }
  }

  execFileSync("zip", ["-rq", archivePath, "."], {
    cwd: stageDir,
    stdio: ["ignore", "inherit", "inherit"],
  });
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => {
      hash.update(chunk);
      size += chunk.length;
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ sha256: hash.digest("hex"), size }));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!SUPPORTED_TARGETS.has(opts.target)) {
    throw new Error(
      `Unsupported target "${opts.target}". Supported: ${[...SUPPORTED_TARGETS].join(", ")}`,
    );
  }

  const protocolVer = readPkgVersion("packages/protocol/package.json");
  const runnerVer = readPkgVersion("packages/runner/package.json");
  if (protocolVer !== runnerVer) {
    throw new Error(
      `Workspace package version mismatch: @zimo/protocol=${protocolVer}, @zimo/runner=${runnerVer}. Run \`node scripts/bump-version.mjs <x.y.z>\`.`,
    );
  }

  const version = (opts.version ?? runnerVer).trim().replace(/^[vV]/, "");
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid semantic version: "${version}"`);
  }
  if (version !== runnerVer) {
    throw new Error(
      `Requested --version ${version} does not match @zimo/runner package.json version ${runnerVer}.`,
    );
  }

  const nodeVersion = verifyNodeBinary(opts.nodeBin);
  const tag = `v${version}`;
  const isWinTarget = opts.target.startsWith("win32-");
  const archiveType = isWinTarget ? "zip" : "tar.gz";
  const fileName = `zimo-${tag}-${opts.target}.${archiveType}`;

  if (!opts.skipBuild) {
    console.log("Building workspace...");
    runPnpm(["build"]);
  }

  if (opts.target !== `${process.platform}-${process.arch}`) {
    throw new Error(`Native Rust Host build requires matching target (${process.platform}-${process.arch}), got ${opts.target}`);
  }
  const rustCwd = path.join(repoRoot, "packages/host-rust");
  const rustFlags = { cwd: rustCwd, windowsHide: true, encoding: "utf8" };
  const revision = execFileSync("git", ["rev-parse", "HEAD"], rustFlags).trim();
  if (execFileSync("git", ["status", "--porcelain", "--", "../protocol", "."], rustFlags).trim()) {
    throw new Error("Commit protocol and host-rust changes before building a release bundle");
  }
  const lines = execFileSync("cargo", ["build", "--locked", "--release", "--message-format=json"], rustFlags);
  const artifact = lines.trim().split("\n").map(line => JSON.parse(line))
    .find(row => row.target?.name === "zimo-host" && row.executable);
  if (!artifact) throw new Error("Missing Rust Host build artifact");
  const packageId = artifact.package_id.split("#").pop();
  if (packageId !== "zimo-host@" + version) {
    throw new Error(`Rust Host ${packageId} does not match Runner ${version}. Run scripts/bump-version.mjs first.`);
  }
  const rustHost = { binary: artifact.executable, revision, packageId };

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-release-build-"));
  const tarballsDir = path.join(workDir, "tarballs");
  const stageDir = path.join(workDir, "stage");
  const stageAppDir = path.join(stageDir, "app");
  const stageRuntimeDir = path.join(stageDir, "runtime");

  try {
    fs.mkdirSync(stageAppDir, { recursive: true });
    console.log(`Packing workspace packages into ${tarballsDir}...`);
    const protocolTgz = packWorkspacePackage("packages/protocol", tarballsDir);
    const runnerTgz = packWorkspacePackage("packages/runner", tarballsDir);

    const tarBin = process.platform === "win32" ? "tar.exe" : "tar";
    console.log(`Extracting ${runnerTgz} into ${stageAppDir}...`);
    execFileSync(
      tarBin,
      ["-xzf", path.join(tarballsDir, runnerTgz), "--strip-components=1", "-C", stageAppDir],
      { stdio: ["ignore", "inherit", "inherit"], windowsHide: true },
    );

    const pkgJsonPath = path.join(stageAppDir, "package.json");
    const originalPkgJsonRaw = fs.readFileSync(pkgJsonPath, "utf8");
    const pkgJson = JSON.parse(originalPkgJsonRaw);
    const protocolRef = `file:../../tarballs/${protocolTgz}`;
    pkgJson.dependencies = {
      ...(pkgJson.dependencies ?? {}),
      "@zimo/protocol": protocolRef,
    };
    pkgJson.pnpm = {
      ...(pkgJson.pnpm ?? {}),
      overrides: {
        ...(pkgJson.pnpm?.overrides ?? {}),
        "@zimo/protocol": protocolRef,
      },
    };
    fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");

    const npmrcPath = path.join(stageAppDir, ".npmrc");
    fs.writeFileSync(npmrcPath, "node-linker=hoisted\n", "utf8");

    console.log(`Installing isolated production dependencies into ${stageAppDir}...`);
    runPnpm(
      ["install", "--prod", "--no-frozen-lockfile"],
      { ...process.env, CI: "true" },
      stageAppDir,
    );

    // Restore clean package.json and strip install metadata.
    fs.writeFileSync(pkgJsonPath, originalPkgJsonRaw, "utf8");
    for (const rel of [
      ".npmrc",
      "pnpm-lock.yaml",
      path.join("node_modules", ".bin"),
      path.join("node_modules", ".modules.yaml"),
    ]) {
      fs.rmSync(path.join(stageAppDir, rel), { recursive: true, force: true });
    }

    // Materialize any remaining symlinks/junctions so Windows extraction never needs admin/dev mode.
    console.log("Materializing symlinks for portable extraction...");
    materializeSymlinks(stageAppDir);

    const remainingSymlinks = findRemainingSymlinks(stageAppDir);
    if (remainingSymlinks.length > 0) {
      throw new Error(
        `Unexpected symlinks remain in staged bundle (${remainingSymlinks.length}):\n${remainingSymlinks.slice(0, 10).join("\n")}`,
      );
    }

    assertRealFile(path.join(stageAppDir, "dist", "bin", "zimo.js"), "@zimo/runner CLI entry");
    assertRealFile(
      path.join(stageAppDir, "node_modules", "@zimo", "protocol", "dist", "index.js"),
      "@zimo/protocol entry",
    );

    fs.mkdirSync(stageRuntimeDir, { recursive: true });
    const runtimeDest = path.join(stageRuntimeDir, isWinTarget ? "node.exe" : "node");
    fs.copyFileSync(opts.nodeBin, runtimeDest);
    if (!isWinTarget) {
      fs.chmodSync(runtimeDest, 0o755);
    }

    const nativeName = isWinTarget ? "zimo-host.exe" : "zimo-host";
    const nativePath = path.join(stageRuntimeDir, nativeName);
    const { binary, ...source } = rustHost;
    assertRealFile(binary, "Rust Host");
    fs.copyFileSync(binary, nativePath);
    if (!isWinTarget) {
      fs.chmodSync(nativePath, 0o755);
    }

    const versionManifest = {
      schemaVersion: 1,
      version,
      target: opts.target,
      nodeVersion,
      builtAt: new Date().toISOString(),
      rustHost: { ...source, ...await computeFileSha256(nativePath) },
    };
    fs.writeFileSync(
      path.join(stageDir, "manifest.json"),
      `${JSON.stringify(versionManifest, null, 2)}\n`,
      "utf8",
    );

    if (!opts.skipSmoke) {
      runBundleSmokeTests(stageDir, version, "");
      runBundleSmokeTests(stageDir, version, "bundled");
      assertSmokeDoctorFails(stageDir, "ts", "ZIMO_RUST_HOST=ts rejected");
      fs.renameSync(nativePath, nativePath + ".saved");
      assertSmokeDoctorFails(stageDir, "", "missing binary default");
      assertSmokeDoctorFails(stageDir, "bundled", "missing binary bundled");
      const modified = fs.readFileSync(nativePath + ".saved");
      modified[modified.length - 1] ^= 1;
      fs.writeFileSync(nativePath, modified);
      assertSmokeDoctorFails(stageDir, "", "tampered binary default");
      assertSmokeDoctorFails(stageDir, "bundled", "tampered binary bundled");
      fs.rmSync(nativePath);
      fs.renameSync(nativePath + ".saved", nativePath);
    }

    fs.mkdirSync(opts.outDir, { recursive: true });
    const archivePath = path.join(opts.outDir, fileName);
    console.log(`Packing ${archivePath}...`);
    createArchive(stageDir, archivePath, archiveType);

    const { sha256, size } = await computeFileSha256(archivePath);
    const url = `https://github.com/${opts.repo}/releases/download/${tag}/${fileName}`;
    const assetMeta = {
      target: opts.target,
      fileName,
      url,
      sha256,
      size,
      archiveType,
      version,
      tag,
    };
    const metaPath = path.join(opts.outDir, `asset-${opts.target}.json`);
    fs.writeFileSync(metaPath, `${JSON.stringify(assetMeta, null, 2)}\n`, "utf8");

    console.log(`Built ${fileName} (${size} bytes, sha256=${sha256})`);
    console.log(`Wrote asset metadata: ${metaPath}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const zimoEntry = path.resolve(repoRoot, "packages/runner/dist/bin/zimo.js");
const hostBinName = process.platform === "win32" ? "zimo-host.exe" : "zimo-host";
const rustHostBin = path.resolve(repoRoot, "packages/host-rust/target/release", hostBinName);

if (!fs.existsSync(zimoEntry)) {
  console.error(
    `Missing built CLI entry: ${zimoEntry}\nRun \`pnpm build\` first.`,
  );
  process.exit(1);
}
if (!fs.existsSync(rustHostBin)) {
  console.error(
    `Missing built Rust Host binary: ${rustHostBin}\nRun \`pnpm build:rust\` first.`,
  );
  process.exit(1);
}

function resolveGlobalBinDir() {
  try {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const prefix = execFileSync(npmCmd, ["prefix", "-g"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (prefix) {
      return process.platform === "win32" ? prefix : path.join(prefix, "bin");
    }
  } catch {
    // Fall through to pnpm bin -g.
  }

  try {
    const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const pnpmBin = execFileSync(pnpmCmd, ["bin", "-g"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (pnpmBin) {
      return pnpmBin;
    }
  } catch {
    // Fall through to error.
  }

  throw new Error(
    "Unable to determine a global bin directory from `npm prefix -g` or `pnpm bin -g`.",
  );
}

const binDir = resolveGlobalBinDir();
fs.mkdirSync(binDir, { recursive: true });

if (process.platform === "win32") {
  const posixEntry = zimoEntry.replace(/\\/g, "/");
  const cmdPath = path.join(binDir, "zimo.cmd");
  const ps1Path = path.join(binDir, "zimo.ps1");
  const shPath = path.join(binDir, "zimo");

  const cmdContent = [
    "@ECHO off",
    "SETLOCAL",
    `node --no-warnings=ExperimentalWarning "${zimoEntry}" %*`,
    "EXIT /B %ERRORLEVEL%",
    "",
  ].join("\r\n");

  const ps1Content = [
    "#!/usr/bin/env pwsh",
    `& node --no-warnings=ExperimentalWarning "${zimoEntry}" @args`,
    "exit $LASTEXITCODE",
    "",
  ].join("\n");

  const shContent = [
    "#!/bin/sh",
    `exec node --no-warnings=ExperimentalWarning "${posixEntry}" "$@"`,
    "",
  ].join("\n");

  fs.writeFileSync(cmdPath, cmdContent, "utf8");
  fs.writeFileSync(ps1Path, ps1Content, "utf8");
  fs.writeFileSync(shPath, shContent, "utf8");

  console.log(`Linked global zimo shims in ${binDir}:`);
  console.log(`  - ${cmdPath}`);
  console.log(`  - ${ps1Path}`);
  console.log(`  - ${shPath}`);
} else {
  fs.chmodSync(zimoEntry, 0o755);
  const target = path.join(binDir, "zimo");
  try {
    fs.unlinkSync(target);
  } catch {
    // Not present yet.
  }
  fs.symlinkSync(zimoEntry, target);
  console.log(`Linked global zimo binary: ${target} -> ${zimoEntry}`);
}

const pathEntries = (process.env.PATH ?? "")
  .split(path.delimiter)
  .map((p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p)));
const normalizedBin =
  process.platform === "win32"
    ? path.resolve(binDir).toLowerCase()
    : path.resolve(binDir);

if (!pathEntries.includes(normalizedBin)) {
  console.warn(
    `Warning: ${binDir} is not currently in your PATH. Add it to invoke \`zimo\` globally.`,
  );
} else {
  console.log(`Verified: ${binDir} is on PATH.`);
}

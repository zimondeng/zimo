import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireFromHere = createRequire(import.meta.url);

export interface ResolvedBinaryCommand {
  command: string;
  argsPrefix: string[];
  resolvedPath: string;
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

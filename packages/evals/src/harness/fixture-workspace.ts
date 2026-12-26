import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveRepoRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../../.."),
    path.resolve(currentDir, "../../../../.."),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "pnpm-workspace.yaml")) &&
      fs.existsSync(path.join(candidate, "fixtures", "sample-ts-repo"))
    ) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate zimo repository root from ${currentDir} or ${process.cwd()}`,
  );
}

export function resolveEvalReportsDir(): string {
  return path.join(resolveRepoRoot(), "eval-reports");
}

export interface IsolatedFixtureOptions {
  /**
   * When true, removes the pre-existing `clamp` function, export, and test from
   * the isolated temp copy so live E2E verifies AGY + Codex genuinely add it
   * from scratch without mutating `fixtures/sample-ts-repo`.
   */
  removeClamp?: boolean;
  /** Initialize a standalone git repository with a baseline commit inside the temp copy. */
  initGit?: boolean;
  /** Prefix for the temp folder name. */
  prefix?: string;
}

export interface IsolatedFixtureHandle {
  workspaceDir: string;
  sourceFixtureDir: string;
  cleanup: () => void;
}

const isolated = new Set<string>();

export function assertIsolatedFixture(workspaceDir: string): void {
  if (!isolated.has(fs.realpathSync(workspaceDir))) {
    throw new Error("Expected an active isolated fixture");
  }
  for (const name of ["src", "tests"]) {
    const dir = path.join(workspaceDir, name);
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) {
      throw new Error(`Unsafe fixture directory: ${name}`);
    }
  }
}

export function stripClampFromTempFixture(workspaceDir: string): void {
  assertIsolatedFixture(workspaceDir);
  const mathPath = path.join(workspaceDir, "src", "math.ts");
  const indexPath = path.join(workspaceDir, "src", "index.ts");
  const mathTestPath = path.join(workspaceDir, "tests", "math.test.ts");

  const mathSrc = fs.readFileSync(mathPath, "utf8");
  const mathWithoutClamp = mathSrc.replace(
    /\r?\nexport function clamp\([\s\S]*?\r?\n\}\r?\n/,
    "\n",
  );
  if (mathWithoutClamp.includes("clamp")) {
    throw new Error("Failed to remove clamp from temp fixture src/math.ts");
  }
  fs.writeFileSync(mathPath, mathWithoutClamp, "utf8");

  const indexSrc = fs.readFileSync(indexPath, "utf8");
  const indexWithoutClamp = indexSrc.replace(/\s*clamp,\s*/g, " ");
  if (indexWithoutClamp.includes("clamp")) {
    throw new Error("Failed to remove clamp export from temp fixture src/index.ts");
  }
  fs.writeFileSync(indexPath, indexWithoutClamp, "utf8");

  const testSrc = fs.readFileSync(mathTestPath, "utf8");
  const testWithoutClamp = testSrc
    .replace(/\s*clamp,\s*/g, " ")
    .replace(/\r?\n  it\("clamps numbers to inclusive bounds",[\s\S]*?\r?\n  \}\);\r?\n/, "\n");
  if (testWithoutClamp.includes("clamp")) {
    throw new Error("Failed to remove clamp tests from temp fixture tests/math.test.ts");
  }
  fs.writeFileSync(mathTestPath, testWithoutClamp, "utf8");
}

function writeStandaloneTsconfig(repoRoot: string, workspaceDir: string): void {
  const basePath = path.join(repoRoot, "tsconfig.base.json");
  const baseRaw = JSON.parse(fs.readFileSync(basePath, "utf8")) as {
    compilerOptions?: Record<string, unknown>;
  };

  const standalone = {
    compilerOptions: {
      ...(baseRaw.compilerOptions ?? {}),
      rootDir: "src",
      outDir: "dist",
      tsBuildInfoFile: "dist/.tsbuildinfo",
    },
    include: ["src/**/*.ts"],
  };

  fs.writeFileSync(
    path.join(workspaceDir, "tsconfig.json"),
    `${JSON.stringify(standalone, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Creates a completely isolated temp copy of `fixtures/sample-ts-repo` under
 * `os.tmpdir()`. Never modifies `fixtures/sample-ts-repo`.
 */
export function createIsolatedFixtureCopy(
  options: IsolatedFixtureOptions = {},
): IsolatedFixtureHandle {
  const repoRoot = resolveRepoRoot();
  const sourceFixtureDir = path.join(repoRoot, "fixtures", "sample-ts-repo");
  const workspaceDir = fs.mkdtempSync(
    path.join(os.tmpdir(), options.prefix ?? "zimo-fixture-"),
  );

  fs.cpSync(path.join(sourceFixtureDir, "src"), path.join(workspaceDir, "src"), {
    recursive: true,
  });
  fs.cpSync(
    path.join(sourceFixtureDir, "tests"),
    path.join(workspaceDir, "tests"),
    { recursive: true },
  );

  for (const fileName of [
    "package.json",
    "tsconfig.typecheck.json",
    "vitest.config.ts",
  ]) {
    fs.copyFileSync(
      path.join(sourceFixtureDir, fileName),
      path.join(workspaceDir, fileName),
    );
  }

  writeStandaloneTsconfig(repoRoot, workspaceDir);

  const realWorkspace = fs.realpathSync(workspaceDir);
  isolated.add(realWorkspace);
  if (options.removeClamp) {
    stripClampFromTempFixture(workspaceDir);
  }

  fs.writeFileSync(
    path.join(workspaceDir, ".gitignore"),
    "node_modules/\ndist/\n*.tsbuildinfo\n",
    "utf8",
  );

  // Link repo root node_modules via directory junction so vitest and typescript
  // resolve cleanly inside the isolated temp workspace on Windows without admin.
  const repoNodeModules = path.join(repoRoot, "node_modules");
  const tempNodeModules = path.join(workspaceDir, "node_modules");
  if (fs.existsSync(repoNodeModules) && !fs.existsSync(tempNodeModules)) {
    fs.symlinkSync(
      repoNodeModules,
      tempNodeModules,
      process.platform === "win32" ? "junction" : "dir",
    );
  }

  if (options.initGit) {
    runGit(workspaceDir, ["init"]);
    runGit(workspaceDir, ["config", "user.name", "zimo-eval"]);
    runGit(workspaceDir, ["config", "user.email", "eval@zimo.local"]);
    runGit(workspaceDir, ["add", "."]);
    runGit(workspaceDir, ["commit", "-m", "baseline fixture"]);
  }

  const cleanup = (): void => {
    isolated.delete(realWorkspace);
    safeRemoveTempDir(workspaceDir);
  };

  return {
    workspaceDir: realWorkspace,
    sourceFixtureDir,
    cleanup,
  };
}

export function safeRemoveTempDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  // Explicitly unlink any node_modules symlink/junction before recursive removal
  // so the repository's node_modules can never be affected.
  const linkedNodeModules = path.join(dirPath, "node_modules");
  try {
    const stat = fs.lstatSync(linkedNodeModules);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(linkedNodeModules);
    }
  } catch {
    // No node_modules link present.
  }

  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best-effort cleanup on Windows where file locks may linger briefly.
  }
}

function runGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export interface FixtureCommandResult {
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Independently runs Vitest on the isolated fixture copy using the workspace's
 * installed Vitest CLI.
 */
export interface FixtureVitestJsonResult extends FixtureCommandResult {
  report?: {
    numFailedTests?: number;
    numPassedTests?: number;
    testResults?: Array<{
      name?: string;
      assertionResults?: Array<{
        fullName?: string;
        title?: string;
        status?: string;
        failureMessages?: string[];
      }>;
    }>;
  };
  testStatuses: Record<string, "passed" | "failed" | "skipped" | "pending">;
  jsonParsed: boolean;
}

/**
 * Runs Vitest with `--reporter=json` inside the isolated fixture copy so
 * graders consume structured process exit codes and per-test outcomes instead
 * of parsing untrusted worker text output.
 */
export function runFixtureVitestJson(
  workspaceDir: string,
  ...filters: string[]
): FixtureVitestJsonResult {
  const repoRoot = resolveRepoRoot();
  const vitestEntry = path.join(repoRoot, "node_modules", "vitest", "vitest.mjs");
  const reportFile = path.join(
    os.tmpdir(),
    `zimo-vitest-json-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  try {
    const res = spawnSync(
      process.execPath,
      [vitestEntry, "run", "--reporter=json", `--outputFile=${reportFile}`, ...filters],
      {
        cwd: workspaceDir,
        encoding: "utf8",
        windowsHide: true,
        timeout: 60_000,
      },
    );
    const exitCode = res.status ?? 1;
    const testStatuses: Record<string, "passed" | "failed" | "skipped" | "pending"> = {};
    let jsonParsed = false;
    let report: FixtureVitestJsonResult["report"];
    if (fs.existsSync(reportFile)) {
      try {
        report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
        if (Array.isArray(report?.testResults)) {
          jsonParsed = true;
          for (const suite of report.testResults) {
            for (const test of suite.assertionResults ?? []) {
              const rawStatus = test.status;
              const status: "passed" | "failed" | "skipped" | "pending" =
                rawStatus === "passed"
                  ? "passed"
                  : rawStatus === "failed"
                    ? "failed"
                    : rawStatus === "pending"
                      ? "pending"
                      : "skipped";
              const mergeStatus = (
                prev: "passed" | "failed" | "skipped" | "pending" | undefined,
                next: "passed" | "failed" | "skipped" | "pending",
              ): "passed" | "failed" | "skipped" | "pending" => {
                if (!prev) return next;
                const rank = { passed: 0, pending: 1, skipped: 2, failed: 3 } as const;
                return rank[next] >= rank[prev] ? next : prev;
              };
              const title = test.title?.trim();
              const fullName = test.fullName?.trim();
              if (title) {
                testStatuses[title] = mergeStatus(testStatuses[title], status);
              }
              if (fullName && fullName !== title) {
                testStatuses[fullName] = mergeStatus(testStatuses[fullName], status);
              }
            }
          }
        }
      } catch {
        jsonParsed = false;
      }
    }
    return {
      passed: exitCode === 0 && jsonParsed,
      exitCode,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      testStatuses,
      ...(jsonParsed ? { report } : {}),
      jsonParsed,
    };
  } finally {
    fs.rmSync(reportFile, { force: true });
  }
}

export function runFixtureVitest(workspaceDir: string, ...filters: string[]): FixtureCommandResult {
  const repoRoot = resolveRepoRoot();
  const vitestEntry = path.join(repoRoot, "node_modules", "vitest", "vitest.mjs");
  const res = spawnSync(process.execPath, [vitestEntry, "run", ...filters], {
    cwd: workspaceDir,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  const exitCode = res.status ?? 1;
  return {
    passed: exitCode === 0,
    exitCode,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function runFixtureTypecheck(workspaceDir: string): FixtureCommandResult {
  const repoRoot = resolveRepoRoot();
  const tscEntry = path.join(
    repoRoot,
    "node_modules",
    "typescript",
    "bin",
    "tsc",
  );
  const res = spawnSync(
    process.execPath,
    [tscEntry, "--noEmit", "-p", "tsconfig.typecheck.json"],
    {
      cwd: workspaceDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
    },
  );
  const exitCode = res.status ?? 1;
  return {
    passed: exitCode === 0,
    exitCode,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function fixturePorcelain(workspaceDir: string): string {
  const result = runGit(workspaceDir, ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"]);
  if (result.status !== 0) throw new Error(result.stderr || "git status failed");
  return result.stdout.trimEnd();
}

export function getFixtureGitDiff(workspaceDir: string): {
  porcelainAll: string;
  statusShort: string;
  diff: string;
} {
  const statusRes = runGit(workspaceDir, ["status", "--short"]);
  const diffRes = runGit(workspaceDir, ["diff"]);
  return {
    porcelainAll: fixturePorcelain(workspaceDir),
    statusShort: statusRes.stdout.trim(),
    diff: diffRes.stdout.trim(),
  };
}

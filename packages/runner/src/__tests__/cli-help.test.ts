import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
const entry = fileURLToPath(new URL("../../dist/bin/zimo.js", import.meta.url));
const manifest = fileURLToPath(new URL("../../package.json", import.meta.url));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [
    "--permission", `--allow-fs-read=${dist}`, `--allow-fs-read=${manifest}`, entry, ...args,
  ], { encoding: "utf8", timeout: 5000 });
}

it("prints identical help without installed dependencies, child processes or write access", () => {
  const help = cli("--help");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toContain("Usage:");
  for (const args of [["-h"], ["help"], ["run", "--help"], ["--help", "--workspace"]]) {
    const result = cli(...args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(help.stdout);
  }
});

it("prints version without installed dependencies, child processes or write access", () => {
  const pkg = cli("--version");
  expect(pkg.status, pkg.stderr).toBe(0);
  expect(pkg.stdout).toMatch(/^zimo \d+\.\d+\.\d+/);

  const shortFlag = cli("-v");
  expect(shortFlag.status, shortFlag.stderr).toBe(0);
  expect(shortFlag.stdout).toBe(pkg.stdout);
});

it("preserves missing-value errors before subcommand help", () => {
  const result = cli("memory", "search", "--limit", "--help");
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Argument error: Missing value for flag --limit");
});

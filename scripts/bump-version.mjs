import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

const rawVersion = process.argv[2];
if (!rawVersion) {
  console.error("Usage: node scripts/bump-version.mjs <x.y.z>");
  process.exit(1);
}

const nextVersion = rawVersion.trim().replace(/^[vV]/, "");
if (!SEMVER_RE.test(nextVersion)) {
  console.error(`Invalid semantic version: "${rawVersion}"`);
  process.exit(1);
}

const packageJsonPaths = [
  "package.json",
  "packages/protocol/package.json",
  "packages/host/package.json",
  "packages/runner/package.json",
  "packages/evals/package.json",
];

// Keep --locked builds usable without requiring Cargo on the release coordinator.
for (const [file, section] of [
  ["Cargo.toml", /(^\[package\]\r?\nname = "zimo-host"\r?\nversion = ")[^"]+"/m],
  ["Cargo.lock", /(^\[\[package\]\]\r?\nname = "zimo-host"\r?\nversion = ")[^"]+"/m],
]) {
  const target = path.join(repoRoot, "packages/host-rust", file);
  const raw = fs.readFileSync(target, "utf8");
  if (!section.test(raw)) throw new Error(`Missing zimo-host version in ${file}`);
  fs.writeFileSync(target, raw.replace(section, (_, prefix) => prefix + nextVersion + '"'));
}

for (const rel of packageJsonPaths) {
  const fullPath = path.join(repoRoot, rel);
  if (!fs.existsSync(fullPath)) {
    continue;
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const updated = raw.replace(
    /("version"\s*:\s*")([^"]+)(")/,
    `$1${nextVersion}$3`,
  );
  if (updated === raw) {
    console.warn(`No version field updated in ${rel}`);
    continue;
  }
  const normalized = updated.endsWith(eol) ? updated : `${updated}${eol}`;
  fs.writeFileSync(fullPath, normalized, "utf8");
  console.log(`Updated ${rel} -> ${nextVersion}`);
}

const constTargets = [
  { rel: "packages/host/src/index.ts", name: "HOST_PACKAGE_VERSION" },
  { rel: "packages/runner/src/index.ts", name: "RUNNER_PACKAGE_VERSION" },
];

for (const target of constTargets) {
  const fullPath = path.join(repoRoot, target.rel);
  if (!fs.existsSync(fullPath)) {
    continue;
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  const re = new RegExp(`(export const ${target.name}\\s*=\\s*")([^"]+)(")`);
  if (!re.test(raw)) {
    throw new Error(`Could not find ${target.name} in ${target.rel}`);
  }
  const updated = raw.replace(re, `$1${nextVersion}$3`);
  fs.writeFileSync(fullPath, updated, "utf8");
  console.log(`Updated ${target.rel} (${target.name}) -> ${nextVersion}`);
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../packages/runner/dist/bin/zimo.js", import.meta.url));
const installed = process.platform === "win32"
  ? ["cmd.exe", ["/d", "/c", "zimo.cmd --help"]]
  : ["zimo", ["--help"]];
const direct = [process.execPath, [entry, "--help"]];
const samples = { direct: [], installed: [] };
const env = { ...process.env, ZIMO_HOME: join(tmpdir(), `zimo-help-${randomUUID()}`) };
let expected;
for (let i = 0; i < 33; i++) {
  for (const [name, [command, args]] of Object.entries({ direct, installed })) {
    const start = performance.now();
    const output = execFileSync(command, args, { env, encoding: "utf8", timeout: 10000 });
    const ms = performance.now() - start;
    expected ??= output;
    assert.match(output, /Usage:/);
    assert.equal(output, expected);
    assert(!existsSync(env.ZIMO_HOME), "help created ZIMO_HOME");
    if (i === 0) console.log(name, "first ms", ms);
    if (i >= 3) samples[name].push(ms);
  }
}
for (const [name, times] of Object.entries(samples)) {
  times.sort((a, b) => a - b);
  console.log(name, "ms", { n: times.length, p50: (times[14] + times[15]) / 2, p95: times[28] });
}

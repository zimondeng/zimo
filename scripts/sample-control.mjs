import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function sampleControl(root, hostPid, work, tree = false) {
  const sampler = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-File",
    fileURLToPath(new URL("./sample-control.ps1", import.meta.url)), String(process.pid), String(hostPid), ...(tree ? ["-Tree"] : [])],
    { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], timeout: 60000 });
  const closed = once(sampler, "close");
  const lines = createInterface({ input: sampler.stdout })[Symbol.asyncIterator]();
  try {
    assert.equal((await lines.next()).value, "ready");
    const runner = await work();
    fs.writeFileSync(path.join(root, "stop"), "");
    const sample = JSON.parse((await lines.next()).value);
    assert.equal((await closed)[0], 0);
    assert(sample.samples >= 2 && sample.peakMiB >= sample.hostPeakMiB);
    return { runner, sample };
  } finally {
    if (sampler.exitCode === null) sampler.kill();
  }
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HostClient } from "../packages/runner/dist/rpc/host-client.js";

const candidate = fileURLToPath(new URL("../packages/host/dist/bin/zimo-host.js", import.meta.url));
const hosts = process.argv[2] ? [path.resolve(process.argv[2]), candidate] : [candidate];

async function measure(bin) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-rpc-"));
  const workspace = path.join(root, "repo");
  const host = new HostClient({
    hostArgs: [bin, "--mock-workers", "--zimo-home", path.join(root, "home"), "--allowed-workspace", workspace],
  });
  let dispatch = Promise.resolve();
  try {
    execFileSync("git", ["init", "-q", workspace]);
    execFileSync("git", ["config", "core.fsmonitor", "node .git/slow.cjs"], { cwd: workspace });
    const marker = path.join(workspace, ".git", "started");
    fs.writeFileSync(path.join(workspace, ".git", "slow.cjs"), `
      require("node:fs").writeFileSync(".git/started", "");
      setTimeout(() => process.stdout.write("token\\0/\\0"), 150);
    `);
    const { taskId } = await host.createTask({ workspace, goal: "check responsiveness" });
    const pending = host.dispatchTask({
      taskId, workspace, mode: "workspace-write", worker: "codex", role: "developer",
      prompt: "test", idempotencyKey: "write",
    });
    dispatch = pending.then(() => undefined, () => undefined);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await delay(5);
    assert(fs.existsSync(marker), "Git did not start the fsmonitor fixture");
    const start = performance.now();
    const replies = await Promise.all(Array.from({ length: 4 }, () => host.queryTask({ taskId })));
    const ms = performance.now() - start;
    for (const reply of replies) assert.equal(reply.task.taskId, taskId);
    const { dispatchId } = await pending;
    assert.equal((await host.waitForDispatch(dispatchId)).status, "SUCCEEDED");
    return ms;
  } finally {
    await Promise.allSettled([dispatch, host.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const samples = hosts.map(() => []);
for (let i = 0; i < 33; i++) {
  for (const [index, bin] of hosts.entries()) {
    const ms = await measure(bin);
    if (i === 0) console.log(bin, "first ms", ms);
    if (i >= 3) samples[index].push(ms);
  }
}
for (const [index, times] of samples.entries()) {
  times.sort((a, b) => a - b);
  console.log(hosts[index], "4 concurrent query_task calls, ms", {
    n: times.length, p50: (times[14] + times[15]) / 2, p95: times[28],
  });
}

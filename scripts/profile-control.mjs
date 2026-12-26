import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import fs from "node:fs";
import { Session } from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [, script, role, arg, hostUrl] = process.argv;
const current = new URL("../packages/host/dist/index.js", import.meta.url).href;
const workers = ["codex", "claude", "agy", "grok"];
const memory = () => Object.fromEntries(Object.entries(process.memoryUsage())
  .map(([key, bytes]) => [key, bytes / 2 ** 20]));

function summarize({ nodes }) {
  let active = 0, idle = 0;
  const self = new Map(), project = new Map(), paths = new Map();
  const byId = new Map(nodes.map(node => [node.id, node]));
  const pending = [[nodes[0], null]];
  // Attribute native and dependency samples to the nearest project caller once.
  while (pending.length) {
    const [{ callFrame: frame, hitCount: hits, children }, parent] = pending.pop();
    const local = frame.url.match(/\/packages\/(host|runner|protocol)\/dist\/(.+)$/);
    const file = local ? local[1] + "/" + local[2] : frame.url.split("/").pop();
    const key = [file, frame.lineNumber + 1, frame.functionName].join(":");
    const owner = local ? key : parent;
    for (const child of children ?? []) pending.push([byId.get(child), owner]);
    if (!hits) continue;
    if (frame.functionName === "(idle)") {
      idle += hits;
      continue;
    }
    active += hits;
    self.set(key, (self.get(key) ?? 0) + hits);
    if (owner) {
      project.set(owner, (project.get(owner) ?? 0) + hits);
      const route = owner + " -> " + key;
      paths.set(route, (paths.get(route) ?? 0) + hits);
    }
  }
  const top = map => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, 10));
  assert(active > 0);
  return { active, idle, self: top(self), project: top(project), paths: top(paths) };
}

async function profile(work) {
  if (hostUrl) {
    // Compare wall time without the inspector or the RSS sampling timer.
    const start = performance.now();
    const cpu = process.cpuUsage();
    await work();
    const { user, system } = process.cpuUsage(cpu);
    return { elapsedMs: performance.now() - start, cpuMs: (user + system) / 1000 };
  }
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    const startMiB = memory();
    let peakRssMiB = startMiB.rss;
    const timer = setInterval(() => { peakRssMiB = Math.max(peakRssMiB, process.memoryUsage.rss() / 2 ** 20); }, 10);
    const cpu = process.cpuUsage();
    const start = performance.now();
    try { await work(); } finally { clearInterval(timer); }
    const elapsedMs = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    const endMiB = memory();
    const { profile } = await session.post("Profiler.stop");
    return { elapsedMs, cpuMs: (user + system) / 1000, startMiB, endMiB,
      peakRssMiB: Math.max(peakRssMiB, endMiB.rss), ...summarize(profile) };
  } finally {
    session.disconnect();
  }
}

async function sampleControl(root, hostPid, work) {
  const sampler = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-File",
    fileURLToPath(new URL("./sample-control.ps1", import.meta.url)), String(process.pid), String(hostPid)],
    { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], timeout: 60000 });
  const closed = once(sampler, "close");
  const lines = createInterface({ input: sampler.stdout })[Symbol.asyncIterator]();
  try {
    assert.equal((await lines.next()).value, "ready");
    const runner = await profile(work);
    fs.writeFileSync(path.join(root, "stop"), "");
    const sample = JSON.parse((await lines.next()).value);
    assert.equal((await closed)[0], 0);
    assert(sample.samples >= 2 && sample.peakMiB >= sample.hostPeakMiB);
    return { runner, sample };
  } finally {
    if (sampler.exitCode === null) sampler.kill();
  }
}

if (role === "host") {
  const { createHostService, createMockWorkerAdapters, StdioRpcServer } = await import(hostUrl ?? current);
  const hostService = createHostService({ zimoHome: path.join(arg, "home"), allowedWorkspaces: [arg],
    adapters: createMockWorkerAdapters(), maxConcurrentExecutions: 4, tokenOptimizer: false });
  const server = new StdioRpcServer({ hostService });
  try {
    const stats = await profile(async () => {
      server.start();
      await server.waitUntilClosed();
    });
    fs.writeFileSync(path.join(arg, "host.json"), JSON.stringify(stats));
  } finally {
    await hostService.close();
  }
} else if (role === "runner" || role === "compare") {
  const { HostClient } = await import("../packages/runner/dist/rpc/host-client.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-profile-"));
  const compare = role === "compare";
  const client = new HostClient(compare ? {
    zimoHome: path.join(root, "home"), allowedWorkspaces: [root], mockWorkers: true,
    env: { ZIMO_RUST_HOST: hostUrl === "ts" ? "" : hostUrl },
  } : { hostArgs: [script, "host", root, ...(hostUrl ? [hostUrl] : [])] });
  const batches = Number(arg);
  try {
    await client.queryTask({ limit: 1 });
    const work = async () => {
      for (let i = 0; i < batches; i++) {
        await Promise.all(workers.map(async worker => {
          const { taskId } = await client.createTask({ workspace: root, goal: "Read only" });
          const { dispatchId } = await client.dispatchTask({ taskId, workspace: root, worker,
            role: worker === "grok" ? "researcher" : worker === "codex" ? "developer" : "reviewer",
            mode: "read-only", prompt: "Read only", idempotencyKey: taskId, timeoutMs: 10000 });
          const result = await client.waitForDispatch(dispatchId, { taskId, timeoutMs: 5000 });
          assert.equal(result.status, "SUCCEEDED");
          const { executions } = await client.queryTask({ taskId });
          assert.equal(executions.length, 1);
          assert.equal(executions[0].dispatchId, dispatchId);
        }));
      }
    };
    const tasks = batches * workers.length;
    if (compare) {
      const { hostImpl } = await client.hostInfo();
      assert.equal(hostImpl, hostUrl === "ts" ? "ts" : "rust");
      const { runner, sample } = await sampleControl(root, client.child.pid, work);
      console.log(JSON.stringify({ hostImpl, tasks, ...sample, elapsedMs: runner.elapsedMs,
        tasksPerSecond: tasks * 1000 / runner.elapsedMs }));
    } else {
      const runner = await profile(work);
      await client.close();
      const host = JSON.parse(fs.readFileSync(path.join(root, "host.json"), "utf8"));
      console.log(JSON.stringify({ tasks, runner, host }));
    }
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
} else if (role === "--rust-host") {
  const versions = ["ts", path.resolve(arg)];
  fs.accessSync(versions[1], fs.constants.X_OK);
  for (let i = 0; i < (process.argv.includes("--smoke") ? 1 : 33); i++) {
    for (const version of versions) {
      const row = JSON.parse(execFileSync(process.execPath, [script, "compare", "10", version],
        { timeout: 120000, windowsHide: true, encoding: "utf8" }));
      console.log(JSON.stringify({ pair: i, warmup: i < 3, ...row }));
    }
    versions.reverse();
  }
} else if (role === "--baseline") {
  const versions = [["baseline", pathToFileURL(arg).href], ["current", current]];
  for (let i = 0; i < 33; i++) {
    for (const [name, url] of versions) {
      const result = JSON.parse(execFileSync(process.execPath, [script, "runner", "10", url],
        { timeout: 120000, encoding: "utf8" }));
      console.log(JSON.stringify({ name, warmup: i < 3, ...result }));
    }
    versions.reverse();
  }
} else {
  const smoke = process.argv.includes("--smoke");
  for (let i = 0; i < (smoke ? 1 : 3); i++) {
    process.stdout.write(execFileSync(process.execPath, [script, "runner", smoke ? "3" : "100"],
      { timeout: 120000, encoding: "utf8" }));
  }
}

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [, script, role, scenario, arg] = process.argv;
const external = process.argv.includes("--external");
const flags = external ? ["--external"] : [];
const launch = kind => spawn(process.execPath, [script, kind, scenario], {
  windowsHide: true, stdio: ["pipe", "ignore", "inherit"],
});
const workers = ["codex", "claude", "agy", "grok"];
const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

if (role === "worker" || role === "helper") {
  const sample = rss => console.error("node", role, process.pid, rss, cpuMs());
  sample(process.memoryUsage.rss());
  const timer = setInterval(() => sample(process.memoryUsage.rss()), 10);
  process.stdin.on("error", error => {
    if (error.code !== "ECONNRESET") throw error;
  });
  process.stdin.resume();
  if (role === "worker") {
    const helper = launch("helper");
    process.stdin.once("close", () => helper.stdin.end());
    const [code] = await once(helper, "close");
    process.stdin.destroy();
    assert.equal(code, 0);
  } else if (scenario === "success" || scenario === "slow") {
    await delay(scenario === "slow" ? 150 : 30);
    process.stdin.destroy();
  } else await new Promise(resolve => process.stdin.once("close", resolve));
  clearInterval(timer);
  sample(0);
} else if (role === "host") {
  const { createHostService, createMockWorkerAdapters, StdioRpcServer } = await import("../packages/host/dist/index.js");
  const behavior = external ? { handler: async (_req, _hooks, signal) => {
    const child = launch("worker");
    signal.addEventListener("abort", () => child.stdin.end(), { once: true });
    const [code] = await once(child, "close");
    assert.equal(code, 0);
  } } : scenario === "success" ? {} : scenario === "slow" ? { delayMs: 150 } : { shouldTimeout: true };
  const adapters = createMockWorkerAdapters(Object.fromEntries(workers.map(w => [w, behavior])));
  const hostService = createHostService({ zimoHome: path.join(arg, "home"), allowedWorkspaces: [arg],
    adapters, tokenOptimizer: false, maxConcurrentExecutions: 4 });
  const server = new StdioRpcServer({ hostService });
  const sample = () => console.error("sample", process.memoryUsage.rss(), cpuMs());
  server.start();
  sample();
  const timer = setInterval(sample, 10);
  await server.waitUntilClosed();
  clearInterval(timer);
  await hostService.close();
  sample();
} else if (role === "runner") {
  const { HostClient } = await import("../packages/runner/dist/rpc/host-client.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-resources-"));
  const n = Number(arg);
  const nodes = new Map();
  const verifyExit = async () => {
    // A sudden exit may skip final telemetry. Signal 0 only probes liveness.
    const deadline = performance.now() + 3000;
    for (const [pid, p] of nodes) {
      while (true) {
        try { process.kill(pid, 0); }
        catch (error) {
          assert.equal(error.code, "ESRCH");
          break;
        }
        assert(performance.now() < deadline, "Leaked " + p.kind + " " + pid);
        await delay(10);
      }
      p.rss = 0;
    }
  };
  let treePeak = 0;
  // Independent control outside the measured Host tree.
  const witness = external && scenario === "recovery"
    ? spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true }) : null;
  let idle = 0, peak = 0, hostPeak = 0, runnerPeak = 0, hostCpu = 0;
  const open = () => {
    let latest = 0;
    const client = new HostClient({ hostArgs: [script, "host", scenario, root, ...flags],
      onStderr(line) {
        if (line.startsWith("node ")) {
          const [, kind, pid, rss, cpu] = line.split(" ");
          nodes.set(Number(pid), { kind, rss: Number(rss), cpu: Number(cpu) });
          return;
        }
        if (!line.startsWith("sample ")) return;
        const [, host, cpu] = line.split(" ").map(Number);
        const runner = process.memoryUsage.rss();
        idle ||= runner + host;
        peak = Math.max(peak, runner + host);
        treePeak = Math.max(treePeak, runner + host + [...nodes.values()].reduce((sum, p) => sum + p.rss, 0));
        runnerPeak = Math.max(runnerPeak, runner);
        hostPeak = Math.max(hostPeak, host);
        hostCpu += cpu - latest;
        latest = cpu;
      } });
    client.start();
    return client;
  };
  let client = open();
  const close = async crash => {
    // Track the exact spawned child, never a PID recovered from the task database.
    const child = client.child;
    assert(child);
    const closed = new Promise(resolve => child.once("close", resolve));
    if (crash) assert(child.kill("SIGKILL"));
    else await client.close();
    await closed;
    assert(child.exitCode !== null || child.signalCode !== null);
  };
  try {
    const tasks = await Promise.all(workers.slice(0, n).map(async worker =>
      ({ worker, ...await client.createTask({ workspace: root, goal: "Read only" }) })));
    const start = performance.now();
    const attempts = await Promise.all(tasks.map(async ({ taskId, worker }) => {
      const { dispatchId } = await client.dispatchTask({ taskId, workspace: root, worker,
        role: worker === "grok" ? "researcher" : worker === "codex" ? "developer" : "reviewer",
        mode: "read-only", prompt: "Read only", idempotencyKey: taskId,
        timeoutMs: scenario === "timeout" ? (external ? 400 : 80) : 10000 });
      return { taskId, dispatchId };
    }));
    if (external && (scenario === "cancel" || scenario === "recovery")) {
      while (nodes.size < 2 * n && performance.now() - start < 5000) await delay(5);
      assert.equal([...nodes.values()].filter(p => p.rss > 0).length, 2 * n);
      await delay(20);
    }
    if (scenario === "recovery") {
      if (!external) await delay(20);
      await close(true);
      if (external) await verifyExit();
      client = open();
    }
    const results = await Promise.all(attempts.map(async ({ taskId, dispatchId }) => {
      if (scenario === "cancel") await client.cancelTask({ taskId, dispatchId, gracePeriodMs: 100 });
      if (scenario === "recovery") {
        const { executions } = await client.queryTask({ taskId });
        assert.equal(executions.length, 1);
        assert.equal(executions[0].dispatchId, dispatchId);
        return executions[0];
      }
      return client.waitForDispatch(dispatchId, { taskId, timeoutMs: 5000 });
    }));
    const elapsed = performance.now() - start;
    const expected = { timeout: "FAILED", cancel: "CANCELLED", recovery: "UNKNOWN" }[scenario] ?? "SUCCEEDED";
    for (const result of results) {
      assert.equal(result.status, expected);
      if (scenario === "timeout") assert.equal(result.errorMessage, "EXECUTION_TIMEOUT");
    }
    if (external && scenario !== "recovery") await verifyExit();
    await close(false);
    assert(idle > 0 && peak >= idle && hostCpu > 0);
    if (external) {
      for (const kind of ["worker", "helper"])
        assert.equal([...nodes.values()].filter(p => p.kind === kind).length, n);
      assert(treePeak > peak);
      if (witness) assert(witness.kill(0));
    }
    const mib = 1024 ** 2;
    const runnerCpuMs = cpuMs();
    console.log(JSON.stringify({ idleMiB: idle / mib, peakMiB: peak / mib, runnerMiB: runnerPeak / mib,
      hostMiB: hostPeak / mib, runnerCpuMs, hostCpuMs: hostCpu, cpuMs: runnerCpuMs + hostCpu, elapsedMs: elapsed,
      ...(external && { treePeakMiB: treePeak / mib,
        treeCpuMs: runnerCpuMs + hostCpu + [...nodes.values()].reduce((sum, p) => sum + p.cpu, 0) }),
      successPerSec: results.filter(r => r.status === "SUCCEEDED").length * 1000 / elapsed }));
  } finally {
    if (witness && witness.exitCode === null) {
      witness.stdin.end();
      await once(witness, "close");
    }
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
} else {
  for (const scenario of ["success", "slow", "timeout", "cancel", "recovery"]) {
    for (const n of [1, 4]) {
      const rows = [];
      for (let i = 0; i < (process.argv.includes("--smoke") ? 1 : 33); i++) {
        const row = JSON.parse(execFileSync(process.execPath, [script, "runner", scenario, String(n), ...flags],
          { encoding: "utf8", timeout: 30000 }));
        if (!i) console.log(JSON.stringify({ scenario, n, first: row }));
        if (i >= 3) rows.push(row);
      }
      if (!rows.length) continue;
      const summary = {};
      for (const key of Object.keys(rows[0])) {
        const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
        summary[key] = { p50: (sorted[14] + sorted[15]) / 2, p95: sorted[28] };
      }
      console.log(JSON.stringify({ scenario, n, samples: rows.length, summary }));
    }
  }
}

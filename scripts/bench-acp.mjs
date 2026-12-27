import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sampleControl } from "./sample-control.mjs";

const [, script, mode, binary, scenario, count] = process.argv;
const scenarios = ["success", "slow", "timeout", "cancel", "ignore", "recovery"];
assert.equal(process.platform, "win32", "Requires Windows process sampling");
if (mode === "--rust-host") {
  const versions = ["ts", path.resolve(binary)];
  fs.accessSync(versions[1], fs.constants.X_OK);
  const selected = process.argv.slice(4).filter(arg => arg !== "--smoke");
  assert(selected.every(name => scenarios.includes(name)), "Unknown ACP benchmark scenario");
  for (const name of selected.length ? selected : scenarios) for (const n of [1, 4]) {
    for (let pair = 0; pair < (process.argv.includes("--smoke") ? 1 : 33); pair++) {
      for (const version of versions) {
        const row = JSON.parse(execFileSync(process.execPath, [script, "run", version, name, String(n)],
          { timeout: 60000, encoding: "utf8", windowsHide: true }));
        console.log(JSON.stringify({ scenario: name, n, pair, warmup: pair < 3, ...row }));
      }
      versions.reverse();
    }
  }
} else {
  assert(mode === "run" && scenarios.includes(scenario) && ["1", "4"].includes(count));
  const { HostClient } = await import("../packages/runner/dist/rpc/host-client.js");
  const n = Number(count);
  const cancelling = scenario === "cancel" || scenario === "ignore";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-acp-bench-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  // Both production Hosts run "node acp --stdio --add-dir <workspace>" inside the fixture.
  fs.copyFileSync(new URL("./bench-acp-peer.cjs", import.meta.url), path.join(root, "acp"));
  fs.writeFileSync(path.join(root, "models"), 'console.log("fixture")');
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    workers: { agy: { binaryPath: process.execPath, preferAcp: true } }, tokenOptimizer: { enabled: false },
  }));
  const open = () => new HostClient({ cwd: root, zimoHome: home, allowedWorkspaces: [root],
    env: { ZIMO_RUST_HOST: binary === "ts" ? "" : path.resolve(binary), ZIMO_BENCH_SCENARIO: scenario } });
  let client = open();
  const files = () => fs.readdirSync(root).filter(name => name.endsWith(".pid"));
  const task = () => client.createTask({ workspace: root, goal: "Read only" });
  const dispatch = async ({ taskId }, prompt = "Read only") => {
    const { dispatchId } = await client.dispatchTask({ taskId, workspace: root, worker: "agy", role: "reviewer",
      mode: "read-only", idempotencyKey: taskId, prompt, timeoutMs: prompt !== "warmup" && scenario === "timeout" ? 1000 : 10000 });
    return { dispatchId, taskId };
  };
  const witness = scenario === "recovery" ? spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true }) : null;
  try {
    const { hostImpl } = await client.hostInfo();
    assert.equal(hostImpl, binary === "ts" ? "ts" : "rust");
    const warmup = await dispatch(await task(), "warmup");
    const ready = await client.waitForDispatch(warmup.dispatchId);
    assert.equal(ready.outputText, "accepted", JSON.stringify(ready));
    const tasks = await Promise.all(Array.from({ length: n }, task));
    const { runner, sample } = await sampleControl(root, client.child.pid, async () => {
      const start = performance.now();
      const attempts = await Promise.all(tasks.map(t => dispatch(t)));
      if (witness || cancelling) {
        while (fs.readdirSync(root).filter(name => name.endsWith(".ready")).length < n && performance.now() - start < 5000) await delay(5);
        assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".ready")).length, n);
        await delay(50);
        while (fs.readdirSync(root).filter(name => name.endsWith(".sampled")).length < 2 * n) {
          assert(performance.now() - start < 5000, "Failed to capture process handles");
          await delay(5);
        }
      }
      if (witness) {
        const child = client.child;
        const closed = once(child, "close");
        assert(child.kill("SIGKILL"));
        await closed;
        assert(witness.kill(0));
      } else {
        await Promise.all(attempts.map(async ({ dispatchId, taskId }) => {
          if (cancelling) {
            const response = await client.cancelTask({ dispatchId, taskId, gracePeriodMs: 100 });
            if (hostImpl === "rust") assert.equal(response.forcedKill, scenario === "ignore");
          }
          const result = await client.waitForDispatch(dispatchId, { taskId, timeoutMs: 10000 });
          assert.equal(result.status, { cancel: "CANCELLED", ignore: "CANCELLED", timeout: "FAILED" }[scenario] ?? "SUCCEEDED", JSON.stringify(result));
          if (scenario === "timeout") assert.match(result.errorMessage, /EXECUTION_TIMEOUT|timed out/);
          if (result.status === "SUCCEEDED") assert.equal(result.outputText, "accepted");
        }));
      }
      return { elapsedMs: performance.now() - start, attempts };
    }, true);
    for (const kind of ["worker", "helper"]) assert.equal(files().filter(f => f.startsWith(kind)).length, n);
    assert.equal(sample.children, n * 2);
    assert(sample.treePeakMiB > sample.peakMiB);
    const deadline = performance.now() + 3000;
    for (const name of files()) {
      const pid = Number(name.split("-")[1].split(".")[0]);
      while (true) {
        try { process.kill(pid, 0); } catch (error) { assert.equal(error.code, "ESRCH"); break; }
        assert(performance.now() < deadline, "Leaked " + name);
        await delay(10);
      }
    }
    if (witness) {
      const restart = performance.now();
      client = open();
      for (const { taskId, dispatchId } of runner.attempts) {
        const { executions } = await client.queryTask({ taskId });
        assert.equal(executions.length, 1);
        assert.equal(executions[0].dispatchId, dispatchId);
        assert.equal(executions[0].status, "UNKNOWN");
      }
      sample.restartMs = performance.now() - restart;
    }
    console.log(JSON.stringify({ hostImpl, elapsedMs: runner.elapsedMs, ...sample }));
  } finally {
    witness?.stdin.end();
    const closed = client.child && once(client.child, "close");
    await client.close();
    if (closed) assert.equal((await closed)[0], 0);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

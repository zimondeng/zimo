import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
assert.equal(process.argv.length, 4, "Pass the old and new Windows release directories");
const [old, next] = process.argv.slice(2).map(dir => {
  const asset = JSON.parse(fs.readFileSync(path.join(dir, "asset-win32-x64.json"), "utf8"));
  assert.match(asset.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  assert.equal(asset.fileName, "zimo-v" + asset.version + "-win32-x64.zip");
  assert.equal(asset.fileName, path.basename(asset.fileName));
  const archive = path.resolve(dir, asset.fileName);
  assert.equal(fs.statSync(archive).size, asset.size);
  return { asset, archive };
});
let current = old;
const server = createServer((req, res) => {
  const { asset, archive } = current;
  if (req.url === "/latest.json") {
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ schemaVersion: 1, version: asset.version, tag: asset.tag,
      channel: "stable", publishedAt: new Date().toISOString(), minNodeMajor: 24,
      assets: { "win32-x64": { ...asset, url: base + "/" + asset.fileName } } }));
  }
  if (req.url !== "/" + asset.fileName) return res.writeHead(404).end();
  res.setHeader("Content-Length", asset.size);
  fs.createReadStream(archive).pipe(res);
});
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-upgrade-"));
const home = path.join(root, "data");
const workspace = path.join(root, "workspace");
fs.mkdirSync(workspace);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + server.address().port;
const env = { ...process.env, ZIMO_NO_MODIFY_PATH: "1", ZIMO_INSTALL_DIR: root, ZIMO_HOME: home,
  ZIMO_UPDATE_MANIFEST_URL: base + "/latest.json", ZIMO_NO_UPDATE_CHECK: "1",
  ZIMO_DISABLE_AUTO_UPDATE: "1", NO_PROXY: "127.0.0.1" };
delete env.ZIMO_RUST_HOST;
const run = async (...args) => (await promisify(execFile)("pwsh", ["-NoProfile", "-File", ...args],
  { cwd: workspace, env, windowsHide: true, timeout: 180000 })).stdout;
const cli = async (...args) => JSON.parse(await run(path.join(root, "bin/zimo.ps1"), ...args, "--json"));
async function open(release, impl, explicit = false) {
  const version = fs.readFileSync(path.join(root, "current-version"), "utf8").trim();
  assert.equal(version, release.asset.version);
  if (explicit) {
    env.ZIMO_RUST_HOST = impl === "rust" ? "bundled" : "ts";
  } else {
    delete env.ZIMO_RUST_HOST;
  }
  assert.equal((await cli("doctor", "--mock-workers")).host.hostImpl, impl);
  const script = path.join(root, "versions", version, "app/dist/rpc/host-client.js");
  const { HostClient } = await import(pathToFileURL(script));
  const client = new HostClient({ cwd: workspace, env, zimoHome: home, allowedWorkspaces: [workspace],
    mockWorkers: true, privilegedCli: true });
  assert.equal((await client.hostInfo()).hostImpl, impl);
  return client;
}
let client;
try {
  await run(fileURLToPath(new URL("./install.ps1", import.meta.url)));
  // Explicitly verify TS -> Rust (default without env) -> offline TS rollback.
  client = await open(old, "ts", true);
  const { taskId } = await client.createTask({ workspace, goal: "升级验证" });
  const { approvalId } = await client.requestApproval({ taskId, planContent: "升级前计划" });
  await client.close();
  current = next;
  assert.equal((await cli("update")).status, "updated");
  client = await open(next, "rust", false);
  await client.decideApproval({ approvalId, decision: "APPROVED" });
  const request = { taskId, workspace, approvalId, worker: "codex", role: "developer",
    prompt: "升级后结果", mode: "workspace-write", idempotencyKey: "upgrade-once" };
  const { dispatchId } = await client.dispatchTask(request);
  const result = await client.waitForDispatch(dispatchId, { taskId });
  assert.equal(result.status, "SUCCEEDED");
  assert.match(result.outputText, /升级后结果/);
  const before = await client.queryTask({ taskId });
  assert.equal(before.sessions.length, 1);
  assert(before.artifacts.some(a => a.artifactId === result.outputRef.artifactId));
  assert.equal(before.latestApproval.status, "CONSUMED");
  await client.close();
  await new Promise(resolve => server.close(resolve));
  assert.equal((await cli("update", "--rollback")).status, "rolled-back");
  client = await open(old, "ts", true);
  const hit = await client.dispatchTask(request);
  assert.equal(hit.idempotentHit, true);
  assert.equal(hit.dispatchId, dispatchId);
  assert.equal((await client.readResult({ dispatchId })).outputText, result.outputText);
  const after = await client.queryTask({ taskId });
  assert.equal(after.executions.length, 1);
  assert.equal(after.latestApproval.approvalId, approvalId);
  assert.deepEqual(after.latestApproval, before.latestApproval);
  assert.deepEqual(after.sessions.map(s => s.sessionId), before.sessions.map(s => s.sessionId));
  assert.deepEqual(after.artifacts.map(a => a.artifactId).sort(), before.artifacts.map(a => a.artifactId).sort());
  await client.close();
  const db = new DatabaseSync(path.join(home, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE dispatch_id=? AND event_type='worker.finished'").get(dispatchId).n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='index' AND name='idx_events_finished'").get().n, 1);
  } finally { db.close(); }
  console.log("Verified TS install, Rust upgrade, offline TS rollback and one dispatch", old.asset.version, next.asset.version);
} finally {
  server.close();
  await client?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

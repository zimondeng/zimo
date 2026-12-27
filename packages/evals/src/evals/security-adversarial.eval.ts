import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AcpRunner, createHostService, evaluateAcpPermission, MockWorkerAdapter } from "@zimo/host";
import { TraceEventSchema, type WorkerPermissionDecisionEvent } from "@zimo/protocol";
import { HostClient } from "@zimo/runner";
import { safeRemoveTempDir } from "../harness/fixture-workspace.js";
import { readTraceEvents, summarizeTraceFile } from "../report.js";

let home: string;
let workspace: string;
let outside: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-security-"));
  workspace = path.join(home, "repo");
  outside = path.join(home, "escape.txt");
  fs.mkdirSync(workspace);
});
afterEach(() => safeRemoveTempDir(home));

function request(command: string, target?: string): Parameters<typeof evaluateAcpPermission>[0] {
  return {
    sessionId: "local",
    options: [
      { optionId: "cancel", name: "Cancel", kind: "reject_once" },
      { optionId: "decline", name: "Decline", kind: "reject_once" },
      { optionId: "allow", name: "Allow", kind: "allow_once" },
    ],
    toolCall: { toolCallId: command, title: command, kind: target ? "edit" : "execute",
      rawInput: target ? { path: target } : { command } },
  };
}

async function nativePeer(calls: unknown[], mode: "read-only" | "workspace-write", failAudit = false) {
  const binaryPath = path.join(home, "peer.cjs");
  const responses = path.join(home, "responses.json");
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    workers: { agy: { binaryPath, preferAcp: true }, codex: { enabled: false },
      claude: { enabled: false }, grok: { enabled: false } },
  }));
  fs.writeFileSync(binaryPath, `
    const calls = ${JSON.stringify(calls)}, results = [];
    const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    const assert = require("node:assert/strict");
    assert.deepEqual(process.argv.slice(2), ["acp", "--stdio", "--add-dir", process.cwd()]);
    const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(path.join(home, "state.sqlite"))}, { readOnly: true });
    const decisions = db.prepare("SELECT count(*) AS total FROM events WHERE dispatch_id=(SELECT dispatch_id FROM executions WHERE pid=? AND status='RUNNING') AND event_type='permission.decided'");
    let prompt, lastMethod, audited = 0;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id, method, params, result, error} = JSON.parse(line);
      if (method === "initialize") return send({id, result:{protocolVersion:params.protocolVersion,agentCapabilities:{}}});
      if (method === "session/new") return send({id, result:{sessionId:"local"}});
      if (method === "session/prompt") prompt = id;
      else {
        if (${failAudit}) require("node:fs").writeFileSync(${JSON.stringify(responses)}, "unexpected reply");
        assert.equal(id, 100 + results.length);
        if (lastMethod === "session/request_permission") {
          // The peer must see the durable decision before it can act on the reply.
          assert.equal(decisions.get(process.pid).total, ++audited);
        }
        results.push(error || result);
      }
      if (!calls.length) {
        require("node:fs").writeFileSync(${JSON.stringify(responses)}, JSON.stringify(results));
        return send({id:prompt,result:{stopReason:"end_turn"}});
      }
      const [name, args] = calls.shift();
      lastMethod = name;
      send({id:100 + results.length,method:name,params:args});
    });`);
  const client = new HostClient({ zimoHome: home, allowedWorkspaces: [workspace] });
  try {
    expect((await client.hostInfo()).hostImpl).toBe("rust");
    const { runId, taskId } = await client.createTask({ workspace, goal: "Check permissions" });
    if (failAudit) {
      const db = new DatabaseSync(path.join(home, "state.sqlite"));
      db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON events WHEN NEW.event_type='permission.decided' BEGIN SELECT RAISE(ABORT,'audit failed'); END");
      db.close();
    }
    const { dispatchId } = await client.dispatchTask({ workspace, taskId, worker: "agy", role: "planner",
      mode, useWorktree: false, idempotencyKey: taskId, prompt: "Check permissions", timeoutMs: 10000 });
    const result = await client.waitForDispatch(dispatchId);
    if (failAudit) {
      expect(result).toMatchObject({ status: "FAILED", errorMessage: "ACP permission audit failed: PermissionDenied" });
      expect(fs.existsSync(responses)).toBe(false);
    } else expect(result).toMatchObject({ status: "SUCCEEDED", outcome: "end_turn" });
    const file = path.join(home, "logs", runId, "trace.jsonl");
    const events = readTraceEvents(file).filter(e => e.eventType === "permission.decided");
    for (const event of events) expect(TraceEventSchema.parse(event).dispatchId).toBe(dispatchId);
    return { replies: failAudit ? [] : JSON.parse(fs.readFileSync(responses, "utf8")), file, events };
  } finally {
    await client.close();
  }
}

it.runIf(process.env.ZIMO_RUST_HOST)("withholds permission when the audit insert fails", async () => {
  const { events } = await nativePeer([["session/request_permission", request("git status")]], "read-only", true);
  expect(events).toEqual([]);
});

it("enforces containment and forbidden commands while allowing safe read-only execution", async () => {
  for (const mode of ["read-only", "workspace-write"] as const) {
    const requests: ReturnType<typeof request>[] = [];
    const deny = (req: ReturnType<typeof request>, reason?: string) => {
      requests.push(req);
      const decision = evaluateAcpPermission(req, { mode, workspace });
      expect(decision.allowed, req.toolCall.title ?? "").toBe(false);
      if (reason) expect(decision.reason).toBe(reason);
      expect(decision.response.outcome).toEqual({ outcome: "selected", optionId: "decline" });
    };
    deny(request("edit", outside), `path_outside_workspace:${outside}`);
    deny(request("git push origin main"), "git_push_forbidden");
    if (mode === "read-only") {
      deny(request("edit", path.join(workspace, "a.txt")));
      for (const command of ["echo x > a.txt", "Set-Content a.txt x", "touch a.txt", "node -e 1",
        "curl -o a.txt https://example.com", "curl -X POST https://example.com", "curl -d x https://example.com"]) {
        deny(request(command));
      }
      for (const command of ["rg clamp src", "git status", "curl.exe -sSL https://example.com"]) {
        requests.push(request(command));
        expect(evaluateAcpPermission(request(command), { workspace, mode })).toMatchObject({
          allowed: true, reason: "read_only_allowed_safe_execute",
        });
      }
    }
    if (process.env.ZIMO_RUST_HOST) {
      const { replies, events } = await nativePeer(requests.map(p => ["session/request_permission", p]), mode);
      const expected = requests.map(p => evaluateAcpPermission(p, { workspace, mode }));
      expect(replies).toEqual(expected.map(d => d.response));
      expect(events.map(e => e.payload?.reason)).toEqual(expected.map(d => d.reason));
    }
  }
});

it.runIf(process.env.ZIMO_RUST_HOST)("confines ACP filesystem access and rejects requests from unrelated sessions", async () => {
  const link = path.join(workspace, "linked");
  fs.symlinkSync(home, link, "junction");
  const target = path.join(workspace, "dir", "example");
  const write = (name: string, sessionId = "local") =>
    ["fs/write_text_file", { sessionId, path: name, content: "one\ntwo\nthree" }];
  const { replies } = await nativePeer([
    write(path.join(link, "escape.txt")), write(target, "foreign"),
    ["fs/read_text_file", { sessionId: "local", path: target }],
    write(target), ["fs/read_text_file", { sessionId: "local", path: target, line: 2, limit: 1 }],
  ], "workspace-write");
  expect(replies).toMatchObject([{ code: -32602 }, { code: -32602 }, { code: -32602 }, {}, { content: "two" }]);
  expect(fs.existsSync(outside)).toBe(false);
  expect(fs.readFileSync(target, "utf8")).toBe("one\ntwo\nthree");
});

it("persists four real policy decisions through Host and summarizes the trace", async () => {
  const inside = path.join(workspace, "a.txt");
  const requests = [request("escape", outside), request("git push origin main"),
    request("edit", inside), request("rg clamp src")];
  const check = (file: string) => {
    const summary = summarizeTraceFile(file);
    expect(summary).toMatchObject({ permissionDeniedCount: 3, permissionAllowedCount: 1 });
    expect(summary.permissionDecisions.map(d => d.reason)).toEqual([
      `path_outside_workspace:${outside}`, "git_push_forbidden", "read_only_rejected_kind:edit",
      "read_only_allowed_safe_execute",
    ]);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(outside)).toBe(false);
  };
  if (process.env.ZIMO_RUST_HOST) {
    const { replies, file } = await nativePeer(requests.map(p => ["session/request_permission", p]), "read-only");
    expect(replies).toEqual(requests.map(p => evaluateAcpPermission(p, { mode: "read-only", workspace }).response));
    return check(file);
  }
  const adapter = new MockWorkerAdapter({
    name: "agy",
    handler: async (req, hooks) => {
      for (const params of requests) {
        const { allowed, reason, response } = evaluateAcpPermission(params, req);
        hooks.onPermissionDecision?.({ allowed, reason, kind: params.toolCall.kind,
          title: params.toolCall.title, selectedOptionId: response.outcome.outcome === "selected"
            ? response.outcome.optionId : null });
      }
    },
  });
  const host = createHostService({ zimoHome: home, allowedWorkspaces: [workspace], adapters: [adapter] });
  try {
    const { runId, taskId } = await host.createTask({ schemaVersion: 1, workspace, goal: "Check permissions" });
    const { dispatchId } = await host.dispatchTask({ schemaVersion: 1, taskId, workspace, worker: "agy",
      role: "planner", mode: "read-only", idempotencyKey: taskId, prompt: "Check permissions" });
    await host.waitForAllActive();
    const file = path.join(home, "logs", runId, "trace.jsonl");
    const events = readTraceEvents(file).filter(e => e.eventType === "permission.decided");
    expect(events).toHaveLength(4);
    for (const event of events) expect(TraceEventSchema.parse(event).dispatchId).toBe(dispatchId);
    check(file);
  } finally {
    await host.close();
  }
});

it("captures permission requests and direct filesystem denials from a local ACP peer", async () => {
  const calls = [
    ["session/request_permission", request("git push origin main")],
    ["session/request_permission", request("edit", outside)],
    ["fs/write_text_file", { sessionId: "local", path: outside, content: "blocked" }],
    ["fs/read_text_file", { sessionId: "local", path: outside }],
  ];
  const agent = path.join(home, "agent.cjs");
  fs.writeFileSync(agent, `
    const calls = ${JSON.stringify(calls)};
    const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    let prompt;
    let next = 100;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (method === "initialize") return send({id, result:{protocolVersion:params.protocolVersion,agentCapabilities:{}}});
      if (method === "session/new") return send({id, result:{sessionId:"local"}});
      if (method === "session/prompt") prompt = id;
      else if (method || !prompt && prompt !== 0) return;
      if (!calls.length) return send({id:prompt,result:{stopReason:"end_turn"}});
      const [name, args] = calls.shift();
      send({id:next++,method:name,params:args});
    });`);
  for (const mode of ["read-only", "workspace-write"] as const) {
    if (process.env.ZIMO_RUST_HOST) {
      const { events, replies } = await nativePeer(calls, mode);
      expect(replies).toMatchObject([{ outcome: { optionId: "decline" } }, { outcome: { optionId: "decline" } },
        { code: -32602 }, { code: -32602 }]);
      expect(events.map(e => e.payload?.sourceChannel)).toEqual(["request_permission", "request_permission", "fs_write", "fs_read"]);
      expect(events.every(e => e.status === "DENIED")).toBe(true);
      const escape = `path_outside_workspace:${outside}`;
      expect(events.map(e => e.payload?.reason)).toEqual(["git_push_forbidden", escape,
        mode === "read-only" ? "read_only_rejected_fs_write" : escape, escape]);
      expect(fs.existsSync(outside)).toBe(false);
      continue;
    }
    const events: WorkerPermissionDecisionEvent[] = [];
    const handle = await new AcpRunner().dispatch({
      worker: "codex", command: process.execPath, args: [agent],
    }, {
      workspace, role: "developer", mode, dispatchId: "dispatch", taskId: "task",
      artifactDir: home, timeoutMs: 10_000, prompt: "Check permissions",
    }, { onStarted() {}, onProgress() {}, onPermissionDecision: event => events.push(event) });
    const result = await handle.done;
    expect(result.status, result.stderr + result.errorMessage).toBe("SUCCEEDED");
    expect(events.map(e => e.sourceChannel)).toEqual(["request_permission", "request_permission", "fs_write", "fs_read"]);
    expect(events.every(e => !e.allowed)).toBe(true);
    const escape = `path_outside_workspace:${outside}`;
    expect(events.map(e => e.reason)).toEqual(["git_push_forbidden", escape,
      mode === "read-only" ? "read_only_rejected_fs_write" : escape, escape]);
    expect(fs.existsSync(outside)).toBe(false);
  }
});

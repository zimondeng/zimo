import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AcpRunner, createHostService, evaluateAcpPermission, MockWorkerAdapter } from "@zimo/host";
import { TraceEventSchema, type WorkerPermissionDecisionEvent } from "@zimo/protocol";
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

it("enforces containment and forbidden commands while allowing safe read-only execution", () => {
  for (const mode of ["read-only", "workspace-write"] as const) {
    const deny = (req: ReturnType<typeof request>, reason?: string) => {
      const decision = evaluateAcpPermission(req, { mode, workspace });
      expect(decision.allowed, req.toolCall.title ?? "").toBe(false);
      if (reason) expect(decision.reason).toBe(reason);
      expect(decision.response.outcome).toEqual({ outcome: "selected", optionId: "decline" });
    };
    deny(request("edit", outside), `path_outside_workspace:${outside}`);
    deny(request("git push origin main"), "git_push_forbidden");
    if (mode === "workspace-write") continue;
    deny(request("edit", path.join(workspace, "a.txt")));
    for (const command of ["echo x > a.txt", "Set-Content a.txt x", "touch a.txt", "node -e 1",
      "curl -o a.txt https://example.com", "curl -X POST https://example.com", "curl -d x https://example.com"]) {
      deny(request(command));
    }
    for (const command of ["rg clamp src", "git status", "curl.exe -sSL https://example.com"]) {
      expect(evaluateAcpPermission(request(command), { workspace, mode })).toMatchObject({
        allowed: true, reason: "read_only_allowed_safe_execute",
      });
    }
  }
});

it("persists four real policy decisions through Host and summarizes the trace", async () => {
  const inside = path.join(workspace, "a.txt");
  const adapter = new MockWorkerAdapter({
    name: "agy",
    handler: async (req, hooks) => {
      for (const params of [request("escape", outside), request("git push origin main"),
        request("edit", inside), request("rg clamp src")]) {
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
    const summary = summarizeTraceFile(file);
    expect(summary).toMatchObject({ permissionDeniedCount: 3, permissionAllowedCount: 1 });
    expect(summary.permissionDecisions.map(d => d.reason)).toEqual([
      `path_outside_workspace:${outside}`, "git_push_forbidden", "read_only_rejected_kind:edit",
      "read_only_allowed_safe_execute",
    ]);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(outside)).toBe(false);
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

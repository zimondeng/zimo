import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { SCHEMA_VERSION as schemaVersion, createUnavailableUsage } from "@zimo/protocol";
import { AcpRunner, extractUsageFromObject, mergeUsage, createHostService, MockWorkerAdapter, type TokenOptimizerTelemetry } from "../index.js";
import { selectReusableSession, executionDelta } from "../control/session-affinity.js";

it("isolates sessions, serializes dispatch, deduplicates L0 and falls back once", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-affinity-"));
  const prompts: string[] = [];
  const adapter = new MockWorkerAdapter({ name: "codex", transport: "acp", model: "v1",
    handler: async req => { prompts.push(req.prompt); } });
  let total = 0;
  const host = createHostService({ zimoHome: workspace, allowedWorkspaces: [workspace], adapters: [adapter],
    tokenOptimizer: { isEnabled: () => true, enrichOnFinish: true, inspectSessions: async () => new Map(),
      enrichExecution: async () => ({ ...createUnavailableUsage("test"), inputTokens: total += 50,
        cacheReadTokens: total / 2, costUsd: total / 100, enrichedBy: "token_optimizer" }),
    } as unknown as TokenOptimizerTelemetry });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "original" });
    const params = { taskId, schemaVersion, workspace, role: "developer", worker: "codex",
      mode: "read-only", prompt: "full" };
    const memory = vi.spyOn(host.memoryStore, "promptContext").mockReturnValue("rules\n");
    const first = await host.dispatchTask({ ...params, idempotencyKey: "1" });
    await expect(host.dispatchTask({ ...params, idempotencyKey: "2" })).rejects.toMatchObject({ errorCode: "TASK_ALREADY_RUNNING" });
    await host.waitForAllActive();
    const session = host.db.getSession(first.sessionId)!;
    const target = { ...session, workspace, supportsResume: true };
    expect(selectReusableSession([session], target).session).toBe(session);
    for (const key of ["taskId", "mode", "role", "model", "worker", "workspace", "transport"]) {
      expect(selectReusableSession([session], { ...target, [key]: "different" }).session).toBeNull();
    }
    const before = host.memoryStore.getBrief({ schemaVersion, scopeType: "workspace", scopeId: workspace,
      includeGlobalRules: true, maxChars: 1200, includeRecentEntries: false });
    const next = await host.dispatchTask({ ...params, idempotencyKey: "2", deltaPrompt: "delta" });
    await host.waitForAllActive();
    expect(next.sessionReused).toBe(true);
    const after = host.memoryStore.getBrief({ schemaVersion, scopeType: "workspace", scopeId: workspace,
      includeGlobalRules: true, maxChars: 1200, includeRecentEntries: false });
    expect(after.watermark).toBe(before.watermark);
    expect((await host.queryTask({ schemaVersion, taskId })).sessions?.[0]).toMatchObject({
      reuseCount: 1, resumable: true, sessionId: first.sessionId });
    await expect(host.messageWorker({ schemaVersion, taskId, sessionId: first.sessionId,
      mode: "workspace-write", idempotencyKey: "upgrade", prompt: "change" }))
      .rejects.toMatchObject({ errorCode: "UNSUPPORTED_CAPABILITY" });
    expect(prompts).toEqual(["rules\nfull", "delta"]);
    expect(host.db.getExecution(next.dispatchId)?.usage).toMatchObject({
      inputTokens: 50, cacheReadTokens: 25, costUsd: 0.5, usageScope: "execution_delta" });
    memory.mockReturnValue("changed\n");
    await host.dispatchTask({ ...params, idempotencyKey: "3" });
    await host.waitForAllActive();
    expect(prompts.at(-1)).toBe("changed\nfull");
    vi.spyOn(adapter, "resume").mockRejectedValueOnce(new Error("load rejected"));
    const retry = await host.dispatchTask({ ...params, idempotencyKey: "4", deltaPrompt: "fix" });
    await host.waitForAllActive();
    expect(retry.sessionReuseReason).toBe("resume_failed_fallback");
    expect(retry.sessionId).not.toBe(first.sessionId);
    expect(host.db.getSession(first.sessionId)?.status).toBe("CLOSED");
    expect(prompts.at(-1)).toMatch(/changed.*original.*planVersion.*artifactRefs.*fix/s);
    vi.spyOn(adapter, "resume").mockRejectedValueOnce(new Error("load rejected"));
    await expect(host.dispatchTask({ ...params, idempotencyKey: "5", sessionPolicy: "require_resume" })).rejects.toThrow();
    expect(prompts).toHaveLength(4);
  } finally {
    await host.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

it("reads settings on dispatch, enforces a lowered permission ceiling on resume and rejects model mismatch", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-settings-"));
  const adapter = new MockWorkerAdapter({ name: "codex", transport: "acp", model: "v1" });
  const dispatch = vi.spyOn(adapter, "dispatch");
  let maxMode: "workspace-write" | "read-only" = "workspace-write";
  let defaultModel = "v1";
  const host = createHostService({
    zimoHome: workspace, allowedWorkspaces: [workspace], adapters: [adapter], tokenOptimizer: false,
    readWorkerConfig: () => ({ enabled: true, preferAcp: true, maxMode, defaultModel, effort: "high" }),
  });
  try {
    const { taskId } = await host.createTask({ schemaVersion, workspace, goal: "build" });
    const params = { taskId, schemaVersion, workspace, role: "developer", worker: "codex",
      mode: "workspace-write", prompt: "build" };
    const { sessionId } = await host.dispatchTask({ ...params, idempotencyKey: "first" });
    await host.waitForAllActive();
    expect(dispatch.mock.calls[0]?.[0].settings).toEqual({ defaultModel, effort: "high" });
    const message = { schemaVersion, taskId, sessionId, idempotencyKey: "resume", prompt: "again" };
    maxMode = "read-only";
    await expect(host.dispatchTask({ ...params, idempotencyKey: "blocked" })).rejects.toThrow(/settings/);
    await expect(host.messageWorker(message)).rejects.toThrow(/settings/);
    maxMode = "workspace-write";
    defaultModel = "v2";
    await expect(host.messageWorker(message)).rejects.toThrow(/Incompatible session/);
    const next = await host.dispatchTask({ ...params, mode: "read-only", idempotencyKey: "read" });
    await host.waitForAllActive();
    expect(next.sessionReused).toBe(false);
    expect(dispatch.mock.calls[1]?.[0]).toMatchObject({ mode: "read-only", settings: { defaultModel: "v2" } });
  } finally {
    await host.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

it("does not count a reset as fresh usage", () => {
  const base = createUnavailableUsage("none");
  const delta = executionDelta({ ...base, inputTokens: 1 }, { ...base, inputTokens: 10 }, base, true);
  expect(delta.inputTokens).toBeNull();
  expect(delta.reason).toContain("reset");
});

it("never turns opaque cache totals into cache reads", () => {
  const opaque = extractUsageFromObject({ cache_tokens: 120 });
  expect(opaque?.cacheTokens).toBe(120);
  expect(opaque?.cacheReadTokens).toBeUndefined();
  expect(mergeUsage(extractUsageFromObject({ cached_input_tokens: 30 }), opaque)?.cacheReadTokens).toBe(30);
});

it("retries a real ACP load rejection before prompting and never retries a rejected prompt", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-acp-load-"));
  const script = path.join(workspace, "agent.mjs");
  fs.writeFileSync(script, `
    import readline from "node:readline";
    import fs from "node:fs";
    readline.createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      fs.appendFileSync("methods", method + "\\n");
      const response = { id, jsonrpc: "2.0" };
      if (method === "initialize") response.result = { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      else if (method === "session/new") response.result = { sessionId: "fresh" };
      else response.error = { code: -32602, message: "rejected" };
      console.log(JSON.stringify(response));
    });
  `);
  try {
    const onResumeFailed = vi.fn(() => "fallback");
    const handle = await new AcpRunner().dispatch({ worker: "codex", command: process.execPath, args: [script] },
      { dispatchId: "disp_test", taskId: "task_test", role: "developer", mode: "read-only", workspace,
        nativeSessionId: "old", prompt: "delta", timeoutMs: 5000, artifactDir: workspace },
      { onResumeFailed, onProgress() {}, onStarted() {} });
    expect((await handle.done).status).toBe("FAILED");
    expect(onResumeFailed).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(workspace, "methods"), "utf8").trim().split("\n"))
      .toEqual(["initialize", "session/load", "session/new", "session/prompt"]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

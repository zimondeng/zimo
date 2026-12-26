import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { buildRunnerTools, resolvePiProvider, PiRunner, SuperagentRunner, createScriptedRunnerStreamFn, compactConversationIfNeeded,
  estimateContextFill, type HostRpcClient } from "../index.js";

it("pins L0 and keeps skills and checkpoints outside the system prefix", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-prefix-"));
  const dir = path.join(workspace, "skills", "inspect");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: inspect\ndescription: Inspect files\n---\nUnique skill body");
  const brief = vi.fn(async () => ({ contentMd: "pinned" }));
  const seen: string[][] = [];
  const runner = new SuperagentRunner({ workspace, zimoHome: workspace,
    hostClient: { onEvent: () => () => {}, memoryGetBrief: brief } as unknown as HostRpcClient,
    streamFn: createScriptedRunnerStreamFn(Array.from({ length: 4 }, () => ctx => {
      seen.push(ctx.messages.map(m => JSON.stringify(m.content)));
      return { text: "done" };
    })) });
  try {
    await runner.init();
    const hash = runner.getPrefixHash();
    await runner.sendMessage("first");
    brief.mockResolvedValue({ contentMd: "new entry" });
    expect(runner.activateSkill("inspect")).toBeTruthy();
    await runner.sendMessage("second");
    expect(seen[1]![0]).not.toContain("Unique skill body");
    expect(seen[1]!.at(-1)).toContain("Unique skill body");
    await runner.sendMessage("third");
    expect(runner.forceCompact().compacted).toBe(true);
    await runner.sendMessage("fourth");
    expect(seen[3]![1]).toContain("Earlier conversation summary");
    expect(runner.getPrefixHash()).toBe(hash);
    expect(brief).toHaveBeenCalledTimes(1);
    expect(brief).toHaveBeenCalledWith(expect.objectContaining({ includeRecentEntries: false }));
    const options = { contextWindow: 100000, systemPromptTokens: 100, checkpointTokens: 0,
      lastReportedInputTokens: 65000, lastCompactTurn: 2, turnNumber: 3 };
    const compact = (tokens: number) => compactConversationIfNeeded(runner.store,
      runner.getConversation().conversationId, { ...options, lastReportedInputTokens: tokens });
    expect(compact(65000).compacted).toBe(false);
    expect(estimateContextFill({ ...options, turns: [], lastReportedInputTokens: 95000 }).shouldHardTrim).toBe(true);
    expect(compact(95000).compacted).toBe(true);
  } finally {
    runner.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

it("separates billed and catalog costs across a Pi tool loop", async () => {
  const cost = { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 };
  const runner = new PiRunner({
    hostClient: { listWorkers: async () => ({ workers: [] }) } as unknown as HostRpcClient,
    streamFn: createScriptedRunnerStreamFn([
      { toolCalls: [{ name: "list_workers", arguments: {} }],
        usage: { input: 12, cacheWrite: 18, cost: { ...cost, totalFromProvider: true } } },
      { text: "done", usage: { input: 5, cacheRead: 18, cost } },
    ]),
  });
  expect((await runner.prompt("list workers")).usage).toMatchObject({
    inputTokens: 17, cacheReadTokens: 18, cacheCreationTokens: 18, cacheTokens: 36,
    costUsd: 0.02, measuredCostUsd: 0.01, estimatedCostUsd: 0.01, inputSemantics: "exclusive_of_cache",
  });
});

it("sends compact bounded wait results and retains the full output reference", async () => {
  const dispatch = vi.fn(async () => ({ dispatchId: "d", status: "RUNNING" }));
  const result = { outputText: "a".repeat(5000), outputRef: { artifactId: "art" } };
  const tools = buildRunnerTools({ dispatchTask: dispatch, messageWorker: dispatch,
    waitForDispatch: async () => result } as unknown as HostRpcClient);
  for (const name of ["dispatch_task", "message_worker"]) {
    const tool = tools.find(t => t.name === name)!;
    const reply = await tool.execute("test", { taskId: "t", sessionId: "s", wait: true,
      worker: "codex", role: "developer", mode: "read-only", workspace: "/repo",
      sessionPolicy: "auto", preferredSessionId: "s", deltaPrompt: "fix" });
    expect(reply.details).toMatchObject({ result: { outputText: "a".repeat(1500),
      outputTruncated: true, outputRef: result.outputRef } });
    expect(reply.content[0]).toMatchObject({ text: JSON.stringify(reply.details) });
    expect(result.outputText.length).toBe(5000);
  }
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
    sessionPolicy: "auto", preferredSessionId: "s", deltaPrompt: "fix" }));
});

it("keeps custom proxy cache key changes opt-in", () => {
  const config = { provider: "custom", model: "local", baseUrl: "http://localhost:8000/v1",
    apiKeyEnv: "LOCAL_TEST", apiKeyConfigured: false, source: "config" as const };
  expect(resolvePiProvider(config, {}).model.compat).toBeUndefined();
  expect(resolvePiProvider({ ...config, promptCacheKeyMode: "disabled" }, {}).model.compat)
    .toMatchObject({ promptCacheKeyMode: "disabled" });
});

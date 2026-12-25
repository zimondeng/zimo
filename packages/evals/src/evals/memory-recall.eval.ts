import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect } from "vitest";
import { describeEval } from "vitest-evals";
import type { MemoryReadResult, MemorySearchResult, MemoryUpsertNoteParams } from "@zimo/protocol";
import {
  createScriptedRunnerStreamFn, getLastToolResultJson, HostClient, PiRunner, runZimoCli,
} from "@zimo/runner";
import { safeRemoveTempDir } from "../harness/fixture-workspace.js";
import { zimoOfflineHarness } from "../harness/zimo-harness.js";

const command = 'pnpm exec vitest run -t "ledger rounding"';
let workspace: string;
let host: HostClient;
let taskId: string;

beforeEach(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-recall-"));
  const zimoHome = path.join(workspace, "home");
  host = new HostClient({ zimoHome, allowedWorkspaces: [workspace], mockWorkers: true });
  taskId = (await host.createTask({ goal: "Check rounding", workspace })).taskId;
  const { approvalId, planVersion } = await host.requestApproval({ taskId, planContent: "Run focused tests" });
  expect(await runZimoCli(["approve", approvalId, "--zimo-home", zimoHome, "--mock-workers"], {
    stdout: { write: () => true },
  })).toBe(0);
  const { dispatchId } = await host.dispatchTask({
    taskId, workspace, worker: "codex", role: "developer", mode: "workspace-write",
    approvalId, planVersion, idempotencyKey: "focused-tests", prompt: command,
  });
  expect((await host.waitForDispatch(dispatchId)).status).toBe("SUCCEEDED");
});

afterEach(async () => {
  await host.close();
  safeRemoveTempDir(workspace);
});

describeEval("SQLite memory recall", { harness: zimoOfflineHarness }, test => {
  test("captures L2 once and invalidates the L0 brief when cited L1 decisions change", async () => {
    expect((await host.memoryStats()).l2ByKind).toMatchObject({
      "task.created": 1, "plan.frozen": 1, "approval.decided": 1,
      "dispatch.prompt": 1, "execution.result": 1,
    });
    await host.memoryBackfill();
    expect((await host.memoryBackfill()).inserted).toBe(0);
    const { entries } = await host.memoryRead({ taskId, kind: "dispatch.prompt", limit: 1, maxChars: 1024 });
    const sourceEntryIds = [entries[0]!.entryId];
    const note: Omit<MemoryUpsertNoteParams, "schemaVersion"> = {
      scopeType: "global", category: "decision", slug: "checks", title: "Checks", body: command,
      status: "active", tags: [], sourceEntryIds, createdBy: "offline-eval",
    };
    expect((await host.memoryUpsertNote(note)).note.sourceEntryIds).toEqual(sourceEntryIds);
    await host.memoryProfile({ action: "set", key: "style", value: "concise", sourceEntryIds });
    const first = await host.memoryGetBrief();
    expect(first.cacheHit).toBe(false);
    expect(first.contentMd).toContain(command);
    expect(first.contentMd).toContain("concise");
    expect((await host.memoryGetBrief()).cacheHit).toBe(true);
    await host.memoryUpsertNote({ ...note, slug: "review", body: "Review rounding" });
    const updated = await host.memoryGetBrief();
    expect(updated.cacheHit).toBe(false);
    expect(updated.contentMd).toContain("Review rounding");
  });

  test("recalls an earlier command verbatim and blocks every prohibited SQL call", async () => {
    const denied = ["DELETE FROM memory_entries", "ATTACH DATABASE ':memory:' AS other", "PRAGMA table_info(tasks)"];
    const runner = new PiRunner({
      hostClient: host, enableMemoryTools: true,
      streamFn: createScriptedRunnerStreamFn([
        { toolCalls: [{ name: "memory_search", arguments: { query: "ledger", layer: "l2", kinds: ["dispatch.prompt"] } }] },
        ctx => {
          const hit = getLastToolResultJson<MemorySearchResult>(ctx, "memory_search")!.hits[0]!;
          return { toolCalls: [{ name: "memory_read", arguments: { entryId: hit.id } }] };
        },
        ctx => {
          const entry = getLastToolResultJson<MemoryReadResult>(ctx, "memory_read")!.entries[0]!;
          return { toolCalls: [{ name: "memory_query_sql", arguments: {
            sql: "SELECT content FROM memory_entries WHERE entry_id = ?", params: [entry.entryId],
          } }] };
        },
        { toolCalls: denied.map(sql => ({ name: "memory_query_sql", arguments: { sql } })) },
        ctx => {
          const read = getLastToolResultJson<MemoryReadResult>(ctx, "memory_read")!;
          return { text: read.entries[0]!.content };
        },
      ]),
    });
    const run = await runner.prompt("What exact command checked ledger rounding?");
    expect(run.errorMessage).toBeUndefined();
    expect(run.finalText).toBe(command);
    expect(run.toolCalls.map(call => call.toolName)).toEqual([
      "memory_search", "memory_read", "memory_query_sql", ...denied.map(() => "memory_query_sql"),
    ]);
    expect(run.toolCalls[1]!.result).toMatchObject({ entries: [{ taskId, content: command }] });
    expect(run.toolCalls[2]!.result).toMatchObject({ rows: [{ content: command }] });
    for (const call of run.toolCalls.slice(3)) {
      expect(call.isError).toBe(true);
      expect(call.result).toMatchObject({ errorCode: "INVALID_PARAMS" });
    }
  });
});

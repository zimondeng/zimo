import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  createHostService,
  createMockWorkerAdapters,
  type HostService,
} from "../index.js";

const base = { schemaVersion: 1 } as const;
let host: HostService;
let workspace: string;
let prompts: string[];
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-memory-"));
  prompts = [];
  host = createHostService({
    zimoHome: path.join(workspace, "home"),
    allowedWorkspaces: [workspace],
    adapters: createMockWorkerAdapters({
      agy: {
        supportsResume: true,
        nativeSessionId: "test",
        outputText: "answer",
        stderr: "diagnostic",
        handler: async (req) => {
          prompts.push(req.prompt);
        },
      },
    }),
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await host.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

it("captures six lifecycle kinds after commit and backfills only eligible legacy rows", async () => {
  const { taskId, runId } = await host.createTask({
    ...base,
    workspace,
    goal: "capture",
  });
  const { approvalId, artifactId } = await host.requestApproval({
    ...base,
    taskId,
    planContent: "frozen",
  });
  await host.decideApproval({ ...base, approvalId, decision: "APPROVED" });
  await host.invoke("memory_profile", {
    ...base,
    action: "set",
    key: "style",
    value: "brief",
  });
  const { sessionId } = await host.dispatchTask({
    ...base,
    taskId,
    workspace,
    worker: "agy",
    role: "planner",
    mode: "read-only",
    prompt: "hello",
    idempotencyKey: "one",
  });
  await host.waitForAllActive();
  await host.messageWorker({
    ...base,
    taskId,
    sessionId,
    prompt: "again",
    idempotencyKey: "two",
  });
  await host.waitForAllActive();
  expect(prompts[0]).toMatch(
    /^Memory Context \(L0\):\n- style: brief\n\nhello/,
  );
  expect((await host.invoke("memory_stats", base)).l2ByKind).toEqual({
    "task.created": 1,
    "plan.frozen": 1,
    "approval.decided": 1,
    "dispatch.prompt": 1,
    "worker.message": 1,
    "execution.result": 2,
  });
  for (const [eventType, status] of [
    ["worker.progress", null],
    ["permission.decided", "DENIED"],
    ["permission.decided", "APPROVED"],
    ["error", null],
  ] as const)
    host.traceWriter.emit({
      runId,
      taskId,
      eventType,
      status,
      payload: { message: "legacy" },
    });
  const backfill = (options = {}) =>
    host.invoke("memory_backfill", { ...base, ...options });
  expect(await backfill({ dryRun: true })).toMatchObject({
    scanned: 7,
    skipped: 5,
    inserted: 2,
  });
  expect(host.memoryStore.stats().l2Total).toBe(7);
  const outside = path.join(workspace, "outside.txt");
  fs.writeFileSync(outside, "must not read");
  host.db.raw
    .prepare("UPDATE artifacts SET locator=? WHERE artifact_id=?")
    .run(outside, artifactId);
  host.db.raw.exec("DELETE FROM memory_entries");
  expect((await backfill({ limit: 1 })).scanned).toBe(1);
  expect(await backfill()).toMatchObject({
    inserted: 6,
    byKind: { "event.error": 2 },
  });
  expect((await backfill()).inserted).toBe(0);
  const { entries } = await host.invoke("memory_read", base);
  expect(JSON.stringify(entries)).not.toContain("must not read");
  expect(entries.find((e) => e.kind === "execution.result")).toMatchObject({
    content: "answer",
    metadata: { stderr: "diagnostic", worker: "agy" },
  });
  expect(entries.some((e) => e.title === "worker.progress")).toBe(false);
});

it("keeps the task committed if capture fails", async () => {
  vi.spyOn(host.memoryStore, "appendEntry").mockImplementation(() => {
    throw Error("failure");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { taskId } = await host.createTask({
    ...base,
    workspace,
    goal: "persist",
  });
  expect(host.db.getTask(taskId)?.goal).toBe("persist");
  expect(warn).toHaveBeenCalled();
});

const input = {
  kind: "manual.note",
  title: "TOKEN=hidden",
  content: "hello",
  idempotencyKey: "manual",
} as const;
it("redacts, caps, deduplicates and protects L2 entries with bounded reads", async () => {
  const { entry } = host.memoryStore.appendEntry({
    ...input,
    content: "PASSWORD=hidden " + "a".repeat(70000),
    artifactLocator: "output.txt",
    metadata: { token: "hidden", nested: ["SECRET=hidden"] },
  });
  expect(entry.content.length).toBe(65536);
  expect(entry.metadata).toMatchObject({
    originalChars: 70016,
    artifactLocator: "output.txt",
  });
  expect(JSON.stringify(entry)).not.toContain("hidden");
  expect(host.memoryStore.appendEntry(input)).toEqual({
    entry,
    inserted: false,
  });
  expect(() =>
    host.db.raw.exec("UPDATE memory_entries SET title='changed'"),
  ).toThrow(/immutable/);
  const second = host.memoryStore.appendEntry({
    ...input,
    idempotencyKey: "other",
  }).entry;
  const read = await host.invoke("memory_read", {
    ...base,
    fromSeq: 1,
    maxChars: 256,
  });
  expect(read).toMatchObject({
    truncated: true,
    totalMatched: 2,
    nextFromSeq: second.seq,
  });
  expect(read.entries[0]?.content).toHaveLength(256);
  expect(
    (await host.invoke("memory_read", { ...base, entryIds: [second.entryId] }))
      .entries,
  ).toEqual([second]);
});

it("deduplicates English and CJK hits and escapes LIKE patterns", async () => {
  host.memoryStore.appendEntry({
    ...input,
    workspace,
    content: "English greeting 超级数据库系统 100%",
  });
  for (const [query, matchSource] of [
    ["english", "fts_u61"],
    ["数据库", "fts_tri"],
    ["数据", "like"],
    ["%", "like"],
    ["", "like"],
  ]) {
    const r = await host.invoke("memory_search", { ...base, query, workspace });
    expect(r).toMatchObject({
      totalMatched: 1,
      hits: [{ layer: "l2", matchSource }],
    });
  }
  expect(
    (await host.invoke("memory_search", { ...base, query: "_" })).totalMatched,
  ).toBe(0);
});

const note = {
  ...base,
  scopeType: "global",
  slug: "rule",
  title: "TOKEN=hidden",
  body: "guidance SECRET=hidden",
  category: "rule",
  tags: ["PASSWORD=hidden"],
};
const manualSource = { title: "source", content: "confirmed" };
it("requires provenance, maintains note FTS and versions and validates supersession", async () => {
  const save = (options = {}) =>
    host.invoke("memory_upsert_note", { ...note, ...options });
  for (const p of [
    {},
    { sourceEntryIds: ["missing"] },
    { manualSource, status: "superseded" },
  ])
    await expect(save(p)).rejects.toMatchObject({
      errorCode: "INVALID_PARAMS",
    });
  expect(host.memoryStore.stats().l2Total).toBe(0);
  const first = await save({ manualSource });
  expect(JSON.stringify(first)).not.toContain("hidden");
  const { noteId, sourceEntryIds } = first.note;
  const updated = await save({ sourceEntryIds, body: "revised" });
  expect(updated).toMatchObject({
    created: false,
    note: { version: 2, noteId },
  });
  expect(
    (await host.invoke("memory_search", { ...base, query: "revised" })).hits[0]
      ?.id,
  ).toBe(noteId);
  expect(
    (await host.invoke("memory_search", { ...base, query: "guidance" })).hits,
  ).toEqual([]);
  await expect(
    save({ sourceEntryIds, status: "superseded", supersededBy: noteId }),
  ).rejects.toMatchObject({ errorCode: "INVALID_PARAMS" });
  const other = await save({ slug: "other", sourceEntryIds });
  expect(
    (
      await save({
        sourceEntryIds,
        status: "superseded",
        supersededBy: other.note.noteId,
      })
    ).note.status,
  ).toBe("superseded");
});

it("filters expired profiles and invalidates scoped briefs on changes", async () => {
  const profile = (action: string, options = {}) =>
    host.invoke("memory_profile", { ...base, action, key: "pref", ...options });
  const brief = (options = {}) =>
    host.invoke("memory_get_brief", {
      ...base,
      scopeType: "workspace",
      scopeId: workspace,
      ...options,
    });
  await profile("set", {
    value: "PASSWORD=hidden",
    expiresAt: "2020-01-01T00:00:00Z",
  });
  expect((await profile("list")).profiles).toHaveLength(0);
  expect((await profile("get", { includeExpired: true })).profile?.value).toBe(
    "PASSWORD=[REDACTED]",
  );
  expect((await brief()).profileCount).toBe(0);
  expect((await brief()).cacheHit).toBe(true);
  await profile("set", { value: "compact" });
  expect(await brief()).toMatchObject({ cacheHit: false, profileCount: 1 });
  expect((await brief({ includeGlobalRules: false })).profileCount).toBe(0);
  const { note: n } = await host.invoke("memory_upsert_note", {
    ...note,
    manualSource,
    body: "x".repeat(500),
  });
  const clipped = await brief({ maxChars: 256 });
  expect(clipped.contentMd).toContain("[" + n.noteId + "]");
  expect(clipped.contentMd.length).toBeLessThanOrEqual(256);
  expect(clipped.truncated).toBe(true);
  expect((await profile("delete")).deleted).toBe(true);
  expect((await brief({ maxChars: 256 })).profileCount).toBe(0);
});

it("isolates WAL reads from an uncommitted write", () => {
  const read = () =>
    host.sqlSandbox.query({ sql: "SELECT count(*) n FROM memory_entries" })
      .rows[0]?.n;
  host.db.transaction(() => {
    host.memoryStore.appendEntry(input);
    expect(read()).toBe(0);
  });
  expect(read()).toBe(1);
});

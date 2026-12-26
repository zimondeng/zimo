import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { searchRows } from "../db/search.js";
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
    ["数据库", "fts_u61"],
    ["级数据", "fts_tri"],
    ["数据", "fts_u61"],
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

it("falls back to literal matching when no FTS tables are available", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE memory_entries(seq INTEGER, title TEXT, content TEXT)");
    db.exec("INSERT INTO memory_entries VALUES(1,'登录','失败 10%'),(2,'登录','失败 100')");
    const search = searchRows(db, "memory_entries", "登录 10%");
    expect(search.engine).toBe("like");
    expect(db.prepare(search.sql).all(...search.args)).toEqual([{ rid: 1, priority: 3 }]);
  } finally {
    db.close();
  }
});

it("matches segmented Chinese across gaps and requires every mixed query term", async () => {
  host.memoryStore.appendEntry({ ...input, workspace, content: "SQLite 登录连续失败，配置未更新" });
  for (const query of ["登录失败", "SQLite 配置", "录连"]) {
    const result = await host.invoke("memory_search", { ...base, query, workspace });
    expect(result).toMatchObject({ totalMatched: 1, hits: [{ matchSource: "fts_u61" }] });
  }
  expect((await host.invoke("memory_search", { ...base, query: "SQLite 部署" })).hits).toEqual([]);
  host.db.raw.exec("DELETE FROM memory_entries");
  expect(host.db.raw.prepare("SELECT rowid FROM memory_entries_fts_zh WHERE memory_entries_fts_zh MATCH '登录'").all()).toEqual([]);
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
  const first = await save({ manualSource, body: "guidance 登录连续失败 SECRET=hidden" });
  const findLogin = () => host.invoke("memory_search", { ...base, query: "登录失败", layer: "l1" });
  expect((await findLogin()).hits).toHaveLength(1);
  expect(JSON.stringify(first)).not.toContain("hidden");
  const { noteId, sourceEntryIds } = first.note;
  const updated = await save({ sourceEntryIds, body: "revised" });
  expect((await findLogin()).hits).toEqual([]);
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

it("P1-3: ranks workspace decisions above stale global rules and excludes notes with missing sources", async () => {
  const src = host.memoryStore.appendEntry(input);
  // Global older rule
  await host.invoke("memory_upsert_note", {
    ...base,
    slug: "global-rule",
    scopeType: "global",
    category: "rule",
    title: "Global rule",
    body: "Default legacy convention",
    sourceEntryIds: [src.entry.entryId],
  });
  // Workspace newer decision
  const wsNote = await host.invoke("memory_upsert_note", {
    ...base,
    slug: "ws-decision",
    scopeType: "workspace",
    scopeId: workspace,
    category: "decision",
    title: "Workspace decision",
    body: "Use strict workspace policy",
    sourceEntryIds: [src.entry.entryId],
  });
  // Update workspace decision to bump version to 2
  await host.invoke("memory_upsert_note", {
    ...base,
    slug: "ws-decision",
    scopeType: "workspace",
    scopeId: workspace,
    category: "decision",
    title: "Workspace decision v2",
    body: "Use strict workspace policy v2",
    sourceEntryIds: [src.entry.entryId],
  });
  // Seed a poisoned active note referencing a non-existent entry ID (bypassing RPC guard).
  host.db.raw
    .prepare(
      `INSERT INTO memory_notes (
         note_id, slug, scope_type, scope_id, category, title, body,
         tags_json, source_entry_ids_json, status, version, created_at, updated_at
       ) VALUES (?, ?, 'workspace', ?, 'decision', ?, ?, '[]', ?, 'active', 99, ?, ?)`,
    )
    .run(
      "note_poisoned",
      "poisoned",
      workspace,
      "Poisoned legacy note",
      "Stale high-version poison policy",
      JSON.stringify(["ent_missing_source"]),
      new Date().toISOString(),
      new Date().toISOString(),
    );

  const brief = await host.invoke("memory_get_brief", {
    ...base,
    scopeType: "workspace",
    scopeId: workspace,
    includeGlobalRules: true,
  });
  expect(brief.contentMd).toContain("Workspace decision v2");
  expect(brief.contentMd.indexOf(wsNote.note.noteId)).toBeLessThan(
    brief.contentMd.indexOf("Global rule"),
  );
  expect(brief.contentMd).not.toContain("Poisoned legacy note");

  const activeSearch = await host.invoke("memory_search", {
    ...base,
    query: "policy",
    layer: "l1",
    workspace,
    status: "active",
  });
  expect(activeSearch.hits.some((h) => h.id === "note_poisoned")).toBe(false);
  expect(activeSearch.hits[0]?.id).toBe(wsNote.note.noteId);
});

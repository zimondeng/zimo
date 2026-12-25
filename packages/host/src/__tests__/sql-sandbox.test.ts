import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostDatabase, ReadOnlySqlSandbox } from "../index.js";

let db: HostDatabase;
let sandbox: ReadOnlySqlSandbox;
beforeEach(() => {
  db = new HostDatabase(":memory:");
  sandbox = new ReadOnlySqlSandbox({
    dbPath: db.getDbPath(),
    fallbackReadOnlyDb: db.raw,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

it("accepts literals, CTEs, subqueries, FTS, query plans and four joins", () => {
  const sql =
    "WITH one AS (SELECT ? AS x), two AS (SELECT x FROM one) SELECT x, 'it''s ; DROP' AS s FROM (SELECT * FROM two); -- ok";
  expect(sandbox.query({ sql, params: [42] }).rows).toEqual([
    { x: 42, s: "it's ; DROP" },
  ]);
  for (const sql of [
    'SELECT * FROM [runs] a JOIN tasks b JOIN sessions c JOIN `events` d JOIN "artifacts" e',
    "EXPLAIN QUERY PLAN SELECT * FROM runs",
    "SELECT rowid FROM memory_entries_fts_u61 WHERE memory_entries_fts_u61 MATCH 'hello'",
  ])
    expect(sandbox.query({ sql }).columns.length).toBeGreaterThan(0);
});

it("rejects writes, bypasses and unsafe functions", () => {
  for (const sql of [
    "INSERT INTO tasks VALUES (1)",
    "UPDATE tasks SET goal='a'",
    "DELETE FROM runs",
    "DROP TABLE tasks",
    "ALTER TABLE tasks",
    "CREATE TABLE t(x)",
    "ATTACH 'a' AS b",
    "PRAGMA journal_mode",
    "VACUUM",
    "BEGIN",
    "EXPLAIN SELECT 1",
    "WITH RECURSIVE r AS (SELECT 1) SELECT * FROM r",
    "WITH a AS (SELECT 1) DELETE FROM tasks",
    "SELECT 1; SELECT 2",
    "SELECT 1; /* ok */ DELETE FROM tasks",
    "SELECT 1 /*",
    "SELECT 'bad",
    "SELECT * FROM [runs",
    "SELECT * FROM sqlite_master",
    "SELECT * FROM sqlite_schema",
    "SELECT * FROM main.tasks",
    "SELECT * FROM temp.tasks",
    "SELECT * FROM tasks, [sqlite_temp_master]",
    'SELECT * FROM (SELECT * FROM "sqlite_schema")',
    "SELECT * FROM memory_entries_fts_tri_data",
    "SELECT * FROM (sqlite_master)",
    "SELECT * FROM tasks CROSS /*x*/ JOIN events",
    "SELECT * FROM runs a JOIN runs b JOIN runs c JOIN runs d JOIN runs e JOIN runs f",
    "SELECT zeroblob(1)",
    'SELECT "randomblob" /*x*/ (1)',
    "SELECT load_extension('x')",
    "SELECT fts3_tokenizer('x')",
    "SELECT edit('x')",
  ])
    expect(() => sandbox.query({ sql }), sql).toThrowError(
      expect.objectContaining({ errorCode: "INVALID_PARAMS" }),
    );
  for (const params of [[Infinity], Array(33).fill(1)])
    expect(() => sandbox.query({ sql: "SELECT ?", params })).toThrow();
});

it("bounds rows, serialized bytes and cells, redacts and converts SQLite values", () => {
  const sql = "SELECT 1 n UNION ALL SELECT 2";
  expect(sandbox.query({ sql, maxRows: 1 })).toMatchObject({
    rowCount: 1,
    truncated: true,
    truncationReason: "max_rows",
  });
  expect(sandbox.query({ sql, maxOutputBytes: 10 })).toMatchObject({
    rowCount: 1,
    truncationReason: "max_bytes",
  });
  const result = sandbox.query({
    sql: "SELECT ? AS text, 9223372036854775807 big, x'00ff' data, 'TOKEN=hidden' secret",
    params: ["x".repeat(5000)],
  });
  expect(result.rows).toEqual([
    {
      text: "x".repeat(4096),
      big: "9223372036854775807",
      data: "[binary 2 bytes]",
      secret: "TOKEN=[REDACTED]",
    },
  ]);
  vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(101);
  expect(() => sandbox.query({ sql, timeoutMs: 100 })).toThrowError(
    expect.objectContaining({ errorCode: "EXECUTION_TIMEOUT" }),
  );
});

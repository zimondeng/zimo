import { DatabaseSync } from "node:sqlite";
import {
  MemoryQuerySqlParamsSchema,
  ZimoRpcError,
  SCHEMA_VERSION,
  type MemoryQuerySqlResult,
  type RpcParamsByMethod,
} from "@zimo/protocol";
import { redactString } from "../control/trace-writer.js";

export const ALLOWED_MEMORY_SQL_TABLES = [
  "runs",
  "tasks",
  "sessions",
  "artifacts",
  "approvals",
  "executions",
  "events",
  "memory_entries",
  "memory_entries_fts_u61",
  "memory_entries_fts_tri",
  "memory_notes",
  "memory_notes_fts_u61",
  "memory_notes_fts_tri",
  "memory_profiles",
  "memory_brief_cache",
] as const;
const allowed = new Set<string>(ALLOWED_MEMORY_SQL_TABLES);
const denied = new Set(
  "insert update delete replace drop alter create attach detach pragma vacuum reindex begin commit rollback savepoint release analyze trigger recursive load_extension".split(
    " ",
  ),
);
const functions = new Set([
  "load_extension",
  "fts3_tokenizer",
  "edit",
  "randomblob",
  "zeroblob",
]);
const clauses = new Set([
  "where",
  "group",
  "order",
  "limit",
  "having",
  "union",
  "except",
  "intersect",
  "window",
]);

function invalid(message: string): never {
  throw new ZimoRpcError("INVALID_PARAMS", message);
}

function validate(sql: string) {
  if (sql.includes("\0")) invalid("NUL in SQL");
  const tokens: { value: string; keyword: string; pos: number }[] = [];
  for (let i = 0; i < sql.length; ) {
    const pos = i;
    const ch = sql[i++]!;
    if (/[ \t\n\r\f]/.test(ch)) continue;
    if (sql.startsWith("--", pos)) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith("/*", pos)) {
      const end = sql.indexOf("*/", i + 1);
      if (end < 0) invalid("Unclosed comment");
      i = end + 2;
      continue;
    }
    if (["'", '"', "`", "["].includes(ch)) {
      const end = ch === "[" ? "]" : ch;
      let value = "";
      for (;;) {
        if (i >= sql.length) invalid("Unclosed quote");
        const c = sql[i++]!;
        if (c === end) {
          if (ch === "[" || sql[i] !== end) break;
          i++;
        }
        value += c;
      }
      tokens.push({ value: value.toLowerCase(), keyword: "", pos });
    } else {
      if (/[a-zA-Z_0-9$\u0080-\uffff]/.test(ch))
        while (i < sql.length && /[a-zA-Z_0-9$\u0080-\uffff]/.test(sql[i]!))
          i++;
      const value = sql.slice(pos, i).toLowerCase();
      tokens.push({ value, keyword: value, pos });
    }
  }
  if (tokens.at(-1)?.keyword === ";") sql = sql.slice(0, tokens.pop()!.pos);
  const word = (i: number) => tokens[i]?.keyword;
  const explain =
    word(0) === "explain" && word(1) === "query" && word(2) === "plan";
  const start = explain ? 3 : 0;
  if (!["select", "with"].includes(word(start) ?? ""))
    invalid("Expected SELECT or WITH");
  const ctes = new Set<string>();
  if (word(start) === "with") {
    let i = start + 1;
    do {
      const name = tokens[i++]?.value;
      if (!name || word(i++) !== "as" || word(i++) !== "(")
        invalid("Invalid CTE");
      ctes.add(name);
      let depth = 1;
      while (depth && i < tokens.length) {
        if (word(i) === "(") depth++;
        if (word(i) === ")") depth--;
        i++;
      }
    } while (word(i++) === ",");
  }
  let joins = 0;
  const inFrom = [false];
  for (const [i, t] of tokens.entries()) {
    const k = t.keyword;
    if (
      k === ";" ||
      denied.has(k) ||
      (functions.has(t.value) && word(i + 1) === "(")
    )
      invalid("Forbidden SQL token");
    if (k === "(") inFrom.push(false);
    if (k === ")") inFrom.pop();
    if (inFrom.length === 0) invalid("Unbalanced SQL");
    if (clauses.has(k)) inFrom[inFrom.length - 1] = false;
    const comma = k === "," && inFrom.at(-1);
    if (k !== "from" && k !== "join" && !comma) continue;
    inFrom[inFrom.length - 1] = true;
    if (k !== "from" && (++joins > 4 || word(i - 1) === "cross"))
      invalid("Join limit or CROSS JOIN");
    if (word(i + 1) === "(") {
      if (!["select", "with"].includes(word(i + 2) ?? ""))
        invalid("Expected subquery");
      continue;
    }
    const table = tokens[i + 1]?.value;
    if (
      !table ||
      table.startsWith("sqlite_") ||
      word(i + 2) === "." ||
      (!allowed.has(table) && !ctes.has(table))
    )
      invalid("Table not allowed");
  }
  if (inFrom.length !== 1) invalid("Unbalanced SQL");
  return { sql, explain };
}

type Query = Omit<RpcParamsByMethod["memory_query_sql"], "schemaVersion"> & {
  schemaVersion?: 1;
  maxOutputBytes?: number;
};

export class ReadOnlySqlSandbox {
  constructor(
    private readonly options: {
      dbPath: string;
      fallbackReadOnlyDb?: DatabaseSync;
      maxOutputBytes?: number;
    },
  ) {}

  query(input: Query): MemoryQuerySqlResult {
    const start = Date.now();
    const parsed = MemoryQuerySqlParamsSchema.safeParse({
      schemaVersion: SCHEMA_VERSION,
      ...input,
    });
    if (!parsed.success) invalid("Invalid SQL parameters");
    const { maxRows, timeoutMs, params } = parsed.data;
    const bytes = input.maxOutputBytes ?? this.options.maxOutputBytes ?? 65536;
    if (!Number.isSafeInteger(bytes) || bytes < 1)
      invalid("Invalid output size");
    const maxBytes = Math.min(bytes, 262144);
    const { sql, explain } = validate(parsed.data.sql);
    const checkTime = () => {
      if (Date.now() - start >= timeoutMs)
        throw new ZimoRpcError("EXECUTION_TIMEOUT", "SQL query timed out");
    };
    const memory = this.options.dbPath === ":memory:";
    const db = memory
      ? this.options.fallbackReadOnlyDb
      : new DatabaseSync(this.options.dbPath, { readOnly: true });
    if (!db)
      throw new ZimoRpcError("INTERNAL_ERROR", "Missing in-memory database");
    try {
      if (!memory)
        db.exec(
          "PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;",
        );
      const stmt = db.prepare(
        explain
          ? sql
          : `SELECT * FROM (\n${sql}\n) AS _zimo_q LIMIT ${maxRows + 1}`,
      );
      stmt.setReadBigInts(true);
      const columns = stmt.columns().map((c) => c.name);
      const rows: MemoryQuerySqlResult["rows"] = [];
      let truncationReason: MemoryQuerySqlResult["truncationReason"] = null;
      let size = 2;
      for (const row of stmt.iterate(...params)) {
        checkTime();
        if (rows.length === maxRows) {
          truncationReason = "max_rows";
          break;
        }
        const clean = Object.fromEntries(
          Object.entries(row).map(([k, v]) => {
            if (typeof v === "string")
              return [k, redactString(v).slice(0, 4096)];
            if (typeof v === "bigint")
              return [
                k,
                Number.isSafeInteger(Number(v)) ? Number(v) : String(v),
              ];
            if (v instanceof Uint8Array)
              return [k, `[binary ${v.length} bytes]`];
            return [k, v];
          }),
        );
        size +=
          Buffer.byteLength(JSON.stringify(clean)) + (rows.length ? 1 : 0);
        if (size > maxBytes) {
          truncationReason = "max_bytes";
          break;
        }
        rows.push(clean);
      }
      checkTime();
      return {
        columns,
        rows,
        rowCount: rows.length,
        truncated: !!truncationReason,
        truncationReason,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      if (err instanceof ZimoRpcError) throw err;
      checkTime();
      return invalid(
        redactString(err instanceof Error ? err.message : "SQL query failed"),
      );
    } finally {
      if (!memory) db.close();
    }
  }
}

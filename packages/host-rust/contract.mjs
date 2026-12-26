import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { CLI_ONLY_RPC_METHODS, RPC_METHOD_SCHEMAS, RPC_ERROR_NUMERIC_CODES, SCHEMA_VERSION, ZimoConfigSchema } from "../protocol/dist/index.js";
import { initializeHostSchema, HOST_SQLITE_PRAGMAS } from "../host/dist/db/schema.js";
import { ALLOWED_MEMORY_SQL_TABLES } from "../host/dist/memory/sql-sandbox.js";
import { createMockWorkerAdapters } from "../host/dist/adapters/mock-adapter.js";

const out = process.argv[2];
const { z } = createRequire(new URL("../protocol/package.json", import.meta.url))("zod");
const params = Object.fromEntries(Object.entries(RPC_METHOD_SCHEMAS).map(([method, rule]) =>
  [method, z.toJSONSchema(rule.params, { io: "input" })]));
writeFileSync(join(out, "contract.json"), JSON.stringify({
  version: SCHEMA_VERSION, privileged: CLI_ONLY_RPC_METHODS, errors: RPC_ERROR_NUMERIC_CODES,
  tables: ALLOWED_MEMORY_SQL_TABLES, params,
  config: z.toJSONSchema(ZimoConfigSchema, { io: "input" }),
  mocks: await Promise.all(createMockWorkerAdapters().map(adapter => adapter.probe())),
}));

// Capture the final DDL including migrations and FTS triggers. SQLite itself
// creates the shadow tables and implicit indices when replaying this schema.
const db = new DatabaseSync(":memory:");
initializeHostSchema(db);
const ddl = db.prepare(`SELECT sql FROM sqlite_schema
  WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  AND name NOT IN (SELECT name FROM pragma_table_list WHERE type='shadow')
  ORDER BY rowid`).all().map(row => row.sql + ";").join("\n");
writeFileSync(join(out, "schema.sql"), ddl);
writeFileSync(join(out, "pragmas.sql"), HOST_SQLITE_PRAGMAS);
db.close();

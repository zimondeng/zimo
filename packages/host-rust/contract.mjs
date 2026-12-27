import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { CLI_ONLY_RPC_METHODS, RPC_METHOD_SCHEMAS, RPC_ERROR_NUMERIC_CODES, SCHEMA_VERSION, ZimoConfigSchema } from "../protocol/dist/index.js";
import { initializeHostSchema, HOST_SQLITE_PRAGMAS, HOST_COLUMN_ADDITIONS } from "../host/dist/db/schema.js";
import { ALLOWED_MEMORY_SQL_TABLES } from "../host/dist/memory/sql-sandbox.js";
import { createMockWorkerAdapters } from "../host/dist/adapters/mock-adapter.js";
import { createDefaultWorkerAdapterList } from "../host/dist/adapters/registry.js";
import { WORKER_TOKEN_OPTIMIZER_META } from "../host/dist/telemetry/token-optimizer.js";
import { buildCodexNativeExecArgs } from "../host/dist/adapters/codex-adapter.js";
import { buildClaudeNativeArgs } from "../host/dist/adapters/claude-adapter.js";
import { buildAgyAcpArgs, buildAgyNativeArgs } from "../host/dist/adapters/agy-adapter.js";
import { buildGrokAcpArgs, buildGrokNativeArgs } from "../host/dist/adapters/grok-adapter.js";
import {
  FORBIDDEN_COMMAND_PATTERNS,
  MUTATING_TOOL_NAME_DENY,
  READ_ONLY_DENYLIST_PATTERNS,
  READ_ONLY_FORBIDDEN_VERBS,
  READ_ONLY_TOOL_NAME_ALLOW,
  SAFE_GIT_SUBCOMMANDS,
  SAFE_READ_ONLY_VERBS,
} from "../host/dist/adapters/acp-client.js";

const out = process.argv[2];
const { z } = createRequire(new URL("../protocol/package.json", import.meta.url))("zod");
// Keep CLI flags and permission modes identical to the adapter definitions.
const builders = { codex: req => buildCodexNativeExecArgs(req, "$last"), claude: buildClaudeNativeArgs,
  agy: buildAgyNativeArgs, grok: buildGrokNativeArgs };
const native = {};
for (const { name, defaultRoles } of createDefaultWorkerAdapterList()) {
  const args = {};
  for (const mode of ["read-only", "workspace-write"]) {
    args[mode] = Array.from({ length: 8 }, (_, mask) => builders[name]({
      mode, workspace: "$workspace", prompt: "$prompt",
      target: { model: mask & 1 ? "$model" : undefined, effort: mask & 2 ? "$effort" : undefined },
      nativeSessionId: mask & 4 ? "$session" : undefined,
    }));
  }
  native[name] = { args, roles: defaultRoles };
}
const params = Object.fromEntries(Object.entries(RPC_METHOD_SCHEMAS).map(([method, rule]) =>
  [method, z.toJSONSchema(rule.params, { io: "input" })]));
writeFileSync(join(out, "contract.json"), JSON.stringify({
  version: SCHEMA_VERSION, privileged: CLI_ONLY_RPC_METHODS, errors: RPC_ERROR_NUMERIC_CODES,
  tables: ALLOWED_MEMORY_SQL_TABLES, params, native, telemetry: WORKER_TOKEN_OPTIMIZER_META,
  acp: {
    node: [], agy: buildAgyAcpArgs("$workspace"), grok: [buildGrokAcpArgs(), buildGrokAcpArgs("$model")],
    forbidden: FORBIDDEN_COMMAND_PATTERNS.map(({ pattern, reason }) => [pattern.source, reason]),
    readOnlyDenylist: READ_ONLY_DENYLIST_PATTERNS.map((pattern) => pattern.source),
    readOnlyForbiddenVerbs: [...READ_ONLY_FORBIDDEN_VERBS],
    safeReadOnlyVerbs: [...SAFE_READ_ONLY_VERBS],
    safeGitSubcommands: [...SAFE_GIT_SUBCOMMANDS],
    readOnlyToolAllow: READ_ONLY_TOOL_NAME_ALLOW.source,
    mutatingToolDeny: MUTATING_TOOL_NAME_DENY.source,
  },
  config: z.toJSONSchema(ZimoConfigSchema, { io: "input" }),
  mocks: await Promise.all(createMockWorkerAdapters().map(adapter => adapter.probe())),
}));

// Capture the final DDL including migrations and FTS triggers. SQLite itself
// creates the shadow tables and implicit indices when replaying this schema.
const db = new DatabaseSync(":memory:");
initializeHostSchema(db);
const ddl = db.prepare(`SELECT name, type, sql FROM sqlite_schema
  WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  AND name NOT IN (SELECT name FROM pragma_table_list WHERE type='shadow')
  ORDER BY type != 'table', rowid`).all();
writeFileSync(join(out, "schema.json"), JSON.stringify({ objects: ddl, additions: HOST_COLUMN_ADDITIONS }));
writeFileSync(join(out, "pragmas.sql"), HOST_SQLITE_PRAGMAS);
db.close();

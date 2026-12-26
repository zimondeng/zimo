import type { DatabaseSync } from "node:sqlite";

export const HOST_SQLITE_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 15000;
PRAGMA foreign_keys = ON;
`.trim();

/**
 * Language-neutral 7-table SQLite DDL aligned with docs/p0-spec.md §4.1,
 * plus the `transport` and `host_pid` columns on `executions` for ACP tracking
 * and multi-process startup reconciliation safety.
 */
export const HOST_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id      TEXT PRIMARY KEY,
  goal        TEXT NOT NULL,
  workspace   TEXT NOT NULL,
  status      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id           TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL REFERENCES runs(run_id),
  parent_task_id    TEXT REFERENCES tasks(task_id),
  goal              TEXT NOT NULL,
  original_prompt   TEXT,
  constraints_json  TEXT NOT NULL DEFAULT '[]',
  acceptance_json   TEXT NOT NULL DEFAULT '[]',
  workspace         TEXT NOT NULL,
  plan_version      INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  budget_json       TEXT,
  stop_reason       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id         TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks(task_id),
  worker             TEXT NOT NULL,
  native_session_id  TEXT,
  status             TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id  TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(run_id),
  task_id      TEXT NOT NULL REFERENCES tasks(task_id),
  kind         TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  locator      TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  producer     TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id  TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES tasks(task_id),
  plan_version INTEGER NOT NULL,
  artifact_id  TEXT NOT NULL REFERENCES artifacts(artifact_id),
  action       TEXT NOT NULL,
  status       TEXT NOT NULL,
  decided_by   TEXT,
  comment      TEXT,
  expires_at   TEXT,
  created_at   TEXT NOT NULL,
  decided_at   TEXT
);

CREATE TABLE IF NOT EXISTS executions (
  dispatch_id         TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(task_id),
  session_id          TEXT REFERENCES sessions(session_id),
  attempt             INTEGER NOT NULL,
  worker              TEXT NOT NULL,
  transport           TEXT NOT NULL DEFAULT 'native-cli',
  role                TEXT NOT NULL,
  mode                TEXT NOT NULL,
  plan_version        INTEGER,
  approval_id         TEXT REFERENCES approvals(approval_id),
  idempotency_key     TEXT NOT NULL UNIQUE,
  pid                 INTEGER,
  host_pid            INTEGER,
  workspace           TEXT,
  status              TEXT NOT NULL,
  exit_code           INTEGER,
  outcome             TEXT,
  output_artifact_id  TEXT REFERENCES artifacts(artifact_id),
  usage_json          TEXT,
  error_message       TEXT,
  started_at          TEXT NOT NULL,
  ended_at            TEXT
);

CREATE TABLE IF NOT EXISTS events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      TEXT NOT NULL UNIQUE,
  run_id        TEXT,
  task_id       TEXT,
  dispatch_id   TEXT,
  session_id    TEXT,
  event_type    TEXT NOT NULL,
  source        TEXT NOT NULL,
  status        TEXT,
  duration_ms   INTEGER,
  payload_json  TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_acceptance (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id               TEXT NOT NULL REFERENCES tasks(task_id),
  criterion             TEXT NOT NULL,
  passed                INTEGER NOT NULL,
  evidence_artifact_id  TEXT REFERENCES artifacts(artifact_id),
  evidence_summary      TEXT,
  verified_by           TEXT NOT NULL DEFAULT 'host',
  dispatch_id           TEXT REFERENCES executions(dispatch_id),
  plan_version          INTEGER NOT NULL DEFAULT 0,
  write_dispatch_id     TEXT,
  recorded_at           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_run_id ON tasks(run_id);
CREATE INDEX IF NOT EXISTS idx_task_acceptance_task_id ON task_acceptance(task_id, id);
CREATE INDEX IF NOT EXISTS idx_executions_task_id ON executions(task_id);
CREATE INDEX IF NOT EXISTS idx_executions_status ON executions(status);
CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id);
CREATE INDEX IF NOT EXISTS idx_events_task_id ON events(task_id);
CREATE INDEX IF NOT EXISTS idx_events_finished ON events(dispatch_id)
  WHERE event_type = 'worker.finished';
`;

export const HOST_MEMORY_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS memory_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  source_ref TEXT, run_id TEXT, task_id TEXT, dispatch_id TEXT, session_id TEXT,
  worker TEXT, role TEXT, kind TEXT NOT NULL, workspace TEXT,
  title TEXT NOT NULL, content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_memory_entries_bu_immutable
BEFORE UPDATE ON memory_entries BEGIN
  SELECT RAISE(ABORT, 'memory_entries is append-only and immutable');
END;

CREATE TABLE IF NOT EXISTS memory_notes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]', source_entry_ids_json TEXT NOT NULL,
  run_id TEXT, task_id TEXT, status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT, confidence REAL, created_by TEXT NOT NULL DEFAULT 'cli-user',
  version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, slug)
);

CREATE TABLE IF NOT EXISTS memory_profiles (
  scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  source_entry_ids_json TEXT NOT NULL DEFAULT '[]', expires_at TEXT,
  updated_by TEXT NOT NULL DEFAULT 'cli-user',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(scope, key)
);

CREATE TABLE IF NOT EXISTS memory_brief_cache (
  scope_key TEXT PRIMARY KEY, content_md TEXT NOT NULL, stats_json TEXT NOT NULL,
  source_watermark TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_run_id ON memory_entries(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_memory_entries_task_id ON memory_entries(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_memory_entries_session_id ON memory_entries(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_memory_entries_dispatch_id ON memory_entries(dispatch_id);
CREATE INDEX IF NOT EXISTS idx_memory_entries_kind ON memory_entries(kind, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_entries_workspace ON memory_entries(workspace, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_entries_worker ON memory_entries(worker, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_entries_source_ref ON memory_entries(source_ref);
CREATE INDEX IF NOT EXISTS idx_memory_notes_scope_type ON memory_notes(scope_type, scope_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_memory_notes_run_id ON memory_notes(run_id);
CREATE INDEX IF NOT EXISTS idx_memory_notes_task_id ON memory_notes(task_id);
CREATE INDEX IF NOT EXISTS idx_memory_notes_status ON memory_notes(status, category);
CREATE INDEX IF NOT EXISTS idx_memory_profiles_expires_at ON memory_profiles(expires_at);
`;

function initializeFts(
  db: DatabaseSync,
  suffix: "u61" | "tri",
  tokenizer: string,
) {
  db.exec("SAVEPOINT memory_fts");
  try {
    for (const table of ["memory_entries", "memory_notes"]) {
      const name = `${table}_fts_${suffix}`;
      const columns =
        table === "memory_notes"
          ? ["title", "body", "tags_json"]
          : suffix === "u61"
            ? ["title", "content", "kind", "workspace"]
            : ["title", "content"];
      const fields = columns.map((c, i) =>
        table === "memory_entries" && i >= 2 ? c + " UNINDEXED" : c,
      );
      const exists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name=?")
        .get(name);
      const insert = `INSERT INTO ${name}(rowid,${columns})
        VALUES(new.seq,${columns.map((c) => "new." + c)});`;
      const remove = `INSERT INTO ${name}(${name},rowid,${columns})
        VALUES('delete',old.seq,${columns.map((c) => "old." + c)});`;
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(
          ${fields}, content='${table}', content_rowid='seq', tokenize='${tokenizer}');
        CREATE TRIGGER IF NOT EXISTS trg_${name}_ai AFTER INSERT ON ${table} BEGIN ${insert} END;
        CREATE TRIGGER IF NOT EXISTS trg_${name}_ad AFTER DELETE ON ${table} BEGIN ${remove} END;
      `);
      if (table === "memory_notes") {
        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_${name}_au AFTER UPDATE ON ${table}
          BEGIN ${remove} ${insert} END;`);
      }
      if (!exists) db.exec(`INSERT INTO ${name}(${name}) VALUES('rebuild')`);
    }
  } catch {
    // Each tokenizer is optional. Never leave a partially installed trigger set.
    db.exec("ROLLBACK TO memory_fts");
  } finally {
    db.exec("RELEASE memory_fts");
  }
}

export function initializeHostSchema(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 15000;");
  db.exec("PRAGMA foreign_keys = ON;");

  const modeRow = db.prepare("PRAGMA journal_mode;").get() as
    | { journal_mode?: unknown }
    | undefined;
  if (String(modeRow?.journal_mode ?? "").toLowerCase() !== "wal") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA synchronous = NORMAL;");

  db.exec(HOST_SQLITE_DDL);
  db.exec(HOST_MEMORY_SQLITE_DDL);
  initializeFts(db, "u61", "unicode61 remove_diacritics 2");
  initializeFts(db, "tri", "trigram case_sensitive 0");

  // Forward-compatible migrations for existing state.sqlite files.
  const columns = db.prepare("PRAGMA table_info(executions)").all() as Array<{
    name?: unknown;
  }>;
  for (const [table, additions] of Object.entries({
    sessions: ["workspace TEXT", "role TEXT", "mode TEXT", "model TEXT", "transport TEXT",
      "memory_watermark TEXT", "last_used_at TEXT", "reuse_count INTEGER NOT NULL DEFAULT 0",
      "last_usage_snapshot_json TEXT"],
    executions: ["session_reused INTEGER", "session_reuse_reason TEXT"],
  })) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all();
    for (const column of additions) {
      if (!existing.some(row => row.name === column.split(" ")[0]))
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    }
  }
  const hasTransport = columns.some((col) => col.name === "transport");
  if (!hasTransport) {
    db.exec(
      "ALTER TABLE executions ADD COLUMN transport TEXT NOT NULL DEFAULT 'native-cli'",
    );
  }
  const hasHostPid = columns.some((col) => col.name === "host_pid");
  if (!hasHostPid) {
    db.exec("ALTER TABLE executions ADD COLUMN host_pid INTEGER");
  }
  if (!columns.some((col) => col.name === "workspace")) {
    db.exec("ALTER TABLE executions ADD COLUMN workspace TEXT");
  }
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as Array<{
    name?: unknown;
  }>;
  const hasOriginalPrompt = taskColumns.some((col) => col.name === "original_prompt");
  if (!hasOriginalPrompt) {
    db.exec("ALTER TABLE tasks ADD COLUMN original_prompt TEXT");
  }
  if (!taskColumns.some((col) => col.name === "budget_json")) {
    db.exec("ALTER TABLE tasks ADD COLUMN budget_json TEXT");
  }
  if (!taskColumns.some((col) => col.name === "stop_reason")) {
    db.exec("ALTER TABLE tasks ADD COLUMN stop_reason TEXT");
  }
}

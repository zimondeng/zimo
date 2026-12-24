import type { DatabaseSync } from "node:sqlite";

export const HOST_SQLITE_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
`.trim();

/**
 * Language-neutral 7-table SQLite DDL aligned with docs/p0-spec.md §4.1,
 * plus the `transport` column on `executions` for ACP vs native-cli vs mock tracking.
 */
export const HOST_SQLITE_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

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
  constraints_json  TEXT NOT NULL DEFAULT '[]',
  acceptance_json   TEXT NOT NULL DEFAULT '[]',
  workspace         TEXT NOT NULL,
  plan_version      INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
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

CREATE INDEX IF NOT EXISTS idx_tasks_run_id ON tasks(run_id);
CREATE INDEX IF NOT EXISTS idx_executions_task_id ON executions(task_id);
CREATE INDEX IF NOT EXISTS idx_executions_status ON executions(status);
CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id);
CREATE INDEX IF NOT EXISTS idx_events_task_id ON events(task_id);
`;

export function initializeHostSchema(db: DatabaseSync): void {
  db.exec(HOST_SQLITE_DDL);

  // Forward-compatible migration if an existing state.sqlite predates the transport column.
  const columns = db
    .prepare("PRAGMA table_info(executions)")
    .all() as Array<{ name?: unknown }>;
  const hasTransport = columns.some((col) => col.name === "transport");
  if (!hasTransport) {
    db.exec(
      "ALTER TABLE executions ADD COLUMN transport TEXT NOT NULL DEFAULT 'native-cli'",
    );
  }
}

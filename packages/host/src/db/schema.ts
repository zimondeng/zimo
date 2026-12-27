import { initializeSearch } from "./search.js";
import type { DatabaseSync } from "node:sqlite";

export const HOST_SQLITE_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 15000;
PRAGMA foreign_keys = ON;
`.trim();

/**
 * Language-neutral SQLite DDL aligned with docs/p0-spec.md §4.1 and
 * docs/worktree-auto-merge-spec.md (11 core tables including task_worktrees,
 * merge_authorizations, task_deliveries, and merge_queue), plus `transport`
 * and `host_pid` columns on `executions`.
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
  target_branch     TEXT,
  integration_checks_json TEXT,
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
  head_commit           TEXT,
  recorded_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_worktrees (
  task_id               TEXT PRIMARY KEY REFERENCES tasks(task_id),
  repo_root             TEXT NOT NULL,
  repo_common_dir       TEXT NOT NULL,
  relative_subdir       TEXT NOT NULL DEFAULT '',
  target_branch         TEXT NOT NULL,
  worktree_path         TEXT NOT NULL,
  effective_workspace   TEXT NOT NULL,
  branch                TEXT NOT NULL,
  base_commit           TEXT NOT NULL,
  baseline_json         TEXT,
  baseline_snapshot_id  TEXT,
  cleanup_status        TEXT NOT NULL DEFAULT 'PENDING',
  cleanup_error         TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_authorizations (
  authorization_id      TEXT PRIMARY KEY,
  repo_common_dir       TEXT NOT NULL,
  target_branch         TEXT NOT NULL,
  scope                 TEXT NOT NULL,
  run_id                TEXT,
  allowed_task_ids_json TEXT NOT NULL DEFAULT '[]',
  strategy              TEXT NOT NULL DEFAULT 'squash',
  integration_checks_json TEXT NOT NULL DEFAULT '[]',
  approval_id           TEXT REFERENCES approvals(approval_id),
  authorized_by         TEXT NOT NULL,
  active                INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT NOT NULL,
  revoked_at            TEXT,
  revoked_by            TEXT,
  revoke_reason         TEXT
);

CREATE TABLE IF NOT EXISTS task_deliveries (
  delivery_id           TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL REFERENCES tasks(task_id),
  run_id                TEXT NOT NULL REFERENCES runs(run_id),
  dispatch_id           TEXT,
  plan_version          INTEGER NOT NULL DEFAULT 0,
  repo_common_dir       TEXT NOT NULL,
  repo_root             TEXT NOT NULL,
  relative_subdir       TEXT NOT NULL DEFAULT '',
  target_branch         TEXT NOT NULL,
  worktree_branch       TEXT NOT NULL,
  worktree_path         TEXT NOT NULL,
  base_commit           TEXT NOT NULL,
  head_commit           TEXT NOT NULL,
  changed_files_json    TEXT NOT NULL DEFAULT '[]',
  no_changes            INTEGER NOT NULL DEFAULT 0,
  no_changes_reason     TEXT,
  diff_artifact_id      TEXT REFERENCES artifacts(artifact_id),
  evidence_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_queue (
  queue_id              TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL REFERENCES tasks(task_id),
  run_id                TEXT NOT NULL REFERENCES runs(run_id),
  delivery_id           TEXT NOT NULL REFERENCES task_deliveries(delivery_id),
  plan_version          INTEGER NOT NULL DEFAULT 0,
  repo_common_dir       TEXT NOT NULL,
  target_branch         TEXT NOT NULL,
  worktree_branch       TEXT NOT NULL,
  head_commit           TEXT NOT NULL,
  strategy              TEXT NOT NULL DEFAULT 'squash',
  stage                 TEXT NOT NULL,
  authorization_id      TEXT REFERENCES merge_authorizations(authorization_id),
  expected_target_commit TEXT,
  candidate_commit      TEXT,
  merged_commit         TEXT,
  merge_intent_phase    TEXT NOT NULL DEFAULT 'NONE',
  attempt               INTEGER NOT NULL DEFAULT 0,
  max_attempts          INTEGER NOT NULL DEFAULT 3,
  conflict_files_json   TEXT NOT NULL DEFAULT '[]',
  failed_checks_json    TEXT NOT NULL DEFAULT '[]',
  check_results_json    TEXT NOT NULL DEFAULT '[]',
  failure_reason        TEXT,
  next_action           TEXT,
  cleanup_status        TEXT NOT NULL DEFAULT 'PENDING',
  cleanup_error         TEXT,
  enqueued_at           TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE(task_id, plan_version, head_commit, target_branch)
);

CREATE INDEX IF NOT EXISTS idx_merge_queue_repo_branch ON merge_queue(repo_common_dir, target_branch, stage, enqueued_at);
CREATE INDEX IF NOT EXISTS idx_merge_queue_task_id ON merge_queue(task_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_task_deliveries_task_id ON task_deliveries(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_merge_auth_repo_branch ON merge_authorizations(repo_common_dir, target_branch, active);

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

export const HOST_COLUMN_ADDITIONS = {
  sessions: ["target_json TEXT", "workspace TEXT", "role TEXT", "mode TEXT", "model TEXT", "transport TEXT",
    "memory_watermark TEXT", "last_used_at TEXT", "reuse_count INTEGER NOT NULL DEFAULT 0",
    "last_usage_snapshot_json TEXT"],
  executions: ["session_reused INTEGER", "session_reuse_reason TEXT",
    "transport TEXT NOT NULL DEFAULT 'native-cli'", "host_pid INTEGER", "workspace TEXT"],
  tasks: ["original_prompt TEXT", "budget_json TEXT", "stop_reason TEXT", "target_branch TEXT", "integration_checks_json TEXT"],
  task_acceptance: ["head_commit TEXT"],
};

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

  // Hold the writer lock from schema inspection through ALTER TABLE.
  db.exec("BEGIN IMMEDIATE");
  try {
    migrateHostSchema(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateHostSchema(db: DatabaseSync): void {
  db.exec(HOST_SQLITE_DDL);
  db.exec(HOST_MEMORY_SQLITE_DDL);
  initializeSearch(db, "memory_entries");
  initializeSearch(db, "memory_notes");

  // Forward-compatible migrations for existing state.sqlite files.
  for (const [table, additions] of Object.entries(HOST_COLUMN_ADDITIONS)) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all();
    for (const column of additions) {
      if (!existing.some(row => row.name === column.split(" ")[0]))
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_task_used ON sessions(task_id, last_used_at)");
}

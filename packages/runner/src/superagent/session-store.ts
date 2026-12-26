import { initializeSearch, literalPattern, searchRows } from "@zimo/host/search";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface StoredConversation {
  conversationId: string;
  workspace: string;
  title: string | null;
  parentConversationId: string | null;
  forkedFromTurnId: number | null;
  modelProvider: string | null;
  modelId: string | null;
  externalSource: string | null;
  externalSessionId: string | null;
  summaryCheckpoint: string | null;
  checkpointBeforeTurnId: number;
  checkpointLastTurnId: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredTurn {
  id: number;
  conversationId: string;
  role: string;
  origin: string;
  content: string;
  messageJson: string;
  estTokens: number;
  createdAt: string;
}

export interface StoredOutboxEvent {
  id: number;
  conversationId: string;
  level: "L0" | "L1" | "L2";
  kind: string;
  taskId: string | null;
  dispatchId: string | null;
  summary: string;
  payloadJson: string | null;
  origin: string | null;
  delivered: boolean;
  processed: boolean;
  processedAt: string | null;
  processedReason: string | null;
  createdAt: string;
}

export interface StoredUnattributedEvent {
  id: number;
  level: "L0" | "L1" | "L2";
  kind: string;
  taskId: string | null;
  dispatchId: string | null;
  summary: string;
  payloadJson: string | null;
  createdAt: string;
}

export interface StoredTaskBinding {
  taskId: string;
  conversationId: string;
  runId: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

export interface AppendTurnInput {
  conversationId: string;
  role: string;
  origin?: string;
  content: string;
  messageJson: string;
  estTokens: number;
  createdAt?: string;
}

export interface EnqueueOutboxInput {
  conversationId: string;
  level: "L0" | "L1" | "L2";
  kind: string;
  taskId?: string | null;
  dispatchId?: string | null;
  dedupeKey?: string | null;
  summary: string;
  payload?: unknown;
  origin?: string | null;
  delivered?: boolean;
  processed?: boolean;
  processedAt?: string | null;
  processedReason?: string | null;
  createdAt?: string;
}

export interface EnqueueUnattributedInput {
  level: "L0" | "L1" | "L2";
  kind: string;
  taskId?: string | null;
  dispatchId?: string | null;
  dedupeKey?: string | null;
  summary: string;
  payload?: unknown;
  createdAt?: string;
}

interface RawRow {
  [key: string]: unknown;
}

const RUNNER_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  title TEXT,
  summary_checkpoint TEXT,
  checkpoint_before_turn_id INTEGER NOT NULL DEFAULT 0,
  total_input_tokens INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id),
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  message_json TEXT NOT NULL,
  est_tokens INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id),
  level TEXT NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT,
  dispatch_id TEXT,
  dedupe_key TEXT,
  summary TEXT NOT NULL,
  payload_json TEXT,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_bindings (
  task_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id),
  run_id TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS unattributed_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT,
  dispatch_id TEXT,
  dedupe_key TEXT,
  summary TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversations_workspace ON conversations(workspace, updated_at);
CREATE INDEX IF NOT EXISTS idx_turns_conversation_id ON conversation_turns(conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events(conversation_id, delivered, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox_events(conversation_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_bindings_conversation ON task_bindings(conversation_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unattributed_dedupe ON unattributed_events(dedupe_key) WHERE dedupe_key IS NOT NULL;
`;

function normalizeWorkspaceKey(workspace: string): string {
  const resolved = path.resolve(workspace);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNullableString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function mapConversation(row: RawRow): StoredConversation {
  return {
    conversationId: asString(row.conversation_id),
    workspace: asString(row.workspace),
    title: asNullableString(row.title),
    parentConversationId: asNullableString(row.parent_conversation_id),
    forkedFromTurnId:
      typeof row.forked_from_turn_id === "number" &&
      Number.isFinite(row.forked_from_turn_id)
        ? row.forked_from_turn_id
        : null,
    modelProvider: asNullableString(row.model_provider),
    modelId: asNullableString(row.model_id),
    externalSource: asNullableString(row.external_source),
    externalSessionId: asNullableString(row.external_session_id),
    summaryCheckpoint: asNullableString(row.summary_checkpoint),
    checkpointBeforeTurnId: asNumber(row.checkpoint_before_turn_id),
    checkpointLastTurnId: asNumber(row.checkpoint_last_turn_id),
    totalInputTokens: asNumber(row.total_input_tokens),
    totalOutputTokens: asNumber(row.total_output_tokens),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapTurn(row: RawRow): StoredTurn {
  return {
    id: asNumber(row.id),
    conversationId: asString(row.conversation_id),
    role: asString(row.role),
    origin: asString(row.origin, "user"),
    content: asString(row.content),
    messageJson: asString(row.message_json),
    estTokens: asNumber(row.est_tokens),
    createdAt: asString(row.created_at),
  };
}

function mapOutbox(row: RawRow): StoredOutboxEvent {
  const rawLevel = asString(row.level, "L2");
  const level: "L0" | "L1" | "L2" =
    rawLevel === "L0" || rawLevel === "L1" ? rawLevel : "L2";
  return {
    id: asNumber(row.id),
    conversationId: asString(row.conversation_id),
    level,
    kind: asString(row.kind),
    taskId: asNullableString(row.task_id),
    dispatchId: asNullableString(row.dispatch_id),
    summary: asString(row.summary),
    payloadJson: asNullableString(row.payload_json),
    origin: asNullableString(row.origin),
    delivered: asNumber(row.delivered) !== 0,
    processed: asNumber(row.processed) !== 0,
    processedAt: asNullableString(row.processed_at),
    processedReason: asNullableString(row.processed_reason),
    createdAt: asString(row.created_at),
  };
}

function mapUnattributed(row: RawRow): StoredUnattributedEvent {
  const rawLevel = asString(row.level, "L2");
  const level: "L0" | "L1" | "L2" =
    rawLevel === "L0" || rawLevel === "L1" ? rawLevel : "L2";
  return {
    id: asNumber(row.id),
    level,
    kind: asString(row.kind),
    taskId: asNullableString(row.task_id),
    dispatchId: asNullableString(row.dispatch_id),
    summary: asString(row.summary),
    payloadJson: asNullableString(row.payload_json),
    createdAt: asString(row.created_at),
  };
}

function mapTaskBinding(row: RawRow): StoredTaskBinding {
  return {
    taskId: asString(row.task_id),
    conversationId: asString(row.conversation_id),
    runId: asNullableString(row.run_id),
    cancelledAt: asNullableString(row.cancelled_at),
    createdAt: asString(row.created_at),
  };
}

function generateConversationId(): string {
  return `conv_${crypto.randomBytes(8).toString("hex")}`;
}

export class SuperagentSessionStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 15_000,
    });
    this.db.exec("PRAGMA busy_timeout = 15000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    const modeRow = this.db.prepare("PRAGMA journal_mode;").get() as RawRow | undefined;
    if (String(modeRow?.journal_mode ?? "").toLowerCase() !== "wal") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(RUNNER_SQLITE_DDL);
    this.runMigrations();
    initializeSearch(this.db, "conversation_turns");
  }

  private runMigrations(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(conversations)")
      .all() as Array<{ name?: unknown }>;
    const existing = new Set(columns.map((c) => String(c.name ?? "")));
    const additions: Array<[string, string]> = [
      ["parent_conversation_id", "TEXT"],
      ["forked_from_turn_id", "INTEGER"],
      ["model_provider", "TEXT"],
      ["model_id", "TEXT"],
      ["external_source", "TEXT"],
      ["external_session_id", "TEXT"],
    ];
    for (const [col, type] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE conversations ADD COLUMN ${col} ${type};`);
      }
    }
    if (!existing.has("checkpoint_last_turn_id")) {
      // Legacy checkpoints cannot distinguish pre-compaction usage from later replies.
      this.db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE conversations ADD COLUMN checkpoint_last_turn_id INTEGER NOT NULL DEFAULT 0;
        UPDATE conversations SET checkpoint_last_turn_id = (
          SELECT COALESCE(MAX(id), 0) FROM conversation_turns
          WHERE conversation_id = conversations.conversation_id
        ) WHERE summary_checkpoint IS NOT NULL;
        COMMIT;
      `);
    }
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_external
       ON conversations(external_source, external_session_id)
       WHERE external_source IS NOT NULL AND external_session_id IS NOT NULL;`,
    );

    const outboxColumns = this.db
      .prepare("PRAGMA table_info(outbox_events)")
      .all() as Array<{ name?: unknown }>;
    const existingOutbox = new Set(outboxColumns.map((c) => String(c.name ?? "")));
    const outboxAdditions: Array<[string, string]> = [
      ["processed", "INTEGER NOT NULL DEFAULT 0"],
      ["processed_at", "TEXT"],
      ["processed_reason", "TEXT"],
      ["origin", "TEXT"],
    ];
    for (const [col, type] of outboxAdditions) {
      if (!existingOutbox.has(col)) {
        this.db.exec(`ALTER TABLE outbox_events ADD COLUMN ${col} ${type};`);
      }
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_unprocessed
       ON outbox_events(conversation_id, processed, id);`,
    );

    const turnColumns = this.db
      .prepare("PRAGMA table_info(conversation_turns)")
      .all() as Array<{ name?: unknown }>;
    const existingTurns = new Set(turnColumns.map((c) => String(c.name ?? "")));
    if (!existingTurns.has("origin")) {
      this.db.exec(
        `ALTER TABLE conversation_turns ADD COLUMN origin TEXT NOT NULL DEFAULT 'user';`,
      );
    }

    const bindingColumns = this.db
      .prepare("PRAGMA table_info(task_bindings)")
      .all() as Array<{ name?: unknown }>;
    const existingBindings = new Set(bindingColumns.map((c) => String(c.name ?? "")));
    if (!existingBindings.has("cancelled_at")) {
      this.db.exec(`ALTER TABLE task_bindings ADD COLUMN cancelled_at TEXT;`);
    }
  }

  getLatestConversation(workspace: string): StoredConversation | null {
    const wsKey = normalizeWorkspaceKey(workspace);
    const existing = this.db
      .prepare(
        `SELECT * FROM conversations
         WHERE workspace = ? AND external_source IS NULL
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(wsKey) as RawRow | undefined;
    return existing ? mapConversation(existing) : null;
  }

  deleteConversationIfEmpty(conversationId: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const hasTurns = this.db.prepare(
        "SELECT 1 FROM conversation_turns WHERE conversation_id = ? LIMIT 1",
      ).get(conversationId);
      const hasBindings = this.db.prepare(
        "SELECT 1 FROM task_bindings WHERE conversation_id = ? LIMIT 1",
      ).get(conversationId);
      let deleted = false;
      if (!hasTurns && !hasBindings) {
        this.db.prepare("DELETE FROM outbox_events WHERE conversation_id = ?").run(conversationId);
        deleted = this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?")
          .run(conversationId).changes === 1;
      }
      this.db.exec("COMMIT");
      return deleted;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getOrCreateDefaultConversation(workspace: string): {
    conversation: StoredConversation;
    resumed: boolean;
  } {
    const existing = this.getLatestConversation(workspace);
    if (existing) {
      return { conversation: existing, resumed: true };
    }
    return {
      conversation: this.createConversation(workspace, "1-on-1 Superagent"),
      resumed: false,
    };
  }

  upsertImportedConversation(input: {
    workspace: string;
    title: string;
    externalSource: string;
    externalSessionId: string;
    modelProvider?: string | null;
    modelId?: string | null;
    createdAt?: string;
    updatedAt?: string;
    turns: ReadonlyArray<{
      role: "user" | "assistant";
      content: string;
      createdAt?: string;
    }>;
  }): { conversation: StoredConversation; imported: boolean } {
    const existingRow = this.db
      .prepare(
        `SELECT * FROM conversations
         WHERE external_source = ? AND external_session_id = ?
         LIMIT 1`,
      )
      .get(input.externalSource, input.externalSessionId) as RawRow | undefined;
    if (existingRow) {
      return { conversation: mapConversation(existingRow), imported: false };
    }

    const wsKey = normalizeWorkspaceKey(input.workspace);
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;
    const conversationId = generateConversationId();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO conversations (
             conversation_id, workspace, title,
             parent_conversation_id, forked_from_turn_id,
             model_provider, model_id,
             external_source, external_session_id,
             summary_checkpoint, checkpoint_before_turn_id,
             total_input_tokens, total_output_tokens,
             created_at, updated_at
           ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?)`,
        )
        .run(
          conversationId,
          wsKey,
          input.title,
          input.modelProvider ?? null,
          input.modelId ?? null,
          input.externalSource,
          input.externalSessionId,
          createdAt,
          updatedAt,
        );

      const insertTurn = this.db.prepare(
        `INSERT INTO conversation_turns (
           conversation_id, role, content, message_json, est_tokens, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );

      for (const turn of input.turns) {
        const tsIso = turn.createdAt ?? updatedAt;
        const tsMs = Date.parse(tsIso);
        const msgObj =
          turn.role === "user"
            ? {
                role: "user",
                content: turn.content,
                timestamp: Number.isNaN(tsMs) ? Date.now() : tsMs,
              }
            : {
                role: "assistant",
                content: [{ type: "text", text: turn.content }],
                api: "openai-completions",
                provider: input.modelProvider ?? input.externalSource,
                model: input.modelId ?? "imported",
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: Number.isNaN(tsMs) ? Date.now() : tsMs,
              };
        const estTokens = Math.max(1, Math.ceil(turn.content.length * 0.4));
        insertTurn.run(
          conversationId,
          turn.role,
          turn.content,
          JSON.stringify(msgObj),
          estTokens,
          tsIso,
        );
      }

      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }

    const created = this.getConversation(conversationId);
    if (!created) {
      throw new Error(`Failed to read imported conversation ${conversationId}`);
    }
    return { conversation: created, imported: true };
  }

  createConversation(
    workspace: string,
    title?: string,
    options?: {
      parentConversationId?: string | null;
      forkedFromTurnId?: number | null;
      modelProvider?: string | null;
      modelId?: string | null;
    },
  ): StoredConversation {
    const wsKey = normalizeWorkspaceKey(workspace);
    const now = new Date().toISOString();
    const conversationId = generateConversationId();
    this.db
      .prepare(
        `INSERT INTO conversations (
           conversation_id, workspace, title,
           parent_conversation_id, forked_from_turn_id,
           model_provider, model_id,
           summary_checkpoint, checkpoint_before_turn_id,
           total_input_tokens, total_output_tokens,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?)`,
      )
      .run(
        conversationId,
        wsKey,
        title ?? null,
        options?.parentConversationId ?? null,
        options?.forkedFromTurnId ?? null,
        options?.modelProvider ?? null,
        options?.modelId ?? null,
        now,
        now,
      );
    const created = this.getConversation(conversationId);
    if (!created) {
      throw new Error(`Failed to read newly created conversation ${conversationId}`);
    }
    return created;
  }

  forkConversation(
    sourceConversationId: string,
    options?: { atTurnId?: number; title?: string },
  ): StoredConversation {
    const source = this.getConversation(sourceConversationId);
    if (!source) {
      throw new Error(`Conversation not found: ${sourceConversationId}`);
    }

    const sourceTurns = this.db
      .prepare(
        options?.atTurnId !== undefined
          ? `SELECT * FROM conversation_turns
             WHERE conversation_id = ? AND id <= ?
             ORDER BY id ASC`
          : `SELECT * FROM conversation_turns
             WHERE conversation_id = ?
             ORDER BY id ASC`,
      )
      .all(
        ...(options?.atTurnId !== undefined
          ? [sourceConversationId, options.atTurnId]
          : [sourceConversationId]),
      ) as RawRow[];

    const mappedTurns = sourceTurns.map(mapTurn);
    const lastTurnId =
      mappedTurns.length > 0
        ? mappedTurns[mappedTurns.length - 1]!.id
        : (options?.atTurnId ?? null);

    if (options?.atTurnId !== undefined && mappedTurns.length === 0) {
      throw new Error(
        `Turn ${options.atTurnId} not found in conversation ${sourceConversationId}`,
      );
    }

    const forkTitle =
      options?.title?.trim() ||
      `Fork of ${source.title || source.conversationId.slice(0, 12)}`;
    const now = new Date().toISOString();
    const forkId = generateConversationId();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO conversations (
             conversation_id, workspace, title,
             parent_conversation_id, forked_from_turn_id,
             model_provider, model_id,
             summary_checkpoint, checkpoint_before_turn_id,
             total_input_tokens, total_output_tokens,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?)`,
        )
        .run(
          forkId,
          source.workspace,
          forkTitle,
          source.conversationId,
          lastTurnId,
          source.modelProvider,
          source.modelId,
          now,
          now,
        );

      const insertTurnStmt = this.db.prepare(
        `INSERT INTO conversation_turns (
           conversation_id, role, origin, content, message_json, est_tokens, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      let remappedCheckpointBeforeId = 0;
      let remappedCheckpointLastId = 0;
      const shouldKeepCheckpoint =
        source.summaryCheckpoint !== null &&
        source.checkpointBeforeTurnId > 0 &&
        lastTurnId !== null &&
        lastTurnId >= source.checkpointBeforeTurnId;

      for (const turn of mappedTurns) {
        const info = insertTurnStmt.run(
          forkId,
          turn.role,
          turn.origin,
          turn.content,
          turn.messageJson,
          turn.estTokens,
          turn.createdAt,
        );
        if (shouldKeepCheckpoint && turn.id <= source.checkpointBeforeTurnId) {
          remappedCheckpointBeforeId = Number(info.lastInsertRowid);
        }
        if (shouldKeepCheckpoint && turn.id <= source.checkpointLastTurnId) {
          remappedCheckpointLastId = Number(info.lastInsertRowid);
        }
      }

      if (shouldKeepCheckpoint && remappedCheckpointBeforeId > 0 && source.summaryCheckpoint) {
        this.db
          .prepare(
            `UPDATE conversations
             SET summary_checkpoint = ?, checkpoint_before_turn_id = ?, checkpoint_last_turn_id = ?, updated_at = ?
             WHERE conversation_id = ?`,
          )
          .run(source.summaryCheckpoint, remappedCheckpointBeforeId, remappedCheckpointLastId, now, forkId);
      }

      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }

    const created = this.getConversation(forkId);
    if (!created) {
      throw new Error(`Failed to read forked conversation ${forkId}`);
    }
    return created;
  }

  updateConversationModel(
    conversationId: string,
    provider: string,
    model: string,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE conversations
         SET model_provider = ?, model_id = ?, updated_at = ?
         WHERE conversation_id = ?`,
      )
      .run(provider, model, now, conversationId);
  }

  listUserTurns(conversationId: string, limit = 50): StoredTurn[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM conversation_turns
           WHERE conversation_id = ? AND role = 'user' AND origin = 'user'
           ORDER BY id DESC
           LIMIT ?
         ) sub ORDER BY id ASC`,
      )
      .all(conversationId, safeLimit) as RawRow[];
    return rows.map(mapTurn);
  }

  getConversation(conversationId: string): StoredConversation | null {
    const row = this.db
      .prepare("SELECT * FROM conversations WHERE conversation_id = ?")
      .get(conversationId) as RawRow | undefined;
    return row ? mapConversation(row) : null;
  }

  listConversations(workspace?: string, limit = 20, query = ""): StoredConversation[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const clauses: string[] = [];
    const args: string[] = [];
    if (workspace) {
      clauses.push("workspace = ?");
      args.push(normalizeWorkspaceKey(workspace));
    }
    query = query.trim();
    if (query) {
      const search = searchRows(this.db, "conversation_turns", query);
      const terms = query.split(/\s+/u);
      const title = terms.map(() => "title LIKE ? ESCAPE '\\'").join(" AND ");
      clauses.push(`((${title}) OR conversation_id IN (
        SELECT conversation_id FROM conversation_turns JOIN (${search.sql}) ON rid=id
      ))`);
      args.push(...terms.map(literalPattern), ...search.args);
    }
    const rows = this.db.prepare(`
      SELECT * FROM conversations
      ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
      ORDER BY updated_at DESC LIMIT ?`).all(...args, safeLimit) as RawRow[];
    return rows.map(mapConversation);
  }

  appendTurn(input: AppendTurnInput): StoredTurn {
    const now = input.createdAt ?? new Date().toISOString();
    const origin = input.origin ?? "user";
    const info = this.db
      .prepare(
        `INSERT INTO conversation_turns (
           conversation_id, role, origin, content, message_json, est_tokens, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.conversationId,
        input.role,
        origin,
        input.content,
        input.messageJson,
        Math.max(0, Math.round(input.estTokens)),
        now,
      );
    this.db
      .prepare("UPDATE conversations SET updated_at = ? WHERE conversation_id = ?")
      .run(now, input.conversationId);
    const id = Number(info.lastInsertRowid);
    return {
      id,
      conversationId: input.conversationId,
      role: input.role,
      origin,
      content: input.content,
      messageJson: input.messageJson,
      estTokens: Math.max(0, Math.round(input.estTokens)),
      createdAt: now,
    };
  }

  getActiveTurns(conversationId: string): StoredTurn[] {
    const conv = this.getConversation(conversationId);
    if (!conv) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM conversation_turns
         WHERE conversation_id = ? AND id > ?
         ORDER BY id ASC`,
      )
      .all(conversationId, conv.checkpointBeforeTurnId) as RawRow[];
    return rows.map(mapTurn);
  }

  getAllTurns(conversationId: string, limit = 200): StoredTurn[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM conversation_turns
           WHERE conversation_id = ?
           ORDER BY id DESC
           LIMIT ?
         ) sub ORDER BY id ASC`,
      )
      .all(conversationId, safeLimit) as RawRow[];
    return rows.map(mapTurn);
  }

  saveCheckpoint(
    conversationId: string,
    summaryCheckpoint: string,
    beforeTurnId: number,
  ): StoredConversation {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE conversations
         SET summary_checkpoint = ?, checkpoint_before_turn_id = ?,
             checkpoint_last_turn_id = (SELECT COALESCE(MAX(id), 0) FROM conversation_turns WHERE conversation_id = ?),
             updated_at = ?
         WHERE conversation_id = ?`,
      )
      .run(summaryCheckpoint, Math.max(0, Math.round(beforeTurnId)), conversationId, now, conversationId);
    const updated = this.getConversation(conversationId);
    if (!updated) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    return updated;
  }

  recordUsage(
    conversationId: string,
    inputTokens: number,
    outputTokens: number,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE conversations
         SET total_input_tokens = total_input_tokens + ?,
             total_output_tokens = total_output_tokens + ?,
             updated_at = ?
         WHERE conversation_id = ?`,
      )
      .run(
        Math.max(0, Math.round(inputTokens)),
        Math.max(0, Math.round(outputTokens)),
        now,
        conversationId,
      );
  }

  bindTaskConversation(
    taskId: string,
    conversationId: string,
    runId?: string | null,
  ): string {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO task_bindings (task_id, conversation_id, run_id, cancelled_at, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
      )
      .run(taskId, conversationId, runId ?? null, now);
    if (runId) {
      this.db
        .prepare(
          `UPDATE task_bindings SET run_id = ? WHERE task_id = ? AND run_id IS NULL`,
        )
        .run(runId, taskId);
    }
    const existing = this.getTaskConversationId(taskId);
    return existing ?? conversationId;
  }

  getTaskConversationId(taskId: string): string | null {
    const row = this.db
      .prepare("SELECT conversation_id FROM task_bindings WHERE task_id = ?")
      .get(taskId) as RawRow | undefined;
    return row ? asNullableString(row.conversation_id) : null;
  }

  listTaskBindings(conversationId: string): StoredTaskBinding[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_bindings WHERE conversation_id = ? ORDER BY created_at ASC`,
      )
      .all(conversationId) as RawRow[];
    return rows.map(mapTaskBinding);
  }

  markTaskCancelled(taskId: string, cancelledAt?: string): void {
    const now = cancelledAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE task_bindings SET cancelled_at = COALESCE(cancelled_at, ?) WHERE task_id = ?`,
      )
      .run(now, taskId);
  }

  isTaskCancelled(taskId: string): boolean {
    const row = this.db
      .prepare("SELECT cancelled_at FROM task_bindings WHERE task_id = ?")
      .get(taskId) as RawRow | undefined;
    return Boolean(row && typeof row.cancelled_at === "string" && row.cancelled_at.length > 0);
  }

  hasCancelledEventForDispatchOrTask(
    taskId: string | null,
    dispatchId: string | null,
  ): boolean {
    if (taskId && this.isTaskCancelled(taskId)) {
      return true;
    }
    if (dispatchId) {
      const row = this.db
        .prepare(
          `SELECT 1 FROM outbox_events
           WHERE dispatch_id = ? AND kind = 'worker.finished'
             AND dedupe_key LIKE '%:CANCELLED'
           LIMIT 1`,
        )
        .get(dispatchId);
      if (row) {
        return true;
      }
    }
    if (taskId) {
      const row = this.db
        .prepare(
          `SELECT 1 FROM outbox_events
           WHERE task_id = ? AND kind = 'worker.finished'
             AND dedupe_key LIKE '%:CANCELLED'
           LIMIT 1`,
        )
        .get(taskId);
      if (row) {
        return true;
      }
    }
    return false;
  }

  enqueueUnattributedEvent(
    input: EnqueueUnattributedInput,
  ): StoredUnattributedEvent | null {
    const now = input.createdAt ?? new Date().toISOString();
    const payloadJson =
      input.payload !== undefined ? JSON.stringify(input.payload) : null;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO unattributed_events (
           level, kind, task_id, dispatch_id, dedupe_key, summary, payload_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.level,
        input.kind,
        input.taskId ?? null,
        input.dispatchId ?? null,
        input.dedupeKey ?? null,
        input.summary,
        payloadJson,
        now,
      );
    if (Number(result.changes) === 0) {
      return null;
    }
    return {
      id: Number(result.lastInsertRowid),
      level: input.level,
      kind: input.kind,
      taskId: input.taskId ?? null,
      dispatchId: input.dispatchId ?? null,
      summary: input.summary,
      payloadJson,
      createdAt: now,
    };
  }

  listUnattributedEvents(limit = 50): StoredUnattributedEvent[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM unattributed_events
           ORDER BY id DESC
           LIMIT ?
         ) sub ORDER BY id ASC`,
      )
      .all(safeLimit) as RawRow[];
    return rows.map(mapUnattributed);
  }

  enqueueOutbox(input: EnqueueOutboxInput): StoredOutboxEvent | null {
    const now = input.createdAt ?? new Date().toISOString();
    const payloadJson =
      input.payload !== undefined ? JSON.stringify(input.payload) : null;
    const delivered = input.delivered === true ? 1 : 0;
    const processed = input.processed === true ? 1 : 0;
    const processedAt =
      processed === 1 ? (input.processedAt ?? now) : null;
    const processedReason =
      processed === 1 ? (input.processedReason ?? "handled") : null;
    const origin = input.origin ?? null;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox_events (
           conversation_id, level, kind, task_id, dispatch_id,
           dedupe_key, summary, payload_json, origin,
           delivered, processed, processed_at, processed_reason, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.conversationId,
        input.level,
        input.kind,
        input.taskId ?? null,
        input.dispatchId ?? null,
        input.dedupeKey ?? null,
        input.summary,
        payloadJson,
        origin,
        delivered,
        processed,
        processedAt,
        processedReason,
        now,
      );
    if (Number(result.changes) === 0) {
      return null;
    }
    return {
      id: Number(result.lastInsertRowid),
      conversationId: input.conversationId,
      level: input.level,
      kind: input.kind,
      taskId: input.taskId ?? null,
      dispatchId: input.dispatchId ?? null,
      summary: input.summary,
      payloadJson,
      origin,
      delivered: delivered !== 0,
      processed: processed !== 0,
      processedAt,
      processedReason,
      createdAt: now,
    };
  }

  listUndeliveredOutbox(conversationId: string, limit = 20): StoredOutboxEvent[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_events
         WHERE conversation_id = ? AND delivered = 0
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(conversationId, safeLimit) as RawRow[];
    return rows.map(mapOutbox);
  }

  listUnprocessedOutbox(conversationId: string, limit = 50): StoredOutboxEvent[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_events
         WHERE conversation_id = ? AND processed = 0
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(conversationId, safeLimit) as RawRow[];
    return rows.map(mapOutbox);
  }

  listConversationsWithUnprocessedOutbox(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT conversation_id FROM outbox_events
         WHERE processed = 0
         ORDER BY conversation_id ASC`,
      )
      .all() as RawRow[];
    return rows.map((r) => asString(r.conversation_id)).filter(Boolean);
  }

  listRecentOutbox(conversationId: string, limit = 20): StoredOutboxEvent[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM outbox_events
           WHERE conversation_id = ?
           ORDER BY id DESC
           LIMIT ?
         ) sub ORDER BY id ASC`,
      )
      .all(conversationId, safeLimit) as RawRow[];
    return rows.map(mapOutbox);
  }

  markOutboxDelivered(ids: readonly number[]): void {
    if (ids.length === 0) {
      return;
    }
    const placeholders = ids.map(() => "?").join(", ");
    this.db
      .prepare(`UPDATE outbox_events SET delivered = 1 WHERE id IN (${placeholders})`)
      .run(...ids);
  }

  markOutboxProcessed(ids: readonly number[], reason = "handled"): void {
    if (ids.length === 0) {
      return;
    }
    const now = new Date().toISOString();
    const placeholders = ids.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE outbox_events
         SET processed = 1, processed_at = ?, processed_reason = ?
         WHERE id IN (${placeholders})`,
      )
      .run(now, reason, ...ids);
  }

  markOutboxProcessedForTask(
    taskId: string,
    reason: string,
    kinds?: readonly string[],
  ): number {
    const now = new Date().toISOString();
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => "?").join(", ");
      const res = this.db
        .prepare(
          `UPDATE outbox_events
           SET processed = 1, processed_at = ?, processed_reason = ?
           WHERE task_id = ? AND processed = 0 AND kind IN (${placeholders})`,
        )
        .run(now, reason, taskId, ...kinds);
      return Number(res.changes);
    }
    const res = this.db
      .prepare(
        `UPDATE outbox_events
         SET processed = 1, processed_at = ?, processed_reason = ?
         WHERE task_id = ? AND processed = 0`,
      )
      .run(now, reason, taskId);
    return Number(res.changes);
  }

  markOutboxProcessedForApproval(
    approvalId: string,
    reason: string,
  ): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE outbox_events
         SET processed = 1, processed_at = ?, processed_reason = ?
         WHERE processed = 0 AND (dedupe_key = ? OR dedupe_key = ?)`,
      )
      .run(
        now,
        reason,
        `approval.continue:${approvalId}`,
        `approval.requested:${approvalId}`,
      );
    return Number(res.changes);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}

export function resolveRunnerDbPath(zimoHome: string): string {
  return path.join(zimoHome, "runner.sqlite");
}

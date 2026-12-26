import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ChannelBindingRecord,
  ChannelBindingStatus,
  ChannelPlatform,
} from "@zimo/protocol";

export interface ChannelAuditEntry {
  id: number;
  platform: ChannelPlatform;
  bindingId: string | null;
  externalUserId: string;
  action: string;
  targetId: string | null;
  outcome: string;
  detail: string | null;
  createdAt: string;
}

export interface PairingCodeResult {
  code: string;
  platform: ChannelPlatform;
  workspace: string;
  conversationId: string | null;
  label: string | null;
  expiresAt: string;
}

export type ConsumePairingResult =
  | { ok: true; binding: ChannelBindingRecord }
  | {
      ok: false;
      reason:
        | "code_not_found"
        | "platform_mismatch"
        | "code_expired"
        | "code_already_consumed";
    };

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function normalizePairingCode(code: string): string {
  return code.trim().toUpperCase().replace(/\s+/g, "");
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function rowToBinding(row: Record<string, unknown>): ChannelBindingRecord {
  return {
    bindingId: String(row["binding_id"]),
    platform: String(row["platform"]) as ChannelPlatform,
    externalUserId: String(row["external_user_id"]),
    externalChatId: String(row["external_chat_id"]),
    conversationId: String(row["conversation_id"]),
    workspace: String(row["workspace"]),
    label: row["label"] == null ? null : String(row["label"]),
    status: String(row["status"]) as ChannelBindingStatus,
    boundAt: String(row["bound_at"]),
    revokedAt: row["revoked_at"] == null ? null : String(row["revoked_at"]),
  };
}

export function resolveChannelsDbPath(zimoHome: string): string {
  return path.join(path.resolve(zimoHome), "channels.sqlite");
}

export class ChannelStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 15000;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_pairing_codes (
        code_hash TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        workspace TEXT NOT NULL,
        conversation_id TEXT,
        label TEXT,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_by_binding_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_bindings (
        binding_id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        external_user_id TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        label TEXT,
        status TEXT NOT NULL,
        bound_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE(platform, external_user_id)
      );

      CREATE TABLE IF NOT EXISTS channel_inbound_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        external_message_id TEXT NOT NULL,
        external_user_id TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        processed_at TEXT,
        outcome TEXT,
        UNIQUE(platform, external_message_id)
      );

      CREATE TABLE IF NOT EXISTS channel_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        binding_id TEXT,
        external_user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target_id TEXT,
        outcome TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  createPairingCode(input: {
    platform: ChannelPlatform;
    workspace: string;
    conversationId?: string | null;
    label?: string | null;
    ttlSec?: number;
  }): PairingCodeResult {
    const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
    const code = `ZIMO-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
    const codeHash = sha256Hex(normalizePairingCode(code));
    const ttlSec = Math.max(30, Math.min(3600, Math.floor(input.ttlSec ?? 600)));
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSec * 1_000).toISOString();

    this.db
      .prepare(
        `INSERT INTO channel_pairing_codes
         (code_hash, platform, workspace, conversation_id, label, expires_at, consumed_at, consumed_by_binding_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        codeHash,
        input.platform,
        input.workspace,
        input.conversationId ?? null,
        input.label ?? null,
        expiresAt,
        now,
      );

    return {
      code,
      platform: input.platform,
      workspace: input.workspace,
      conversationId: input.conversationId ?? null,
      label: input.label ?? null,
      expiresAt,
    };
  }

  consumePairingCode(input: {
    code: string;
    platform: ChannelPlatform;
    externalUserId: string;
    externalChatId: string;
    fallbackConversationId: string;
    nowMs?: number;
  }): ConsumePairingResult {
    const codeHash = sha256Hex(normalizePairingCode(input.code));
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM channel_pairing_codes WHERE code_hash = ?")
        .get(codeHash) as Record<string, unknown> | undefined;
      if (!row) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "code_not_found" };
      }
      if (String(row["platform"]) !== input.platform) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "platform_mismatch" };
      }
      if (row["consumed_at"] != null) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "code_already_consumed" };
      }
      if (Date.parse(String(row["expires_at"])) <= nowMs) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "code_expired" };
      }

      const binding = this.upsertBindingInternal({
        platform: input.platform,
        externalUserId: input.externalUserId,
        externalChatId: input.externalChatId,
        conversationId:
          row["conversation_id"] != null
            ? String(row["conversation_id"])
            : input.fallbackConversationId,
        workspace: String(row["workspace"]),
        label: row["label"] == null ? null : String(row["label"]),
        now,
      });

      this.db
        .prepare(
          `UPDATE channel_pairing_codes
           SET consumed_at = ?, consumed_by_binding_id = ?
           WHERE code_hash = ?`,
        )
        .run(now, binding.bindingId, codeHash);

      this.db.exec("COMMIT");
      return { ok: true, binding };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private upsertBindingInternal(input: {
    platform: ChannelPlatform;
    externalUserId: string;
    externalChatId: string;
    conversationId: string;
    workspace: string;
    label?: string | null;
    now: string;
  }): ChannelBindingRecord {
    const existing = this.db
      .prepare(
        "SELECT binding_id FROM channel_bindings WHERE platform = ? AND external_user_id = ?",
      )
      .get(input.platform, input.externalUserId) as
      | Record<string, unknown>
      | undefined;
    const bindingId = existing
      ? String(existing["binding_id"])
      : generateId("bind");

    this.db
      .prepare(
        `INSERT INTO channel_bindings
         (binding_id, platform, external_user_id, external_chat_id, conversation_id, workspace, label, status, bound_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, NULL)
         ON CONFLICT(platform, external_user_id) DO UPDATE SET
           external_chat_id = excluded.external_chat_id,
           conversation_id = excluded.conversation_id,
           workspace = excluded.workspace,
           label = excluded.label,
           status = 'ACTIVE',
           bound_at = excluded.bound_at,
           revoked_at = NULL`,
      )
      .run(
        bindingId,
        input.platform,
        input.externalUserId,
        input.externalChatId,
        input.conversationId,
        input.workspace,
        input.label ?? null,
        input.now,
      );

    const row = this.db
      .prepare("SELECT * FROM channel_bindings WHERE binding_id = ?")
      .get(bindingId) as Record<string, unknown>;
    return rowToBinding(row);
  }

  bindDirect(input: {
    platform: ChannelPlatform;
    externalUserId: string;
    externalChatId: string;
    conversationId: string;
    workspace: string;
    label?: string | null;
  }): ChannelBindingRecord {
    return this.upsertBindingInternal({
      ...input,
      now: new Date().toISOString(),
    });
  }

  revokeBinding(bindingId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "UPDATE channel_bindings SET status = 'REVOKED', revoked_at = ? WHERE binding_id = ? AND status = 'ACTIVE'",
      )
      .run(now, bindingId);
    return Number(res.changes) > 0;
  }

  revokeByPlatformUser(
    platform: ChannelPlatform,
    externalUserId: string,
  ): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "UPDATE channel_bindings SET status = 'REVOKED', revoked_at = ? WHERE platform = ? AND external_user_id = ? AND status = 'ACTIVE'",
      )
      .run(now, platform, externalUserId);
    return Number(res.changes) > 0;
  }

  getActiveBinding(
    platform: ChannelPlatform,
    externalUserId: string,
  ): ChannelBindingRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM channel_bindings WHERE platform = ? AND external_user_id = ? AND status = 'ACTIVE'",
      )
      .get(platform, externalUserId) as Record<string, unknown> | undefined;
    return row ? rowToBinding(row) : null;
  }

  listBindings(options?: {
    includeRevoked?: boolean;
    platform?: ChannelPlatform;
  }): ChannelBindingRecord[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (!options?.includeRevoked) {
      clauses.push("status = 'ACTIVE'");
    }
    if (options?.platform) {
      clauses.push("platform = ?");
      args.push(options.platform);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM channel_bindings ${where} ORDER BY bound_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(rowToBinding);
  }

  listActiveBindingsForConversation(
    conversationId: string,
  ): ChannelBindingRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM channel_bindings WHERE conversation_id = ? AND status = 'ACTIVE' ORDER BY bound_at DESC",
      )
      .all(conversationId) as Array<Record<string, unknown>>;
    return rows.map(rowToBinding);
  }

  recordInboundIfNew(input: {
    platform: ChannelPlatform;
    externalMessageId: string;
    externalUserId: string;
    externalChatId: string;
    kind: string;
    payload: unknown;
    receivedAt: string;
  }): { inserted: boolean } {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO channel_inbound_messages
         (platform, external_message_id, external_user_id, external_chat_id, kind, payload_json, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.platform,
        input.externalMessageId,
        input.externalUserId,
        input.externalChatId,
        input.kind,
        JSON.stringify(input.payload),
        input.receivedAt,
      );
    return { inserted: Number(res.changes) > 0 };
  }

  markInboundProcessed(
    platform: ChannelPlatform,
    externalMessageId: string,
    outcome: string,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE channel_inbound_messages
         SET processed_at = ?, outcome = ?
         WHERE platform = ? AND external_message_id = ?`,
      )
      .run(now, outcome, platform, externalMessageId);
  }

  appendAudit(input: {
    platform: ChannelPlatform;
    bindingId?: string | null;
    externalUserId: string;
    action: string;
    targetId?: string | null;
    outcome: string;
    detail?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO channel_audit_log
         (platform, binding_id, external_user_id, action, target_id, outcome, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.platform,
        input.bindingId ?? null,
        input.externalUserId,
        input.action,
        input.targetId ?? null,
        input.outcome,
        input.detail ?? null,
        now,
      );
  }

  listAudit(limit = 50): ChannelAuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM channel_audit_log ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row["id"]),
      platform: String(row["platform"]) as ChannelPlatform,
      bindingId: row["binding_id"] == null ? null : String(row["binding_id"]),
      externalUserId: String(row["external_user_id"]),
      action: String(row["action"]),
      targetId: row["target_id"] == null ? null : String(row["target_id"]),
      outcome: String(row["outcome"]),
      detail: row["detail"] == null ? null : String(row["detail"]),
      createdAt: String(row["created_at"]),
    }));
  }

  close(): void {
    this.db.close();
  }
}

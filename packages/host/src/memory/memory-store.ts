import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import {
  MemoryEntryRecordSchema,
  MemoryNoteRecordSchema,
  MemoryProfileRecordSchema,
  MemorySearchHitSchema,
  ZimoRpcError,
  type MemoryEntryRecord,
  type MemoryNoteRecord,
  type MemorySearchHit,
  type MemoryEntryKind,
  type MemoryScopeType,
  type MemorySearchParams,
  type MemorySearchResult,
  type MemoryReadParams,
  type MemoryReadResult,
  type MemoryUpsertNoteParams,
  type MemoryUpsertNoteResult,
  type MemoryProfileParams,
  type MemoryProfileResult,
  type MemoryGetBriefParams,
  type MemoryGetBriefResult,
  type MemoryBackfillParams,
  type MemoryBackfillResult,
  type MemoryStatsResult,
} from "@zimo/protocol";
import { redactString, redactValue } from "../control/trace-writer.js";
import { HostDatabase, withSqliteBusyRetry } from "../db/sqlite.js";

type Row = Record<string, SQLOutputValue>;
export type MemoryEntryInput = Pick<
  MemoryEntryRecord,
  "idempotencyKey" | "kind" | "title" | "content"
> &
  Partial<Omit<MemoryEntryRecord, "entryId" | "seq">> & {
    artifactLocator?: string | null;
  };

function decode(row: Row) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => {
      const name = key
        .replace(/_json$/, "")
        .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      return [name, key.endsWith("_json") ? JSON.parse(String(value)) : value];
    }),
  );
}
function invalid(message: string): never {
  throw new ZimoRpcError("INVALID_PARAMS", message);
}
export function normalizeMemoryScope(scope?: string) {
  return scope?.trim() || "global";
}
function scopeKey(type: MemoryScopeType, id?: string) {
  if (type === "global") return "global";
  if (!id?.trim()) invalid("scopeId required for non-global scope");
  return type + ":" + id.trim();
}
export function sanitizeFtsQuery(query: string) {
  return query
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map((term) => '"' + term.replaceAll('"', '""') + '"')
    .join(" AND ");
}

function filters(
  values: Record<string, string | number | string[] | undefined>,
) {
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  for (const [field, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      clauses.push(field + " IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(value));
    } else {
      clauses.push(field + (/[<>]=$/.test(field) ? "?" : "=?"));
      args.push(value);
    }
  }
  return { clauses, args };
}

export class MemoryStore {
  readonly fts5Available: boolean;
  readonly fts5TrigramAvailable: boolean;
  private readonly sql;
  constructor(
    private readonly db: HostDatabase,
    private readonly zimoHome: string,
  ) {
    this.sql = db.raw;
    const has = this.sql.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    );
    this.fts5Available = !!has.get("memory_entries_fts_u61");
    this.fts5TrigramAvailable = !!has.get("memory_entries_fts_tri");
  }

  appendEntry(input: MemoryEntryInput) {
    const content = redactString(input.content);
    const metadata = { ...input.metadata };
    if (content.length > 65536) {
      metadata.originalChars = input.content.length;
      metadata.artifactLocator =
        input.artifactLocator ??
        metadata.artifactLocator ??
        input.sourceRef ??
        null;
    }
    return withSqliteBusyRetry(() => {
      const result = this.sql
        .prepare(
          `INSERT OR IGNORE INTO memory_entries
 (entry_id,idempotency_key,source_ref,run_id,task_id,dispatch_id,session_id,worker,role,kind,workspace,title,content,metadata_json,created_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          "entry_" + randomUUID(),
          input.idempotencyKey,
          input.sourceRef ?? null,
          input.runId ?? null,
          input.taskId ?? null,
          input.dispatchId ?? null,
          input.sessionId ?? null,
          input.worker ?? null,
          input.role ?? null,
          input.kind,
          input.workspace ?? null,
          redactString(input.title),
          content.slice(0, 65536),
          JSON.stringify(redactValue(metadata)),
          input.createdAt ?? new Date().toISOString(),
        );
      const row = this.sql
        .prepare("SELECT * FROM memory_entries WHERE idempotency_key=?")
        .get(input.idempotencyKey)!;
      return {
        entry: MemoryEntryRecordSchema.parse(decode(row)),
        inserted: result.changes === 1,
      };
    });
  }

  read(p: MemoryReadParams): MemoryReadResult {
    const { clauses, args } = filters({
      entry_id: p.entryId,
      "memory_entries.entry_id": p.entryIds,
      run_id: p.runId,
      task_id: p.taskId,
      dispatch_id: p.dispatchId,
      session_id: p.sessionId,
      workspace: p.workspace,
      worker: p.worker,
      kind: p.kind,
      "seq>=": p.fromSeq,
      "seq<=": p.toSeq,
    });
    const asc = (p.order ?? (p.fromSeq || p.toSeq ? "asc" : "desc")) === "asc";
    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    const totalMatched = Number(
      this.sql
        .prepare("SELECT count(*) n FROM memory_entries " + where)
        .get(...args)!.n,
    );
    const rows = this.sql
      .prepare(
        `SELECT * FROM memory_entries ${where} ORDER BY seq ${asc ? "ASC" : "DESC"} LIMIT ?`,
      )
      .iterate(...args, Math.min(p.limit ?? 20, 100) + 1);
    const entries: MemoryEntryRecord[] = [];
    let remaining = Math.min(p.maxChars ?? 32768, 131072);
    let clipped = false;
    let nextFromSeq: number | null = null;
    for (const row of rows) {
      const entry = MemoryEntryRecordSchema.parse(decode(row));
      if (
        entries.length &&
        (entry.content.length > remaining || entries.length >= (p.limit ?? 20))
      ) {
        nextFromSeq = entry.seq;
        break;
      }
      if (entry.content.length > remaining) {
        entry.content = entry.content.slice(0, remaining);
        clipped = true;
      }
      entries.push(entry);
      remaining -= entry.content.length;
    }
    return {
      entries,
      totalMatched,
      truncated: clipped || entries.length < totalMatched,
      nextFromSeq,
    };
  }

  search(p: MemorySearchParams): MemorySearchResult {
    const query = p.query.trim();
    const terms = query.split(/\s+/u);
    const long = terms.filter((t) => Array.from(t).length >= 3);
    const short =
      Array.from(query).length < 3 ||
      terms.some(
        (t) =>
          Array.from(t).length < 3 &&
          /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
            t,
          ),
      );
    const likeOnly = !this.fts5Available || !query || short;
    const hits: MemorySearchHit[] = [];
    let totalMatched = 0;
    const limit = Math.min(p.limit ?? 20, 100);
    const collect = (notes: boolean, like: boolean) => {
      const table = notes ? "memory_notes" : "memory_entries";
      const body = notes ? "body" : "content";
      const layer = notes ? "l1" : "l2";
      const { clauses, args } = filters({
        run_id: p.runId,
        task_id: p.taskId,
        [notes ? "updated_at>=" : "created_at>="]: p.since,
        ...(notes
          ? {
              status: p.status ?? "active",
              category: p.categories,
              scope_type: p.workspace ? "workspace" : undefined,
              scope_id: p.workspace,
            }
          : { workspace: p.workspace, worker: p.worker, kind: p.kinds }),
      });
      const branches: string[] = [];
      const bindings: string[] = [];
      if (!like) {
        for (const suffix of ["u61", "tri"]) {
          if (suffix === "tri" && (!this.fts5TrigramAvailable || !long.length))
            continue;
          const fts = table + "_fts_" + suffix;
          branches.push(
            `SELECT rowid AS rid, ${suffix === "u61" ? 1 : 2} AS priority FROM ${fts} WHERE ${fts} MATCH ?`,
          );
          bindings.push(
            sanitizeFtsQuery(suffix === "tri" ? long.join(" ") : query),
          );
        }
      } else if (query) {
        for (const term of terms) {
          const columns = notes
            ? ["title", "body", "tags_json"]
            : ["title", "content"];
          clauses.push(
            "(" +
              columns.map((c) => c + " LIKE ? ESCAPE '\\'").join(" OR ") +
              ")",
          );
          for (const _ of columns)
            args.push("%" + term.replace(/[\\%_]/g, "\\$&") + "%");
        }
      }
      const join = like
        ? ""
        : `JOIN (SELECT rid,min(priority) AS source FROM (${branches.join(" UNION ALL ")}) GROUP BY rid) ON rid=seq`;
      const fields = notes
        ? "note_id AS id,category,scope_type,scope_id,source_entry_ids_json,updated_at"
        : "entry_id AS id,worker,workspace,kind";
      const rows = this.sql
        .prepare(
          `SELECT ${fields},seq,title,substr(${body},1,320) snippet,run_id,task_id,created_at,
 ${like ? 3 : "source"} AS priority,count(*) OVER() AS total FROM ${table} ${join}
 ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
 ORDER BY priority,${notes ? "version DESC,updated_at DESC," : ""}seq DESC LIMIT ?`,
        )
        .all(...bindings, ...args, limit);
      const activeSourceCheck = notes && (p.status ?? "active") === "active";
      totalMatched += Number(rows[0]?.total ?? 0);
      for (const row of rows) {
        if (
          activeSourceCheck &&
          !this.hasValidNoteSources(String(row.source_entry_ids_json ?? "[]"))
        ) {
          totalMatched = Math.max(0, totalMatched - 1);
          continue;
        }
        const hit = MemorySearchHitSchema.parse({
          ...decode(row),
          layer,
          snippet: String(row.snippet).slice(0, 320),
          score: 4 - Number(row.priority),
          matchSource:
            row.priority === 1
              ? "fts_u61"
              : row.priority === 2
                ? "fts_tri"
                : "like",
        });
        hits.push(hit);
      }
    };
    const run = (like: boolean) => {
      if (p.layer !== "l1" && !p.categories?.length) collect(false, like);
      if (p.layer !== "l2" && !p.worker && !p.kinds?.length)
        collect(true, like);
    };
    run(likeOnly);
    let engine: MemorySearchResult["engine"] = likeOnly
      ? "like"
      : this.fts5TrigramAvailable
        ? "fts5_dual"
        : "fts5_u61";
    if (!likeOnly && !hits.length && /[^\p{L}\p{N}\s]/u.test(query)) {
      run(true);
      engine = "like";
    }
    hits.sort((a, b) => b.score - a.score);
    return { query: p.query, engine, totalMatched, hits: hits.slice(0, limit) };
  }

  upsertNote(p: MemoryUpsertNoteParams): MemoryUpsertNoteResult {
    return this.db.transaction(() => {
      const scope = scopeKey(p.scopeType, p.scopeId);
      const scopeId = scope === "global" ? "" : p.scopeId!.trim();
      const existing = this.sql
        .prepare(
          "SELECT note_id FROM memory_notes WHERE scope_type=? AND scope_id=? AND slug=?",
        )
        .get(p.scopeType, scopeId, p.slug);
      if (p.noteId && existing && existing.note_id !== p.noteId)
        invalid("Slug already belongs to another note");
      const id =
        p.noteId ?? String(existing?.note_id ?? "note_" + randomUUID());
      if (p.status === "superseded" && !p.supersededBy)
        invalid("supersededBy required");
      if (
        p.supersededBy &&
        (p.supersededBy === id ||
          !this.sql
            .prepare("SELECT 1 FROM memory_notes WHERE note_id=?")
            .get(p.supersededBy))
      )
        invalid("Invalid supersededBy");
      let sources = p.sourceEntryIds ?? [];
      if (!sources.length) {
        if (!p.manualSource) invalid("Missing source entries");
        const { entry } = this.appendEntry({
          kind: "manual.note",
          idempotencyKey: "l2:manual.note:" + randomUUID(),
          runId: p.runId,
          taskId: p.taskId,
          workspace: p.scopeType === "workspace" ? scopeId : undefined,
          ...p.manualSource,
        });
        sources = [entry.entryId];
      }
      const ids = JSON.stringify(sources);
      if (
        this.sql
          .prepare(
            "SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT entry_id FROM memory_entries) LIMIT 1",
          )
          .get(ids)
      )
        invalid("Unknown sourceEntryIds");
      const now = new Date().toISOString();
      const row = this.sql
        .prepare(
          `INSERT INTO memory_notes
 (note_id,slug,scope_type,scope_id,category,title,body,tags_json,source_entry_ids_json,run_id,task_id,status,superseded_by,confidence,created_by,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(note_id) DO UPDATE SET slug=excluded.slug,scope_type=excluded.scope_type,
 scope_id=excluded.scope_id,category=excluded.category,title=excluded.title,body=excluded.body,
 tags_json=excluded.tags_json,source_entry_ids_json=excluded.source_entry_ids_json,
 run_id=excluded.run_id,task_id=excluded.task_id,status=excluded.status,
 superseded_by=excluded.superseded_by,confidence=excluded.confidence,
 version=version+1,updated_at=excluded.updated_at RETURNING *`,
        )
        .get(
          id,
          p.slug,
          p.scopeType,
          scopeId,
          p.category,
          redactString(p.title),
          redactString(p.body),
          JSON.stringify(p.tags.map(redactString)),
          ids,
          p.runId ?? null,
          p.taskId ?? null,
          p.status,
          p.supersededBy ?? null,
          p.confidence ?? null,
          p.createdBy,
          now,
          now,
        )!;
      const note = MemoryNoteRecordSchema.parse(decode(row));
      return { created: note.version === 1, note };
    });
  }

  profile(p: MemoryProfileParams): MemoryProfileResult {
    const scope = normalizeMemoryScope(p.scope);
    const { action, key } = p;
    const result: MemoryProfileResult = {
      action,
      profile: null,
      profiles: [],
      deleted: false,
    };
    if (action !== "list" && !key) invalid("Profile key required");
    const now = new Date().toISOString();
    if (action === "delete") {
      result.deleted =
        this.sql
          .prepare("DELETE FROM memory_profiles WHERE scope=? AND key=?")
          .run(scope, key!).changes === 1;
    } else if (action === "set") {
      if (p.value === undefined) invalid("Profile value required");
      const row = this.sql
        .prepare(
          `INSERT INTO memory_profiles(scope,key,value,source_entry_ids_json,expires_at,updated_by,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value,
 source_entry_ids_json=excluded.source_entry_ids_json,expires_at=excluded.expires_at,
 updated_by=excluded.updated_by,updated_at=excluded.updated_at RETURNING *`,
        )
        .get(
          scope,
          key!,
          redactString(p.value),
          JSON.stringify(p.sourceEntryIds ?? []),
          p.expiresAt ? new Date(p.expiresAt).toISOString() : null,
          p.updatedBy ?? "cli-user",
          now,
          now,
        )!;
      result.profile = MemoryProfileRecordSchema.parse(decode(row));
    } else {
      const rows = this.sql
        .prepare(
          `SELECT * FROM memory_profiles WHERE scope=? AND (? IS NULL OR key=?)
 AND (? OR expires_at IS NULL OR expires_at>?) ORDER BY key`,
        )
        .all(scope, key ?? null, key ?? null, Number(!!p.includeExpired), now);
      const profiles = rows.map((r) =>
        MemoryProfileRecordSchema.parse(decode(r)),
      );
      if (action === "list") result.profiles = profiles;
      else result.profile = profiles[0] ?? null;
    }
    return result;
  }

  private hasValidNoteSources(sourceEntryIdsJson: string): boolean {
    let ids: string[];
    try {
      const parsed = JSON.parse(sourceEntryIdsJson) as unknown;
      ids = Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [];
    } catch {
      return false;
    }
    if (ids.length === 0) return false;
    const placeholders = ids.map(() => "?").join(", ");
    const row = this.sql
      .prepare(
        `SELECT 1 FROM memory_entries WHERE entry_id IN (${placeholders}) LIMIT 1`,
      )
      .get(...ids);
    return Boolean(row);
  }

  findActiveNotesBySlugPrefix(
    scopeType: MemoryScopeType,
    scopeId: string,
    slugPrefix: string,
  ): MemoryNoteRecord[] {
    const normalizedScopeId = scopeType === "global" ? "" : scopeId.trim();
    const escapedPrefix = slugPrefix.replace(/[\\%_]/g, "\\$&");
    const rows = this.sql
      .prepare(
        `SELECT * FROM memory_notes WHERE status='active' AND scope_type=? AND scope_id=? AND slug LIKE ? ESCAPE '\\' ORDER BY version DESC, updated_at DESC, seq DESC`,
      )
      .all(scopeType, normalizedScopeId, `${escapedPrefix}%`);
    return rows.map((r) => MemoryNoteRecordSchema.parse(decode(r)));
  }

  supersedeNote(noteId: string, supersededBy: string): boolean {
    if (!noteId || !supersededBy || noteId === supersededBy) {
      return false;
    }
    const targetExists = this.sql
      .prepare("SELECT 1 FROM memory_notes WHERE note_id=?")
      .get(supersededBy);
    if (!targetExists) {
      return false;
    }
    const now = new Date().toISOString();
    const res = this.sql
      .prepare(
        `UPDATE memory_notes SET status='superseded', superseded_by=?, updated_at=? WHERE note_id=? AND status='active'`,
      )
      .run(supersededBy, now, noteId);
    return res.changes > 0;
  }

  private context(
    type: MemoryScopeType,
    id: string | undefined,
    global: boolean,
    compact: boolean,
  ) {
    const key = scopeKey(type, id);
    const profiles = this.sql
      .prepare(
        `SELECT scope,key,value FROM memory_profiles WHERE scope IN (?,?)
 AND (expires_at IS NULL OR expires_at>?) ORDER BY scope,key`,
      )
      .all(key, global ? "global" : key, new Date().toISOString());
    const rawNotes = this.sql
      .prepare(
        `SELECT note_id,title,body,category,version,scope_type,source_entry_ids_json FROM memory_notes WHERE status='active'
 AND ((scope_type=? AND scope_id=?) OR (? AND scope_type='global'))
 AND category IN ('rule','decision','pitfall'${compact ? "" : ",'open_question'"})
 ORDER BY category IN ('rule','decision') DESC, (scope_type!='global') DESC, version DESC, updated_at DESC, seq DESC`,
      )
      .all(type, type === "global" ? "" : id!.trim(), Number(global));
    const notes = rawNotes.filter((n) =>
      this.hasValidNoteSources(String(n.source_entry_ids_json ?? "[]")),
    );
    return { key, profiles, notes };
  }

  promptContext(workspace: string) {
    const { profiles, notes } = this.context(
      "workspace",
      workspace,
      true,
      true,
    );
    if (!profiles.length && !notes.length) return "";
    return (
      [
        "Memory Context (L0):",
        ...profiles.map((r) => `- ${r.key}: ${r.value}`),
        ...notes.map((r) => `- [${r.note_id}] ${r.title}: ${r.body}`),
      ]
        .join("\n")
        .slice(0, 1198) + "\n\n"
    );
  }

  getBrief(p: MemoryGetBriefParams): MemoryGetBriefResult {
    const { key, profiles, notes } = this.context(
      p.scopeType,
      p.scopeId,
      p.includeGlobalRules,
      p.includeRecentEntries === false,
    );
    const field = {
      global: null,
      workspace: "workspace",
      run: "run_id",
      task: "task_id",
    }[p.scopeType];
    const entries = p.includeRecentEntries === false ? [] : this.sql
      .prepare(
        `SELECT entry_id,kind,title,substr(content,1,500) AS content FROM memory_entries
 WHERE kind IN ('plan.frozen','approval.decided','execution.result','event.error')
 ${field ? "AND " + field + "=?" : ""} ORDER BY seq DESC LIMIT 10`,
      )
      .all(...(field ? [p.scopeId!.trim()] : []));
    const watermark = createHash("sha256")
      .update(
        JSON.stringify([
          p.maxChars,
          p.includeGlobalRules,
          profiles,
          notes,
          entries,
        ]),
      )
      .digest("hex");
    if (!p.forceRefresh) {
      const cached = this.sql
        .prepare(
          "SELECT * FROM memory_brief_cache WHERE scope_key=? AND source_watermark=?",
        )
        .get(key, watermark);
      if (cached)
        return {
          ...JSON.parse(String(cached.stats_json)),
          scopeKey: key,
          watermark,
          contentMd: String(cached.content_md),
          updatedAt: String(cached.updated_at),
          cacheHit: true,
        };
    }
    const sections: string[] = [];
    function add(title: string, lines: string[]) {
      if (lines.length) sections.push(["## " + title, ...lines].join("\n"));
    }
    add(
      "Profiles",
      profiles.map((r) => `- ${r.key}: ${r.value}`),
    );
    for (const [heading, categories] of [
      ["Rules and decisions", ["rule", "decision"]],
      ["Pitfalls and open questions", ["pitfall", "open_question"]],
    ] as const) {
      add(
        heading,
        notes
          .filter((r) => categories.some((c) => c === r.category))
          .map((r) => `- [${r.note_id}] ${r.title}: ${r.body}`),
      );
    }
    add(
      "Recent entries",
      entries.map((r) => `- [${r.entry_id}] ${r.title}: ${r.content}`),
    );
    const full = sections.join("\n\n");
    const truncated = full.length > p.maxChars;
    const contentMd = truncated
      ? full
          .slice(0, p.maxChars - 1)
          .replace(/[\uD800-\uDBFF]$/, "")
          .trimEnd() + "…"
      : full;
    const stats = {
      profileCount: profiles.length,
      noteCount: notes.length,
      entryCount: entries.length,
      truncated,
    };
    const updatedAt = new Date().toISOString();
    this.sql
      .prepare(
        `INSERT OR REPLACE INTO memory_brief_cache(scope_key,content_md,stats_json,source_watermark,updated_at) VALUES(?,?,?,?,?)`,
      )
      .run(key, contentMd, JSON.stringify(stats), watermark, updatedAt);
    return {
      ...stats,
      scopeKey: key,
      contentMd,
      watermark,
      cacheHit: false,
      updatedAt,
    };
  }

  private readArtifact(locator: string, limit: number) {
    try {
      const root = fs.realpathSync(path.join(this.zimoHome, "artifacts"));
      const file = fs.realpathSync(locator);
      const relative = path.relative(root, file);
      if (
        path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(".." + path.sep) ||
        !fs.statSync(file).isFile()
      )
        return "";
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(limit);
        return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, limit, 0));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return "";
    }
  }

  private legacyEntry(
    kind: MemoryEntryKind,
    id: string,
    idempotencyKey: string,
  ): MemoryEntryInput {
    const base = { kind, idempotencyKey, sourceRef: id };
    if (kind === "event.error") {
      const e = this.sql
        .prepare("SELECT * FROM events WHERE event_id=?")
        .get(id)!;
      const metadata = redactValue(
        JSON.parse(String(e.payload_json)),
      ) as Record<string, unknown>;
      return {
        ...base,
        runId: e.run_id as string | null,
        taskId: e.task_id as string | null,
        dispatchId: e.dispatch_id as string | null,
        sessionId: e.session_id as string | null,
        workspace: e.task_id
          ? this.db.getTask(String(e.task_id))?.workspace
          : null,
        title: String(e.event_type),
        content: JSON.stringify(metadata),
        metadata,
        createdAt: String(e.created_at),
      };
    }
    const approval =
      kind === "approval.decided" || kind === "plan.frozen"
        ? this.db.getApproval(id)
        : null;
    const execution =
      kind === "execution.result" ? this.db.getExecution(id) : null;
    const task = this.db.getTask(approval?.taskId ?? execution?.taskId ?? id)!;
    const common = {
      ...base,
      runId: task.runId,
      taskId: task.taskId,
      workspace: task.workspace,
    };
    if (approval) {
      if (kind === "approval.decided")
        return {
          ...common,
          title: approval.status,
          content: approval.comment ?? approval.status,
          createdAt: approval.decidedAt!,
          metadata: { decidedBy: approval.decidedBy },
        };
      const locator = this.db.getArtifact(approval.artifactId)?.locator;
      return {
        ...common,
        title: "Plan v" + approval.planVersion,
        content: locator ? this.readArtifact(locator, 65536) : "",
        artifactLocator: locator,
        createdAt: approval.createdAt,
      };
    }
    if (execution) {
      const dir = path.join(
        this.zimoHome,
        "artifacts",
        task.runId,
        task.taskId,
        id,
      );
      const locator =
        (execution.outputArtifactId &&
          this.db.getArtifact(execution.outputArtifactId)?.locator) ||
        path.join(dir, "output.txt");
      const finished = this.sql
        .prepare(
          "SELECT payload_json FROM events WHERE dispatch_id=? AND event_type='worker.finished' ORDER BY seq DESC LIMIT 1",
        )
        .get(id);
      const stderr = this.readArtifact(path.join(dir, "stderr.log"), 8192);
      return {
        ...common,
        dispatchId: id,
        sessionId: execution.sessionId,
        worker: execution.worker,
        role: execution.role,
        title: execution.worker + " " + execution.status,
        content:
          this.readArtifact(locator, 65536) || execution.errorMessage || stderr,
        artifactLocator: locator,
        metadata: {
          ...JSON.parse(String(finished?.payload_json ?? "{}")),
          status: execution.status,
          stderr,
        },
        createdAt: execution.endedAt ?? execution.startedAt,
      };
    }
    return {
      ...common,
      title: task.goal.slice(0, 256),
      content: task.goal,
      metadata: { constraints: task.constraints, acceptance: task.acceptance },
      createdAt: task.createdAt,
    };
  }

  backfillFromLegacyTables(p: MemoryBackfillParams): MemoryBackfillResult {
    const start = Date.now();
    const result: MemoryBackfillResult = {
      dryRun: p.dryRun,
      scanned: 0,
      inserted: 0,
      skipped: 0,
      byKind: {},
      durationMs: 0,
    };
    const exists = this.sql.prepare(
      "SELECT 1 FROM memory_entries WHERE idempotency_key=?",
    );
    const sources = [
      ["task.created", "tasks", "task_id", "1"],
      ["plan.frozen", "approvals", "approval_id", "1"],
      [
        "approval.decided",
        "approvals",
        "approval_id",
        "decided_at IS NOT NULL",
      ],
      [
        "execution.result",
        "executions",
        "dispatch_id",
        "status IN ('SUCCEEDED','FAILED','CANCELLED','UNKNOWN')",
      ],
      [
        "event.error",
        "events",
        "event_id",
        "event_type='error' OR (event_type='permission.decided' AND status='DENIED')",
      ],
    ] as const;
    const limit = p.limit ?? Infinity;
    for (const [kind, table, column, condition] of sources) {
      const select = this.sql.prepare(
        `SELECT rowid AS cursor,${column} AS id FROM ${table} WHERE rowid>? AND (${condition}) ORDER BY rowid LIMIT ?`,
      );
      let cursor = 0;
      while (result.scanned < limit) {
        const batch = select.all(cursor, Math.min(200, limit - result.scanned));
        if (!batch.length) break;
        cursor = Number(batch.at(-1)!.cursor);
        const pending = batch.flatMap((row) => {
          const id = String(row.id);
          const key =
            "l2:" + (kind === "event.error" ? "event" : kind) + ":" + id;
          return exists.get(key) ? [] : [{ id, key }];
        });
        const inserted = p.dryRun
          ? pending.length
          : this.db.transaction(() => {
              let count = 0;
              for (const { id, key } of pending) {
                if (this.appendEntry(this.legacyEntry(kind, id, key)).inserted)
                  count++;
              }
              return count;
            });
        result.scanned += batch.length;
        result.inserted += inserted;
        result.skipped += batch.length - inserted;
        if (inserted)
          result.byKind[kind] = (result.byKind[kind] ?? 0) + inserted;
      }
    }
    result.durationMs = Date.now() - start;
    return result;
  }

  stats(): MemoryStatsResult {
    const count = (table: string) =>
      Number(this.sql.prepare("SELECT count(*) n FROM " + table).get()!.n);
    const group = (table: string, field: string) =>
      Object.fromEntries(
        this.sql
          .prepare(
            `SELECT ${field} k,count(*) n FROM ${table} GROUP BY ${field}`,
          )
          .all()
          .map((r) => [String(r.k), Number(r.n)]),
      );
    const times = this.sql
      .prepare(
        "SELECT min(created_at) oldest,max(created_at) newest FROM memory_entries",
      )
      .get()!;
    const file = this.db.getDbPath();
    return {
      fts5Available: this.fts5Available,
      fts5TrigramAvailable: this.fts5TrigramAvailable,
      dbSizeBytes: file === ":memory:" ? null : fs.statSync(file).size,
      l2Total: count("memory_entries"),
      l2ByKind: group("memory_entries", "kind"),
      l1Total: count("memory_notes"),
      l1ByCategory: group("memory_notes", "category"),
      l1ByStatus: group("memory_notes", "status"),
      l0ProfileCount: count("memory_profiles"),
      l0BriefCount: count("memory_brief_cache"),
      oldestEntryAt: times.oldest as string | null,
      newestEntryAt: times.newest as string | null,
    };
  }
}

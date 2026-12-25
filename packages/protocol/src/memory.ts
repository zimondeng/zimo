import { z } from "zod";
import { SchemaVersionSchema } from "./constants.js";
import { WorkerNameSchema, WorkerRoleSchema } from "./enums.js";

const id = z.string().min(1);
const nullable = z.string().nullable();
const count = z.number().int().nonnegative();
const counts = z.record(z.string(), z.number());
const limit = z.number().int().min(1).max(100).default(20);
const title = id.max(256);
const base = { schemaVersion: SchemaVersionSchema };
const context = {
  runId: id.optional(),
  taskId: id.optional(),
  workspace: id.optional(),
};
const action = z.enum(["list", "get", "set", "delete"]);

export const MemoryLayerSchema = z.enum(["l2", "l1", "l0"]);
export type MemoryLayer = z.infer<typeof MemoryLayerSchema>;
export const MemoryEntryKindSchema = z.enum([
  "task.created",
  "plan.frozen",
  "approval.decided",
  "dispatch.prompt",
  "worker.message",
  "execution.result",
  "event.error",
  "manual.note",
]);
export type MemoryEntryKind = z.infer<typeof MemoryEntryKindSchema>;
export const MemoryScopeTypeSchema = z.enum([
  "global",
  "workspace",
  "run",
  "task",
]);
export type MemoryScopeType = z.infer<typeof MemoryScopeTypeSchema>;
export const MemoryNoteCategorySchema = z.enum([
  "decision",
  "rule",
  "pitfall",
  "fact",
  "open_question",
  "summary",
]);
export type MemoryNoteCategory = z.infer<typeof MemoryNoteCategorySchema>;
export const MemoryNoteStatusSchema = z.enum([
  "active",
  "superseded",
  "archived",
]);
export type MemoryNoteStatus = z.infer<typeof MemoryNoteStatusSchema>;

export const MemoryEntryRecordSchema = z.object({
  entryId: id,
  seq: z.number().int().positive(),
  idempotencyKey: id,
  sourceRef: nullable,
  runId: nullable,
  taskId: nullable,
  dispatchId: nullable,
  sessionId: nullable,
  worker: WorkerNameSchema.nullable(),
  role: WorkerRoleSchema.nullable(),
  kind: MemoryEntryKindSchema,
  workspace: nullable,
  title: z.string(),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export type MemoryEntryRecord = z.infer<typeof MemoryEntryRecordSchema>;

export const MemoryNoteRecordSchema = z.object({
  noteId: id,
  slug: id,
  scopeType: MemoryScopeTypeSchema,
  scopeId: z.string(),
  category: MemoryNoteCategorySchema,
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  sourceEntryIds: z.array(id).min(1),
  runId: nullable,
  taskId: nullable,
  status: MemoryNoteStatusSchema,
  supersededBy: nullable,
  confidence: z.number().nullable(),
  createdBy: id,
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryNoteRecord = z.infer<typeof MemoryNoteRecordSchema>;

export const MemoryProfileRecordSchema = z.object({
  scope: id,
  key: id,
  value: z.string(),
  sourceEntryIds: z.array(id),
  expiresAt: nullable,
  updatedBy: id,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryProfileRecord = z.infer<typeof MemoryProfileRecordSchema>;

export const MemorySearchHitSchema = z.object({
  layer: z.enum(["l1", "l2"]),
  id,
  seq: z.number().int().nullish(),
  title: z.string(),
  snippet: z.string(),
  score: z.number(),
  matchSource: z.enum(["fts_u61", "fts_tri", "like"]),
  kind: nullable.optional(),
  category: nullable.optional(),
  scopeType: nullable.optional(),
  scopeId: nullable.optional(),
  workspace: nullable.optional(),
  runId: nullable.optional(),
  taskId: nullable.optional(),
  worker: nullable.optional(),
  sourceEntryIds: z.array(id).optional(),
  createdAt: z.string(),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;

export const MemorySearchParamsSchema = z.object({
  ...base,
  ...context,
  query: z.string().max(500),
  layer: z.enum(["all", "l1", "l2"]).default("all"),
  worker: WorkerNameSchema.optional(),
  kinds: z.array(MemoryEntryKindSchema).optional(),
  categories: z.array(MemoryNoteCategorySchema).optional(),
  status: MemoryNoteStatusSchema.default("active"),
  since: z.string().optional(),
  limit,
});
export type MemorySearchParams = z.infer<typeof MemorySearchParamsSchema>;
export const MemorySearchResultSchema = z.object({
  query: z.string(),
  engine: z.enum(["fts5_dual", "fts5_u61", "like"]),
  totalMatched: count,
  hits: z.array(MemorySearchHitSchema),
});
export type MemorySearchResult = z.infer<typeof MemorySearchResultSchema>;

export const MemoryReadParamsSchema = z.object({
  ...base,
  ...context,
  entryId: id.optional(),
  entryIds: z.array(id).optional(),
  dispatchId: id.optional(),
  sessionId: id.optional(),
  worker: WorkerNameSchema.optional(),
  kind: MemoryEntryKindSchema.optional(),
  fromSeq: z.number().int().positive().optional(),
  toSeq: z.number().int().positive().optional(),
  order: z.enum(["asc", "desc"]).optional(),
  limit,
  maxChars: z.number().int().min(256).max(131072).default(32768),
});
export type MemoryReadParams = z.infer<typeof MemoryReadParamsSchema>;
export const MemoryReadResultSchema = z.object({
  entries: z.array(MemoryEntryRecordSchema),
  totalMatched: count,
  truncated: z.boolean(),
  nextFromSeq: z.number().int().nullable(),
});
export type MemoryReadResult = z.infer<typeof MemoryReadResultSchema>;

export const MemoryGetBriefParamsSchema = z.object({
  includeRecentEntries: z.boolean().default(true).optional(),
  ...base,
  scopeType: MemoryScopeTypeSchema.default("global"),
  scopeId: z.string().optional(),
  maxChars: z.number().int().min(256).max(16384).default(4000),
  forceRefresh: z.boolean().optional(),
  includeGlobalRules: z.boolean().default(true),
});
export type MemoryGetBriefParams = z.infer<typeof MemoryGetBriefParamsSchema>;
export const MemoryGetBriefResultSchema = z.object({
  scopeKey: id,
  contentMd: z.string(),
  watermark: z.string(),
  cacheHit: z.boolean(),
  profileCount: count,
  noteCount: count,
  entryCount: count,
  truncated: z.boolean(),
  updatedAt: z.string(),
});
export type MemoryGetBriefResult = z.infer<typeof MemoryGetBriefResultSchema>;

export const MemoryUpsertNoteParamsSchema = z
  .object({
    ...base,
    noteId: id.optional(),
    slug: id.max(128),
    scopeType: MemoryScopeTypeSchema,
    scopeId: z.string().optional(),
    category: MemoryNoteCategorySchema,
    title,
    body: id.max(16384),
    tags: z.array(id.max(64)).max(32).default([]),
    sourceEntryIds: z.array(id).max(64).optional(),
    manualSource: z
      .object({ title, content: id.max(65536), ...context })
      .optional(),
    runId: id.optional(),
    taskId: id.optional(),
    status: MemoryNoteStatusSchema.default("active"),
    supersededBy: id.optional(),
    confidence: z.number().min(0).max(1).optional(),
    createdBy: id.default("cli-user"),
  })
  .refine(
    (v) => (v.sourceEntryIds?.length ?? 0) > 0 || Boolean(v.manualSource),
    {
      message: "Provide at least one sourceEntryId or a manualSource",
    },
  );
export type MemoryUpsertNoteParams = z.infer<
  typeof MemoryUpsertNoteParamsSchema
>;
export const MemoryUpsertNoteResultSchema = z.object({
  created: z.boolean(),
  note: MemoryNoteRecordSchema,
});
export type MemoryUpsertNoteResult = z.infer<
  typeof MemoryUpsertNoteResultSchema
>;

export const MemoryProfileParamsSchema = z.object({
  ...base,
  action,
  scope: id.optional(),
  key: id.optional(),
  value: z.string().max(4096).optional(),
  sourceEntryIds: z.array(id).max(32).optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullish(),
  includeExpired: z.boolean().optional(),
  updatedBy: id.optional(),
});
export type MemoryProfileParams = z.infer<typeof MemoryProfileParamsSchema>;
export const MemoryProfileResultSchema = z.object({
  action,
  profile: MemoryProfileRecordSchema.nullable(),
  profiles: z.array(MemoryProfileRecordSchema),
  deleted: z.boolean(),
});
export type MemoryProfileResult = z.infer<typeof MemoryProfileResultSchema>;

const sqlValue = z.union([z.string(), z.number().finite(), z.null()]);
export const MemoryQuerySqlParamsSchema = z.object({
  ...base,
  sql: id.max(4096),
  params: z.array(sqlValue).max(32).default([]),
  maxRows: z.number().int().min(1).max(500).default(100),
  timeoutMs: z.number().int().min(100).max(30000).default(5000),
});
export type MemoryQuerySqlParams = z.infer<typeof MemoryQuerySqlParamsSchema>;
export const MemoryQuerySqlResultSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), sqlValue.or(z.boolean()))),
  rowCount: count,
  truncated: z.boolean(),
  truncationReason: z.enum(["max_rows", "max_bytes"]).nullable(),
  durationMs: count,
});
export type MemoryQuerySqlResult = z.infer<typeof MemoryQuerySqlResultSchema>;

export const MemoryBackfillParamsSchema = z.object({
  ...base,
  dryRun: z.boolean().default(false),
  limit: z.number().int().min(1).max(50000).optional(),
});
export type MemoryBackfillParams = z.infer<typeof MemoryBackfillParamsSchema>;
export const MemoryBackfillResultSchema = z.object({
  dryRun: z.boolean(),
  scanned: count,
  inserted: count,
  skipped: count,
  byKind: counts,
  durationMs: count,
});
export type MemoryBackfillResult = z.infer<typeof MemoryBackfillResultSchema>;

export const MemoryStatsParamsSchema = z.object(base);
export type MemoryStatsParams = z.infer<typeof MemoryStatsParamsSchema>;
export const MemoryStatsResultSchema = z.object({
  fts5Available: z.boolean(),
  fts5TrigramAvailable: z.boolean(),
  dbSizeBytes: count.nullable(),
  l2Total: count,
  l2ByKind: counts,
  l1Total: count,
  l1ByCategory: counts,
  l1ByStatus: counts,
  l0ProfileCount: count,
  l0BriefCount: count,
  oldestEntryAt: nullable,
  newestEntryAt: nullable,
});
export type MemoryStatsResult = z.infer<typeof MemoryStatsResultSchema>;

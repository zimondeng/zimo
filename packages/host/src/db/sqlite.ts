import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  UsageSchema,
  type AcceptanceCheck,
  type ApprovalRecord,
  type ApprovalStatus,
  type ArtifactKind,
  type ArtifactRef,
  type ExecutionMode,
  type ExecutionStatus,
  type ExecutionSummary,
  type RunStatus,
  type SessionStatus,
  type TaskBudget,
  type TaskRecord,
  type TaskStatus,
  type TraceEventSource,
  type TraceEventType,
  type Usage,
  type WorkerName,
  type WorkerRole,
  type WorkerTransport,
} from "@zimo/protocol";
import { initializeHostSchema } from "./schema.js";

export interface RunRecord {
  runId: string;
  goal: string;
  workspace: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  workspace: string | null;
  role: WorkerRole | null;
  mode: ExecutionMode | null;
  model: string | null;
  transport: WorkerTransport | null;
  memoryWatermark: string | null;
  lastUsedAt: string | null;
  reuseCount: number;
  lastUsageSnapshotJson: string | null;
  sessionId: string;
  taskId: string;
  worker: WorkerName;
  nativeSessionId: string | null;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionRecord extends ExecutionSummary {
  transport: WorkerTransport;
  hostPid?: number | null;
}

export interface ExecutionTelemetryRow {
  dispatchId: string;
  taskId: string;
  runId: string;
  worker: WorkerName;
  transport: WorkerTransport;
  role: WorkerRole;
  status: ExecutionStatus;
  nativeSessionId: string | null;
  model: string | null;
  durationMs: number | null;
  startedAt: string;
  endedAt: string | null;
  usage: Usage | null;
}

const SQLITE_BUSY_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const rec = err as { code?: unknown; errcode?: unknown; message?: unknown };
  const msg = typeof rec.message === "string" ? rec.message : String(err);
  return (
    rec.code === "SQLITE_BUSY" ||
    rec.errcode === 5 ||
    /SQLITE_BUSY|database is locked|database table is locked/i.test(msg)
  );
}

export function withSqliteBusyRetry<T>(fn: () => T, maxAttempts = 6): T {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      attempt += 1;
      if (!isSqliteBusyError(err) || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(150, 25 * attempt);
      Atomics.wait(SQLITE_BUSY_SLEEP_BUFFER, 0, 0, delayMs);
    }
  }
}

export interface StoredEventRecord {
  seq: number;
  eventId: string;
  runId: string | null;
  taskId: string | null;
  dispatchId: string | null;
  sessionId: string | null;
  eventType: TraceEventType;
  source: TraceEventSource;
  status: string | null;
  durationMs: number | null;
  payloadJson: string;
  createdAt: string;
}

export interface InsertEventInput {
  eventId: string;
  runId: string | null;
  taskId: string | null;
  dispatchId: string | null;
  sessionId: string | null;
  eventType: TraceEventType;
  source: TraceEventSource;
  status: string | null;
  durationMs: number | null;
  payloadJson: string;
  createdAt: string;
}

type ActiveWorkspaceWrite = {
  taskId: string;
  dispatchId: string;
  worker: string;
  workspace: string;
};

type RawRow = Record<string, unknown>;

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`Expected string for column ${field}`);
  }
  return value;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown, field: string): number {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  throw new Error(`Expected number for column ${field}`);
}

function asNullableNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return null;
}

function parseStringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function parseUsageJson(raw: string | null): Usage | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = UsageSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function mapRunRow(row: RawRow): RunRecord {
  return {
    runId: asString(row.run_id, "run_id"),
    goal: asString(row.goal, "goal"),
    workspace: asString(row.workspace, "workspace"),
    status: asString(row.status, "status") as RunStatus,
    createdAt: asString(row.created_at, "created_at"),
    updatedAt: asString(row.updated_at, "updated_at"),
  };
}

function parseTaskBudget(raw: string | null): TaskBudget | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as TaskBudget)
      : null;
  } catch {
    return null;
  }
}

function mapTaskRow(row: RawRow): TaskRecord {
  const originalPrompt = asNullableString(row.original_prompt);
  return {
    taskId: asString(row.task_id, "task_id"),
    runId: asString(row.run_id, "run_id"),
    parentTaskId: asNullableString(row.parent_task_id),
    goal: asString(row.goal, "goal"),
    ...(originalPrompt !== null ? { originalPrompt } : { originalPrompt: null }),
    constraints: parseStringArray(
      asString(row.constraints_json, "constraints_json"),
    ),
    acceptance: parseStringArray(
      asString(row.acceptance_json, "acceptance_json"),
    ),
    workspace: asString(row.workspace, "workspace"),
    planVersion: asNumber(row.plan_version, "plan_version"),
    status: asString(row.status, "status") as TaskStatus,
    version: asNumber(row.version, "version"),
    budget: parseTaskBudget(asNullableString(row.budget_json)),
    stopReason: asNullableString(row.stop_reason),
    createdAt: asString(row.created_at, "created_at"),
    updatedAt: asString(row.updated_at, "updated_at"),
  };
}

function mapAcceptanceRow(row: RawRow): AcceptanceCheck {
  return {
    criterion: asString(row.criterion, "criterion"),
    passed: asNumber(row.passed, "passed") !== 0,
    evidenceArtifactId: asNullableString(row.evidence_artifact_id),
    evidenceSummary: asNullableString(row.evidence_summary),
    verifiedBy: asString(row.verified_by, "verified_by"),
    dispatchId: asNullableString(row.dispatch_id),
    planVersion: asNumber(row.plan_version, "plan_version"),
    writeDispatchId: asNullableString(row.write_dispatch_id),
    recordedAt: asString(row.recorded_at, "recorded_at"),
  };
}

function mapSessionRow(row: RawRow): SessionRecord {
  return {
    sessionId: asString(row.session_id, "session_id"),
    taskId: asString(row.task_id, "task_id"),
    worker: asString(row.worker, "worker") as WorkerName,
    nativeSessionId: asNullableString(row.native_session_id),
    workspace: asNullableString(row.workspace),
    role: asNullableString(row.role) as WorkerRole | null,
    mode: asNullableString(row.mode) as ExecutionMode | null,
    model: asNullableString(row.model),
    transport: asNullableString(row.transport) as WorkerTransport | null,
    memoryWatermark: asNullableString(row.memory_watermark),
    lastUsedAt: asNullableString(row.last_used_at),
    reuseCount: Number(row.reuse_count),
    lastUsageSnapshotJson: asNullableString(row.last_usage_snapshot_json),
    status: asString(row.status, "status") as SessionStatus,
    createdAt: asString(row.created_at, "created_at"),
    updatedAt: asString(row.updated_at, "updated_at"),
  };
}

function mapArtifactRow(row: RawRow): ArtifactRef {
  return {
    artifactId: asString(row.artifact_id, "artifact_id"),
    runId: asString(row.run_id, "run_id"),
    taskId: asString(row.task_id, "task_id"),
    kind: asString(row.kind, "kind") as ArtifactKind,
    version: asNumber(row.version, "version"),
    locator: asString(row.locator, "locator"),
    sha256: asString(row.sha256, "sha256"),
    producer: asString(row.producer, "producer"),
    sizeBytes: asNumber(row.size_bytes, "size_bytes"),
    createdAt: asString(row.created_at, "created_at"),
  };
}

function mapApprovalRow(row: RawRow): ApprovalRecord {
  return {
    approvalId: asString(row.approval_id, "approval_id"),
    taskId: asString(row.task_id, "task_id"),
    planVersion: asNumber(row.plan_version, "plan_version"),
    artifactId: asString(row.artifact_id, "artifact_id"),
    action: asString(row.action, "action"),
    status: asString(row.status, "status") as ApprovalStatus,
    decidedBy: asNullableString(row.decided_by),
    comment: asNullableString(row.comment),
    expiresAt: asNullableString(row.expires_at),
    createdAt: asString(row.created_at, "created_at"),
    decidedAt: asNullableString(row.decided_at),
  };
}

function mapExecutionRow(row: RawRow): ExecutionRecord {
  return {
    dispatchId: asString(row.dispatch_id, "dispatch_id"),
    taskId: asString(row.task_id, "task_id"),
    sessionId: asNullableString(row.session_id),
    sessionReused: row.session_reused == null ? undefined : Boolean(row.session_reused),
    sessionReuseReason: asNullableString(row.session_reuse_reason) ?? undefined,
    attempt: asNumber(row.attempt, "attempt"),
    worker: asString(row.worker, "worker") as WorkerName,
    transport: asString(row.transport, "transport") as WorkerTransport,
    role: asString(row.role, "role") as WorkerRole,
    mode: asString(row.mode, "mode") as ExecutionMode,
    planVersion: asNullableNumber(row.plan_version),
    approvalId: asNullableString(row.approval_id),
    idempotencyKey: asString(row.idempotency_key, "idempotency_key"),
    pid: asNullableNumber(row.pid),
    hostPid: asNullableNumber(row.host_pid),
    status: asString(row.status, "status") as ExecutionStatus,
    exitCode: asNullableNumber(row.exit_code),
    outcome: asNullableString(row.outcome),
    outputArtifactId: asNullableString(row.output_artifact_id),
    usage: parseUsageJson(asNullableString(row.usage_json)),
    errorMessage: asNullableString(row.error_message),
    startedAt: asString(row.started_at, "started_at"),
    endedAt: asNullableString(row.ended_at),
  };
}

function mapEventRow(row: RawRow): StoredEventRecord {
  return {
    seq: asNumber(row.seq, "seq"),
    eventId: asString(row.event_id, "event_id"),
    runId: asNullableString(row.run_id),
    taskId: asNullableString(row.task_id),
    dispatchId: asNullableString(row.dispatch_id),
    sessionId: asNullableString(row.session_id),
    eventType: asString(row.event_type, "event_type") as TraceEventType,
    source: asString(row.source, "source") as TraceEventSource,
    status: asNullableString(row.status),
    durationMs: asNullableNumber(row.duration_ms),
    payloadJson: asString(row.payload_json, "payload_json"),
    createdAt: asString(row.created_at, "created_at"),
  };
}

export function toExecutionSummary(record: ExecutionRecord): ExecutionSummary {
  return {
    dispatchId: record.dispatchId,
    taskId: record.taskId,
    sessionId: record.sessionId,
    sessionReused: record.sessionReused,
    sessionReuseReason: record.sessionReuseReason,
    attempt: record.attempt,
    worker: record.worker,
    role: record.role,
    mode: record.mode,
    planVersion: record.planVersion,
    approvalId: record.approvalId,
    idempotencyKey: record.idempotencyKey,
    pid: record.pid,
    status: record.status,
    exitCode: record.exitCode,
    outcome: record.outcome,
    outputArtifactId: record.outputArtifactId,
    usage: record.usage,
    errorMessage: record.errorMessage,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
  };
}

export class HostDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private transactionDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 15_000,
    });
    initializeHostSchema(this.db);
  }

  getDbPath(): string {
    return this.dbPath;
  }

  get raw(): DatabaseSync {
    return this.db;
  }

  transaction<T>(fn: () => T): T {
    const isOuter = this.transactionDepth === 0;
    if (isOuter) {
      return withSqliteBusyRetry(() => {
        let begun = false;
        this.db.exec("BEGIN IMMEDIATE");
        begun = true;
        this.transactionDepth += 1;
        try {
          const result = fn();
          this.transactionDepth -= 1;
          this.db.exec("COMMIT");
          return result;
        } catch (err) {
          this.transactionDepth -= 1;
          if (begun) {
            try {
              this.db.exec("ROLLBACK");
            } catch {
              // Ignore rollback failure when transaction already ended
            }
          }
          throw err;
        }
      });
    }

    const savepoint = `sp_${this.transactionDepth}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.transactionDepth -= 1;
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      this.transactionDepth -= 1;
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Ignore rollback failure when savepoint already ended
      }
      throw err;
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  // ---- Runs ----

  insertRun(run: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs (run_id, goal, workspace, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.runId,
        run.goal,
        run.workspace,
        run.status,
        run.createdAt,
        run.updatedAt,
      );
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE run_id = ?")
      .get(runId) as RawRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  updateRunStatus(runId: string, status: RunStatus, updatedAt: string): void {
    this.db
      .prepare("UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ?")
      .run(status, updatedAt, runId);
  }

  // ---- Tasks ----

  insertTask(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
           task_id, run_id, parent_task_id, goal, original_prompt, constraints_json, acceptance_json,
           workspace, plan_version, status, version, budget_json, stop_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.taskId,
        task.runId,
        task.parentTaskId,
        task.goal,
        task.originalPrompt ?? null,
        JSON.stringify(task.constraints),
        JSON.stringify(task.acceptance),
        task.workspace,
        task.planVersion,
        task.status,
        task.version,
        task.budget ? JSON.stringify(task.budget) : null,
        task.stopReason ?? null,
        task.createdAt,
        task.updatedAt,
      );
  }

  updateTaskStopReason(taskId: string, stopReason: string | null, updatedAt: string): void {
    this.db
      .prepare(`UPDATE tasks SET stop_reason = ?, updated_at = ? WHERE task_id = ?`)
      .run(stopReason, updatedAt, taskId);
  }

  insertAcceptanceCheck(taskId: string, check: AcceptanceCheck): void {
    this.db
      .prepare(
        `INSERT INTO task_acceptance (
           task_id, criterion, passed, evidence_artifact_id, evidence_summary,
           verified_by, dispatch_id, plan_version, write_dispatch_id, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        check.criterion,
        check.passed ? 1 : 0,
        check.evidenceArtifactId ?? null,
        check.evidenceSummary ?? null,
        check.verifiedBy,
        check.dispatchId ?? null,
        check.planVersion,
        check.writeDispatchId ?? null,
        check.recordedAt,
      );
  }

  listAcceptanceChecks(taskId: string): AcceptanceCheck[] {
    const rows = this.db
      .prepare(`SELECT * FROM task_acceptance WHERE task_id = ? ORDER BY id ASC`)
      .all(taskId) as RawRow[];
    return rows.map(mapAcceptanceRow);
  }

  getTaskLatestWriteDispatchId(taskId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT dispatch_id FROM executions
         WHERE task_id = ? AND mode = 'workspace-write'
         ORDER BY attempt DESC LIMIT 1`,
      )
      .get(taskId) as RawRow | undefined;
    return row ? asNullableString(row.dispatch_id) : null;
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE task_id = ?")
      .get(taskId) as RawRow | undefined;
    return row ? mapTaskRow(row) : null;
  }

  listTasks(options?: { runId?: string; limit?: number }): TaskRecord[] {
    const limit = options?.limit ?? 100;
    if (options?.runId) {
      const rows = this.db
        .prepare(
          "SELECT * FROM tasks WHERE run_id = ? ORDER BY created_at ASC LIMIT ?",
        )
        .all(options.runId, limit) as RawRow[];
      return rows.map(mapTaskRow);
    }
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit) as RawRow[];
    return rows.map(mapTaskRow);
  }

  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    updatedAt: string,
    expectedVersion?: number,
  ): TaskRecord {
    const result =
      expectedVersion !== undefined
        ? this.db
            .prepare(
              `UPDATE tasks
               SET status = ?, version = version + 1, updated_at = ?
               WHERE task_id = ? AND version = ?`,
            )
            .run(status, updatedAt, taskId, expectedVersion)
        : this.db
            .prepare(
              `UPDATE tasks
               SET status = ?, version = version + 1, updated_at = ?
               WHERE task_id = ?`,
            )
            .run(status, updatedAt, taskId);

    if (Number(result.changes) === 0) {
      throw new Error(
        `Optimistic lock or missing task while updating status for ${taskId}`,
      );
    }
    const updated = this.getTask(taskId);
    if (!updated) {
      throw new Error(`Task ${taskId} disappeared after update`);
    }
    return updated;
  }

  updateTaskPlanVersionAndStatus(
    taskId: string,
    planVersion: number,
    status: TaskStatus,
    updatedAt: string,
    expectedVersion?: number,
  ): TaskRecord {
    const result =
      expectedVersion !== undefined
        ? this.db
            .prepare(
              `UPDATE tasks
               SET plan_version = ?, status = ?, version = version + 1, updated_at = ?
               WHERE task_id = ? AND version = ?`,
            )
            .run(planVersion, status, updatedAt, taskId, expectedVersion)
        : this.db
            .prepare(
              `UPDATE tasks
               SET plan_version = ?, status = ?, version = version + 1, updated_at = ?
               WHERE task_id = ?`,
            )
            .run(planVersion, status, updatedAt, taskId);

    if (Number(result.changes) === 0) {
      throw new Error(
        `Optimistic lock or missing task while updating plan version for ${taskId}`,
      );
    }
    const updated = this.getTask(taskId);
    if (!updated) {
      throw new Error(`Task ${taskId} disappeared after update`);
    }
    return updated;
  }

  // ---- Sessions ----

  insertSession(session: Partial<SessionRecord> & Pick<SessionRecord, "sessionId" | "taskId" | "worker" | "nativeSessionId" | "status" | "createdAt" | "updatedAt">): void {
    this.db
      .prepare(
        `INSERT INTO sessions (
           session_id, task_id, worker, native_session_id, status, created_at, updated_at,
           workspace, role, mode, model, transport, memory_watermark, last_used_at, reuse_count, last_usage_snapshot_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.sessionId,
        session.taskId,
        session.worker,
        session.nativeSessionId,
        session.status,
        session.createdAt,
        session.updatedAt,
        session.workspace ?? null, session.role ?? null, session.mode ?? null,
        session.model ?? null, session.transport ?? null, session.memoryWatermark ?? null,
        session.lastUsedAt ?? null, session.reuseCount ?? 0, session.lastUsageSnapshotJson ?? null,
      );
  }

  listSessionsByTask(taskId: string): SessionRecord[] {
    return this.db.prepare("SELECT * FROM sessions WHERE task_id=? ORDER BY last_used_at DESC, rowid DESC")
      .all(taskId).map(mapSessionRow);
  }

  linkSession(dispatchId: string, sessionId: string, reused: boolean, reason: string) {
    this.db.prepare("UPDATE executions SET session_id=?, session_reused=?, session_reuse_reason=? WHERE dispatch_id=?")
      .run(sessionId, Number(reused), reason, dispatchId);
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as RawRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  updateSession(
    sessionId: string,
    updates: Partial<Pick<SessionRecord, "nativeSessionId" | "status" | "model" | "transport" | "memoryWatermark" | "lastUsedAt" | "reuseCount" | "lastUsageSnapshotJson">>,
    updatedAt: string,
  ): void {
    const existing = this.getSession(sessionId);
    if (!existing) {
      return;
    }
    const nativeSessionId =
      updates.nativeSessionId !== undefined
        ? updates.nativeSessionId
        : existing.nativeSessionId;
    const status = updates.status ?? existing.status;
    this.db
      .prepare(
        `UPDATE sessions
         SET native_session_id = ?, status = ?, updated_at = ?, model=?, transport=?,
             memory_watermark=?, last_used_at=?, reuse_count=?, last_usage_snapshot_json=?
         WHERE session_id = ?`,
      )
      .run(nativeSessionId, status, updatedAt, updates.model ?? existing.model,
        updates.transport ?? existing.transport, updates.memoryWatermark ?? existing.memoryWatermark,
        updates.lastUsedAt ?? existing.lastUsedAt, updates.reuseCount ?? existing.reuseCount,
        updates.lastUsageSnapshotJson === undefined ? existing.lastUsageSnapshotJson : updates.lastUsageSnapshotJson,
        sessionId);
  }

  // ---- Artifacts ----

  insertArtifact(artifact: ArtifactRef): void {
    this.db
      .prepare(
        `INSERT INTO artifacts (
           artifact_id, run_id, task_id, kind, version, locator, sha256, producer, size_bytes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifact.artifactId,
        artifact.runId,
        artifact.taskId,
        artifact.kind,
        artifact.version,
        artifact.locator,
        artifact.sha256,
        artifact.producer,
        artifact.sizeBytes,
        artifact.createdAt,
      );
  }

  getArtifact(artifactId: string): ArtifactRef | null {
    const row = this.db
      .prepare("SELECT * FROM artifacts WHERE artifact_id = ?")
      .get(artifactId) as RawRow | undefined;
    return row ? mapArtifactRow(row) : null;
  }

  listArtifactsByTask(taskId: string): ArtifactRef[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC, artifact_id ASC",
      )
      .all(taskId) as RawRow[];
    return rows.map(mapArtifactRow);
  }

  // ---- Approvals ----

  insertApproval(approval: ApprovalRecord): void {
    this.db
      .prepare(
        `INSERT INTO approvals (
           approval_id, task_id, plan_version, artifact_id, action, status,
           decided_by, comment, expires_at, created_at, decided_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.approvalId,
        approval.taskId,
        approval.planVersion,
        approval.artifactId,
        approval.action,
        approval.status,
        approval.decidedBy,
        approval.comment,
        approval.expiresAt,
        approval.createdAt,
        approval.decidedAt,
      );
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE approval_id = ?")
      .get(approvalId) as RawRow | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  listApprovalsByTask(taskId: string): ApprovalRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM approvals WHERE task_id = ? ORDER BY plan_version ASC, created_at ASC",
      )
      .all(taskId) as RawRow[];
    return rows.map(mapApprovalRow);
  }

  getLatestApprovalByTask(taskId: string): ApprovalRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM approvals WHERE task_id = ? ORDER BY plan_version DESC, created_at DESC LIMIT 1",
      )
      .get(taskId) as RawRow | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  updateApprovalStatus(
    approvalId: string,
    status: ApprovalStatus,
    details?: {
      decidedBy?: string | null;
      comment?: string | null;
      decidedAt?: string | null;
    },
  ): ApprovalRecord {
    const existing = this.getApproval(approvalId);
    if (!existing) {
      throw new Error(`Approval ${approvalId} not found`);
    }
    const decidedBy =
      details?.decidedBy !== undefined ? details.decidedBy : existing.decidedBy;
    const comment =
      details?.comment !== undefined ? details.comment : existing.comment;
    const decidedAt =
      details?.decidedAt !== undefined ? details.decidedAt : existing.decidedAt;

    this.db
      .prepare(
        `UPDATE approvals
         SET status = ?, decided_by = ?, comment = ?, decided_at = ?
         WHERE approval_id = ?`,
      )
      .run(status, decidedBy, comment, decidedAt, approvalId);

    const updated = this.getApproval(approvalId);
    if (!updated) {
      throw new Error(`Approval ${approvalId} disappeared after update`);
    }
    return updated;
  }

  // ---- Executions ----

  insertExecution(execution: ExecutionRecord & { workspace?: string }): void {
    this.db
      .prepare(
        `INSERT INTO executions (
           dispatch_id, task_id, session_id, attempt, worker, transport, role, mode,
           plan_version, approval_id, idempotency_key, pid, host_pid, status, exit_code, outcome,
           output_artifact_id, usage_json, error_message, started_at, ended_at, workspace
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        execution.dispatchId,
        execution.taskId,
        execution.sessionId,
        execution.attempt,
        execution.worker,
        execution.transport,
        execution.role,
        execution.mode,
        execution.planVersion,
        execution.approvalId,
        execution.idempotencyKey,
        execution.pid,
        execution.hostPid ?? null,
        execution.status,
        execution.exitCode,
        execution.outcome,
        execution.outputArtifactId,
        execution.usage ? JSON.stringify(execution.usage) : null,
        execution.errorMessage,
        execution.startedAt,
        execution.endedAt,
        execution.workspace ?? null,
      );
  }

  getExecution(dispatchId: string): ExecutionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM executions WHERE dispatch_id = ?")
      .get(dispatchId) as RawRow | undefined;
    return row ? mapExecutionRow(row) : null;
  }

  getExecutionByIdempotencyKey(idempotencyKey: string): ExecutionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM executions WHERE idempotency_key = ?")
      .get(idempotencyKey) as RawRow | undefined;
    return row ? mapExecutionRow(row) : null;
  }

  listExecutionsByTask(taskId: string): ExecutionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM executions WHERE task_id = ? ORDER BY attempt ASC, started_at ASC",
      )
      .all(taskId) as RawRow[];
    return rows.map(mapExecutionRow);
  }

  getLatestExecutionByTask(taskId: string): ExecutionRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM executions WHERE task_id = ? ORDER BY attempt DESC, started_at DESC LIMIT 1",
      )
      .get(taskId) as RawRow | undefined;
    return row ? mapExecutionRow(row) : null;
  }

  getActiveExecutionByTask(taskId: string): ExecutionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM executions
         WHERE task_id = ? AND status IN ('STARTING', 'RUNNING')
         ORDER BY attempt DESC LIMIT 1`,
      )
      .get(taskId) as RawRow | undefined;
    return row ? mapExecutionRow(row) : null;
  }

  listActiveWorkspaceWrites(): ActiveWorkspaceWrite[] {
    return this.db.prepare(
      `SELECT e.task_id AS taskId, e.dispatch_id AS dispatchId, e.worker,
              COALESCE(e.workspace, t.workspace) AS workspace
         FROM executions e JOIN tasks t ON t.task_id = e.task_id
        WHERE e.mode = 'workspace-write' AND e.status IN ('STARTING', 'RUNNING')`,
    ).all() as ActiveWorkspaceWrite[];
  }

  listInFlightExecutions(): ExecutionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM executions
         WHERE status IN ('STARTING', 'RUNNING')
         ORDER BY started_at ASC`,
      )
      .all() as RawRow[];
    return rows.map(mapExecutionRow);
  }

  getNextAttemptNumber(taskId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM executions WHERE task_id = ?",
      )
      .get(taskId) as RawRow | undefined;
    return asNumber(row?.max_attempt ?? 0, "max_attempt") + 1;
  }

  updateExecutionStarted(
    dispatchId: string,
    pid: number | null,
    status: ExecutionStatus = "RUNNING",
  ): void {
    const normalizedPid =
      typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
    this.db
      .prepare(
        `UPDATE executions
         SET pid = ?, status = ?
         WHERE dispatch_id = ? AND status IN ('QUEUED', 'STARTING', 'RUNNING')`,
      )
      .run(normalizedPid, status, dispatchId);
  }

  updateExecutionFinished(
    dispatchId: string,
    updates: {
      status: ExecutionStatus;
      transport?: WorkerTransport;
      exitCode: number | null;
      outcome: string | null;
      outputArtifactId: string | null;
      usage: Usage | null;
      errorMessage: string | null;
      endedAt: string;
    },
  ): void {
    const existing = this.getExecution(dispatchId);
    if (!existing) {
      return;
    }
    this.db
      .prepare(
        `UPDATE executions
         SET status = ?, transport = ?, exit_code = ?, outcome = ?, output_artifact_id = ?,
             usage_json = ?, error_message = ?, ended_at = ?
         WHERE dispatch_id = ?`,
      )
      .run(
        updates.status,
        updates.transport ?? existing.transport,
        updates.exitCode,
        updates.outcome,
        updates.outputArtifactId,
        updates.usage ? JSON.stringify(updates.usage) : null,
        updates.errorMessage,
        updates.endedAt,
        dispatchId,
      );
  }

  markExecutionUnknown(
    dispatchId: string,
    errorMessage: string,
    endedAt: string,
  ): void {
    this.db
      .prepare(
        `UPDATE executions
         SET status = 'UNKNOWN', error_message = ?, ended_at = ?
         WHERE dispatch_id = ? AND status IN ('STARTING', 'RUNNING')`,
      )
      .run(errorMessage, endedAt, dispatchId);
  }

  updateExecutionUsage(dispatchId: string, usage: Usage): void {
    withSqliteBusyRetry(() => {
      this.db
        .prepare("UPDATE executions SET usage_json = ? WHERE dispatch_id = ?")
        .run(JSON.stringify(usage), dispatchId);
    });
  }

  listExecutionsForUsage(filters: {
    worker?: WorkerName;
    runId?: string;
    taskId?: string;
    sinceIso?: string;
    limit?: number;
  } = {}): ExecutionTelemetryRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.worker) {
      clauses.push("e.worker = ?");
      params.push(filters.worker);
    }
    if (filters.runId) {
      clauses.push("t.run_id = ?");
      params.push(filters.runId);
    }
    if (filters.taskId) {
      clauses.push("e.task_id = ?");
      params.push(filters.taskId);
    }
    if (filters.sinceIso) {
      clauses.push("e.started_at >= ?");
      params.push(filters.sinceIso);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, filters.limit ?? 200));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT
           e.dispatch_id,
           e.task_id,
           t.run_id,
           e.worker,
           e.transport,
           e.role,
           e.status,
           s.native_session_id,
           e.usage_json,
           e.started_at,
           e.ended_at,
           finished.duration_ms AS event_duration_ms,
           finished.payload_json AS finished_payload_json
         FROM executions e
         JOIN tasks t ON t.task_id = e.task_id
         LEFT JOIN sessions s ON s.session_id = e.session_id
         LEFT JOIN events finished ON finished.seq = (
           SELECT ev.seq FROM events ev
           WHERE ev.dispatch_id = e.dispatch_id AND ev.event_type = 'worker.finished'
           ORDER BY ev.seq DESC LIMIT 1
         )
         ${whereSql}
         ORDER BY e.started_at DESC
         LIMIT ?`,
      )
      .all(...params) as RawRow[];

    return rows.map((row) => {
      const usage = parseUsageJson(asNullableString(row.usage_json));
      const startedAt = asString(row.started_at, "started_at");
      const endedAt = asNullableString(row.ended_at);
      let durationMs = asNullableNumber(row.event_duration_ms);
      if (durationMs === null && endedAt) {
        const s = Date.parse(startedAt);
        const e = Date.parse(endedAt);
        if (!Number.isNaN(s) && !Number.isNaN(e) && e >= s) {
          durationMs = e - s;
        }
      }
      let model: string | null = usage?.model ?? null;
      if (!model) {
        const payloadRaw = asNullableString(row.finished_payload_json);
        if (payloadRaw) {
          try {
            const parsed = JSON.parse(payloadRaw) as { model?: unknown };
            if (typeof parsed.model === "string" && parsed.model.trim().length > 0) {
              model = parsed.model.trim();
            }
          } catch {
            // Ignore malformed event payload.
          }
        }
      }
      return {
        dispatchId: asString(row.dispatch_id, "dispatch_id"),
        taskId: asString(row.task_id, "task_id"),
        runId: asString(row.run_id, "run_id"),
        worker: asString(row.worker, "worker") as WorkerName,
        transport: asString(row.transport, "transport") as WorkerTransport,
        role: asString(row.role, "role") as WorkerRole,
        status: asString(row.status, "status") as ExecutionStatus,
        nativeSessionId: asNullableString(row.native_session_id),
        model,
        durationMs,
        startedAt,
        endedAt,
        usage,
      };
    });
  }

  // ---- Events ----

  insertEvent(event: InsertEventInput): void {
    withSqliteBusyRetry(() => {
      this.db
        .prepare(
          `INSERT INTO events (
             event_id, run_id, task_id, dispatch_id, session_id, event_type,
             source, status, duration_ms, payload_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.eventId,
          event.runId,
          event.taskId,
          event.dispatchId,
          event.sessionId,
          event.eventType,
          event.source,
          event.status,
          event.durationMs,
          event.payloadJson,
          event.createdAt,
        );
    });
  }

  listEventsByRun(runId: string): StoredEventRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE run_id = ? ORDER BY seq ASC")
      .all(runId) as RawRow[];
    return rows.map(mapEventRow);
  }

  listEventsByTask(taskId: string): StoredEventRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY seq ASC")
      .all(taskId) as RawRow[];
    return rows.map(mapEventRow);
  }
}

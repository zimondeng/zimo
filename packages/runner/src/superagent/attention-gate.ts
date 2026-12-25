import type { TraceEvent } from "@zimo/protocol";
import type { HostRpcClient } from "../rpc/host-client.js";
import type { StoredOutboxEvent, SuperagentSessionStore } from "./session-store.js";

export type AttentionLevel = "L0" | "L1" | "L2";

export const MAX_L2_SUMMARY_CHARS = 450;

const TERMINAL_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "TIMEOUT",
  "CANCELLED",
  "UNKNOWN",
]);

export interface ActiveWorkerSnapshot {
  dispatchId: string;
  taskId: string | null;
  worker: string;
  role: string | null;
  mode: string | null;
  status: string;
  startedAt: string;
  lastActivityAt: string;
  progressChunks: number;
  progressBytes: number;
}

export interface ClassifiedAttentionEvent {
  level: AttentionLevel;
  kind: string;
  taskId: string | null;
  dispatchId: string | null;
  dedupeKey: string | null;
  summary: string;
  payload?: Record<string, unknown>;
}

/**
 * Formats an L2 human-attention notification using the pyramid rule:
 * conclusion headline -> concise key details -> concrete next action,
 * capped strictly at MAX_L2_SUMMARY_CHARS (450 chars).
 */
export function formatPyramidSummary(
  headline: string,
  details: readonly string[],
  nextAction?: string,
  maxChars = MAX_L2_SUMMARY_CHARS,
): string {
  const parts: string[] = [headline.replace(/\s+/g, " ").trim()];
  for (const d of details) {
    const cleaned = d.replace(/\s+/g, " ").trim();
    if (cleaned) {
      parts.push(cleaned);
    }
  }
  if (nextAction?.trim()) {
    parts.push(`Next: ${nextAction.replace(/\s+/g, " ").trim()}`);
  }
  const text = parts.join(" | ");
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function formatDuration(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

export function classifyHostEvent(event: TraceEvent): ClassifiedAttentionEvent {
  const payload = event.payload ?? {};
  const taskId = event.taskId ?? null;
  const dispatchId = event.dispatchId ?? null;

  if (event.eventType === "worker.progress") {
    const worker = asString(payload["worker"]) ?? "worker";
    const bytes = asNumber(payload["bytes"]) ?? asString(payload["chunk"])?.length ?? 0;
    return {
      level: "L0",
      kind: event.eventType,
      taskId,
      dispatchId,
      dedupeKey: null,
      summary: `${worker} progress (+${bytes}B)`,
      payload,
    };
  }

  if (event.eventType === "worker.started") {
    const worker = asString(payload["worker"]) ?? event.source;
    const role = asString(payload["role"]);
    const mode = asString(payload["mode"]);
    const label = [role, mode].filter(Boolean).join(", ");
    return {
      level: "L1",
      kind: event.eventType,
      taskId,
      dispatchId,
      dedupeKey: dispatchId ? `worker.started:${dispatchId}` : null,
      summary: `started ${worker}${label ? ` (${label})` : ""}`,
      payload,
    };
  }

  if (event.eventType === "approval.requested") {
    const approvalId = asString(payload["approvalId"]) ?? "unknown";
    const planVersion = asNumber(payload["planVersion"]);
    const planPath = asString(payload["planPath"]);
    const summary = formatPyramidSummary(
      `Approval required (v${planVersion ?? "?"})`,
      [
        `approvalId=${approvalId}`,
        taskId ? `task=${taskId}` : "",
        planPath ? `plan=${planPath}` : "",
      ],
      `/approve ${approvalId} or /reject ${approvalId}`,
    );
    return {
      level: "L2",
      kind: event.eventType,
      taskId,
      dispatchId,
      dedupeKey: `approval.requested:${approvalId}`,
      summary,
      payload,
    };
  }

  if (event.eventType === "worker.finished") {
    const status = (event.status ?? asString(payload["status"]) ?? "UNKNOWN").toUpperCase();
    const isTerminal = TERMINAL_STATUSES.has(status);
    const worker = asString(payload["worker"]) ?? event.source;
    const duration = formatDuration(event.durationMs);
    const errorMsg = asString(payload["errorMessage"]);
    const verification =
      payload["verification"] && typeof payload["verification"] === "object"
        ? (payload["verification"] as Record<string, unknown>)
        : null;
    const changedFiles = Array.isArray(verification?.["changedFiles"])
      ? verification["changedFiles"].length
      : null;

    if (!isTerminal) {
      return {
        level: "L1",
        kind: event.eventType,
        taskId,
        dispatchId,
        dedupeKey: null,
        summary: `${worker} ${status}`,
        payload,
      };
    }

    const summary = formatPyramidSummary(
      `${worker} ${status}${duration ? ` (${duration})` : ""}`,
      [
        taskId ? `task=${taskId}` : "",
        dispatchId ? `dispatch=${dispatchId}` : "",
        changedFiles !== null ? `changedFiles=${changedFiles}` : "",
        errorMsg ? `err=${errorMsg}` : "",
      ],
      status === "SUCCEEDED"
        ? "Ask to inspect result or continue."
        : "Review failure details before retrying.",
    );

    return {
      level: "L2",
      kind: event.eventType,
      taskId,
      dispatchId,
      dedupeKey: dispatchId ? `worker.finished:${dispatchId}:${status}` : null,
      summary,
      payload,
    };
  }

  if (event.eventType === "error") {
    const msg = asString(payload["message"]) ?? asString(payload["error"]) ?? "Host error";
    return {
      level: "L2",
      kind: event.eventType,
      taskId,
      dispatchId,
      dedupeKey: `error:${event.eventId}`,
      summary: formatPyramidSummary("Host error", [msg, taskId ? `task=${taskId}` : ""]),
      payload,
    };
  }

  if (event.eventType === "permission.decided") {
    const allowed = payload["allowed"] === true;
    const reason = asString(payload["reason"]);
    return {
      level: allowed ? "L0" : "L1",
      kind: event.eventType,
      taskId,
      dispatchId,
      dedupeKey: null,
      summary: `permission ${allowed ? "allowed" : "denied"}${reason ? ` (${reason})` : ""}`,
      payload,
    };
  }

  return {
    level: "L0",
    kind: event.eventType,
    taskId,
    dispatchId,
    dedupeKey: null,
    summary: event.status ? `${event.eventType}: ${event.status}` : event.eventType,
    payload,
  };
}

export interface AttentionGateOptions {
  store: SuperagentSessionStore;
  getConversationId: () => string;
  onL1Status?: (message: string, activeWorkers: ActiveWorkerSnapshot[]) => void;
  onL2Event?: (event: StoredOutboxEvent) => void;
}

export class AttentionGate {
  private readonly store: SuperagentSessionStore;
  private readonly getConversationId: () => string;
  private readonly onL1Status?: (
    message: string,
    activeWorkers: ActiveWorkerSnapshot[],
  ) => void;
  private readonly onL2Event?: (event: StoredOutboxEvent) => void;
  private readonly activeWorkers = new Map<string, ActiveWorkerSnapshot>();
  private unsubscribe: (() => void) | null = null;

  constructor(options: AttentionGateOptions) {
    this.store = options.store;
    this.getConversationId = options.getConversationId;
    this.onL1Status = options.onL1Status;
    this.onL2Event = options.onL2Event;
  }

  attach(hostClient: HostRpcClient): void {
    this.detach();
    this.unsubscribe = hostClient.onEvent((event) => {
      this.handleEvent(event);
    });
  }

  detach(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  getActiveWorkers(): ActiveWorkerSnapshot[] {
    return Array.from(this.activeWorkers.values());
  }

  drainPendingL2(conversationId?: string): StoredOutboxEvent[] {
    const cid = conversationId ?? this.getConversationId();
    const pending = this.store.listUndeliveredOutbox(cid, 20);
    if (pending.length > 0) {
      this.store.markOutboxDelivered(pending.map((item) => item.id));
    }
    return pending;
  }

  listRecentOutbox(conversationId?: string, limit = 20): StoredOutboxEvent[] {
    const cid = conversationId ?? this.getConversationId();
    return this.store.listRecentOutbox(cid, limit);
  }

  handleEvent(event: TraceEvent): ClassifiedAttentionEvent {
    const classified = classifyHostEvent(event);
    const dispatchId = classified.dispatchId;
    const payload = event.payload ?? {};

    if (event.eventType === "worker.started" && dispatchId) {
      this.activeWorkers.set(dispatchId, {
        dispatchId,
        taskId: classified.taskId,
        worker: asString(payload["worker"]) ?? event.source,
        role: asString(payload["role"]),
        mode: asString(payload["mode"]),
        status: event.status ?? "RUNNING",
        startedAt: event.timestamp,
        lastActivityAt: event.timestamp,
        progressChunks: 0,
        progressBytes: 0,
      });
    } else if (event.eventType === "worker.progress" && dispatchId) {
      const existing = this.activeWorkers.get(dispatchId);
      const chunkBytes =
        asNumber(payload["bytes"]) ?? asString(payload["chunk"])?.length ?? 0;
      if (existing) {
        existing.lastActivityAt = event.timestamp;
        existing.progressChunks += 1;
        existing.progressBytes += Math.max(0, Math.round(chunkBytes));
      }
    } else if (event.eventType === "worker.finished" && dispatchId) {
      this.activeWorkers.delete(dispatchId);
    }

    if (classified.level === "L1") {
      this.onL1Status?.(classified.summary, this.getActiveWorkers());
    } else if (classified.level === "L2") {
      const stored = this.store.enqueueOutbox({
        conversationId: this.getConversationId(),
        level: "L2",
        kind: classified.kind,
        taskId: classified.taskId,
        dispatchId: classified.dispatchId,
        dedupeKey: classified.dedupeKey,
        summary: classified.summary,
        payload: classified.payload,
        createdAt: event.timestamp,
      });
      if (stored) {
        this.onL2Event?.(stored);
      }
    }

    return classified;
  }
}

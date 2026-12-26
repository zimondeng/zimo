import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SCHEMA_VERSION,
  TraceEventSchema,
  serializeNdjson,
  type TraceEvent,
  type TraceEventSource,
  type TraceEventType,
  type Usage,
} from "@zimo/protocol";
import type { HostDatabase } from "../db/sqlite.js";

const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|secret|token|password|passwd|authorization|cookie|credential|private[_-]?key)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /((?:API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*)([^\s"'`]+)/gi,
];

export function redactString(input: string): string {
  let output = input;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.source.startsWith("((?:API_KEY")) {
      output = output.replace(pattern, "$1[REDACTED]");
    } else {
      output = output.replace(pattern, "[REDACTED]");
    }
  }
  return output;
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = "[REDACTED]";
      } else {
        result[key] = redactValue(val, depth + 1);
      }
    }
    return result;
  }
  return String(value);
}

export interface EmitTraceEventInput {
  eventId?: string;
  runId?: string | null;
  taskId?: string | null;
  dispatchId?: string | null;
  sessionId?: string | null;
  eventType: TraceEventType;
  source?: TraceEventSource;
  timestamp?: string;
  status?: string | null;
  durationMs?: number | null;
  artifactRef?: string | null;
  profileVersion?: string | null;
  model?: string | null;
  agentVersion?: string | null;
  usage?: Usage | null;
  payload?: Record<string, unknown>;
}

export type TraceEventListener = (event: TraceEvent) => void;

export class TraceWriter {
  private readonly zimoHome: string;
  private readonly db: HostDatabase;
  private readonly listeners = new Set<TraceEventListener>();

  constructor(zimoHome: string, db: HostDatabase) {
    this.zimoHome = zimoHome;
    this.db = db;
  }

  subscribe(listener: TraceEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getTraceFilePath(runId: string): string {
    return path.join(this.zimoHome, "logs", runId, "trace.jsonl");
  }

  emit(input: EmitTraceEventInput): TraceEvent {
    const timestamp = input.timestamp ?? new Date().toISOString();
    const eventId = input.eventId ?? `evt_${crypto.randomUUID().replace(/-/g, "")}`;
    const redactedPayload =
      input.payload !== undefined
        ? (redactValue(input.payload) as Record<string, unknown>)
        : undefined;

    const eventCandidate: TraceEvent = {
      schemaVersion: SCHEMA_VERSION,
      eventId,
      runId: input.runId ?? null,
      taskId: input.taskId ?? null,
      dispatchId: input.dispatchId ?? null,
      sessionId: input.sessionId ?? null,
      eventType: input.eventType,
      source: input.source ?? "host",
      timestamp,
      status: input.status ?? null,
      durationMs: input.durationMs ?? null,
      artifactRef: input.artifactRef ?? null,
      profileVersion: input.profileVersion ?? null,
      model: input.model ?? null,
      agentVersion: input.agentVersion ?? null,
      usage: input.usage ?? null,
      ...(redactedPayload !== undefined ? { payload: redactedPayload } : {}),
    };

    const event = TraceEventSchema.parse(eventCandidate);

    const dbPayload: Record<string, unknown> = {
      ...(event.payload ?? {}),
      ...(event.artifactRef ? { artifactRef: event.artifactRef } : {}),
      ...(event.model ? { model: event.model } : {}),
      ...(event.agentVersion ? { agentVersion: event.agentVersion } : {}),
      ...(event.usage ? { usage: event.usage } : {}),
    };

    this.db.insertEvent({
      eventId: event.eventId,
      runId: event.runId ?? null,
      taskId: event.taskId ?? null,
      dispatchId: event.dispatchId ?? null,
      sessionId: event.sessionId ?? null,
      eventType: event.eventType,
      source: event.source,
      status: event.status ?? null,
      durationMs:
        event.durationMs !== null && event.durationMs !== undefined
          ? Math.round(event.durationMs)
          : null,
      payloadJson: JSON.stringify(dbPayload),
      createdAt: event.timestamp,
    });

    if (event.runId) {
      const tracePath = this.getTraceFilePath(event.runId);
      const line = serializeNdjson(event);
      try {
        fs.appendFileSync(tracePath, line, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        fs.mkdirSync(path.dirname(tracePath), { recursive: true });
        fs.appendFileSync(tracePath, line, "utf8");
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never allow a subscriber failure to break trace persistence.
      }
    }

    return event;
  }
}

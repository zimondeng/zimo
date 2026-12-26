import { z } from "zod";
import { SchemaVersionSchema } from "./constants.js";
import { TraceEventSourceSchema } from "./enums.js";
import { UsageSchema } from "./usage.js";

export const TraceEventTypeSchema = z.enum([
  "run.created",
  "task.created",
  "plan.versioned",
  "approval.requested",
  "approval.decided",
  "permission.decided",
  "worker.started",
  "worker.progress",
  "worker.finished",
  "artifact.registered",
  "error",
]);

export type TraceEventType = z.infer<typeof TraceEventTypeSchema>;

export const TraceEventSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  eventId: z.string().min(1),
  runId: z.string().min(1).nullable().optional(),
  taskId: z.string().min(1).nullable().optional(),
  dispatchId: z.string().min(1).nullable().optional(),
  sessionId: z.string().min(1).nullable().optional(),
  eventType: TraceEventTypeSchema,
  source: TraceEventSourceSchema,
  timestamp: z.iso.datetime({ offset: true }),
  status: z.string().nullable().optional(),
  durationMs: z.number().nonnegative().nullable().optional(),
  artifactRef: z.string().min(1).nullable().optional(),
  profileVersion: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  agentVersion: z.string().nullable().optional(),
  usage: UsageSchema.nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export type TraceEvent = z.infer<typeof TraceEventSchema>;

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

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
  "integration.updated",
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

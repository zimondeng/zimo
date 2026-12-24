import { z } from "zod";
import { SchemaVersionSchema } from "./constants.js";
import { RpcErrorObjectSchema } from "./errors.js";
import { TraceEventSchema } from "./trace.js";

export const JSONRPC_VERSION = "2.0" as const;

export const JsonRpcIdSchema = z.union([z.string().min(1), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const VersionedParamsSchema = z.looseObject({
  schemaVersion: SchemaVersionSchema,
});

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: VersionedParamsSchema,
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcSuccessResponseSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema,
  result: z.unknown(),
});
export type JsonRpcSuccessResponse = z.infer<
  typeof JsonRpcSuccessResponseSchema
>;

export const JsonRpcErrorResponseSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema.nullable(),
  error: RpcErrorObjectSchema,
});
export type JsonRpcErrorResponse = z.infer<typeof JsonRpcErrorResponseSchema>;

export const JsonRpcResponseSchema = z.union([
  JsonRpcSuccessResponseSchema,
  JsonRpcErrorResponseSchema,
]);
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.string().min(1),
  params: VersionedParamsSchema,
});
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export const EventNotificationSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.literal("event"),
  params: TraceEventSchema,
});
export type EventNotification = z.infer<typeof EventNotificationSchema>;

export const JsonRpcMessageSchema = z.union([
  JsonRpcRequestSchema,
  JsonRpcSuccessResponseSchema,
  JsonRpcErrorResponseSchema,
  JsonRpcNotificationSchema,
]);
export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

export function serializeNdjson(message: unknown): string {
  const serialized = JSON.stringify(message);
  if (serialized === undefined) {
    throw new TypeError("Cannot serialize undefined as NDJSON");
  }
  if (serialized.includes("\n") || serialized.includes("\r")) {
    throw new Error("Serialized NDJSON frame must not contain raw newlines");
  }
  return `${serialized}\n`;
}

export function parseNdjsonLine(line: string): JsonRpcMessage {
  return parseNdjsonLineAs(line, JsonRpcMessageSchema);
}

export function parseNdjsonLineAs<T>(line: string, schema: z.ZodType<T>): T {
  const trimmed = line.replace(/\r$/, "").trim();
  if (trimmed.length === 0) {
    throw new SyntaxError("Cannot parse empty NDJSON line");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SyntaxError(`Invalid JSON in NDJSON line: ${detail}`);
  }
  return schema.parse(parsed);
}

export function splitNdjsonBuffer(buffer: string): {
  lines: string[];
  remainder: string;
} {
  const parts = buffer.split("\n");
  const remainder = parts.pop() ?? "";
  const lines = parts
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim().length > 0);
  return { lines, remainder };
}

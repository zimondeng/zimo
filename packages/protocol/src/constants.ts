import { z } from "zod";

export const SCHEMA_VERSION = 1 as const;
export const PROTOCOL_VERSION = SCHEMA_VERSION;

export const SchemaVersionSchema = z.literal(SCHEMA_VERSION);
export type SchemaVersion = z.infer<typeof SchemaVersionSchema>;

export const DEFAULT_DISPATCH_TIMEOUT_MS = 600_000;
export const DEFAULT_CANCEL_GRACE_PERIOD_MS = 5_000;

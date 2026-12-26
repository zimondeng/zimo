import type { WorkerConfigOverride } from "./config.js";
import { z } from "zod";
import {
  AuthStatusSchema,
  ExecutionStatusSchema,
  WorkerNameSchema,
  WorkerRoleSchema,
  WorkerTransportSchema,
  type ExecutionMode,
  type WorkerName,
  type WorkerRole,
  type WorkerTransport,
} from "./enums.js";
import { UsageSchema } from "./usage.js";

export const AcpCapabilitiesSchema = z.object({
  protocolVersion: z.union([z.number(), z.string()]).nullable().optional(),
  loadSession: z.boolean().optional(),
  resumeSession: z.boolean().optional(),
  forkSession: z.boolean().optional(),
  promptCapabilities: z.record(z.string(), z.boolean()).optional(),
  mcpCapabilities: z.record(z.string(), z.boolean()).optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
});
export type AcpCapabilities = z.infer<typeof AcpCapabilitiesSchema>;

export const WorkerProbeResultSchema = z.object({
  name: WorkerNameSchema,
  available: z.boolean(),
  version: z.string().nullable(),
  authStatus: AuthStatusSchema,
  roles: z.array(WorkerRoleSchema),
  supportsResume: z.boolean(),
  binaryPath: z.string().nullable(),
  transport: WorkerTransportSchema,
  acpCapabilities: AcpCapabilitiesSchema.optional(),
  reason: z.string().optional(),
});
export type WorkerProbeResult = z.infer<typeof WorkerProbeResultSchema>;

export const WorkerExecutionResultSchema = z.object({
  dispatchId: z.string().min(1),
  worker: WorkerNameSchema,
  transport: WorkerTransportSchema,
  status: ExecutionStatusSchema,
  nativeSessionId: z.string().min(1).nullable(),
  stdout: z.string(),
  stderr: z.string(),
  outputText: z.string(),
  outcome: z.string().nullable().optional(),
  usage: UsageSchema,
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  durationMs: z.number().nonnegative(),
  agentVersion: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
});
export type WorkerExecutionResult = z.infer<typeof WorkerExecutionResultSchema>;

export interface WorkerDispatchRequest {
  dispatchId: string;
  taskId: string;
  role: WorkerRole;
  mode: ExecutionMode;
  workspace: string;
  prompt: string;
  nativeSessionId?: string;
  expectedSessionModel?: string;
  settings?: Pick<WorkerConfigOverride, "defaultModel" | "effort">;
  timeoutMs: number;
  artifactDir: string;
}

export interface WorkerRunHandle {
  dispatchId: string;
  pid: number | null;
  done: Promise<WorkerExecutionResult>;
}

export interface WorkerPermissionDecisionEvent {
  toolCallId?: string | null;
  kind?: string | null;
  title?: string | null;
  allowed: boolean;
  reason: string;
  selectedOptionId?: string | null;
  selectedOutcome?: string | null;
  sourceChannel?: "request_permission" | "fs_read" | "fs_write";
  paths?: string[];
}

export interface WorkerActivityEvent {
  kind: "tool_call" | "tool_call_update" | "thought" | "settings";
  model?: string | null;
  effort?: string | null;
  models?: string[];
  toolCallId?: string | null;
  title?: string | null;
  status?: string | null;
  toolKind?: string | null;
}

export interface WorkerHooks {
  /** Only invoked by ACP before prompting, on rejected resume/load. */
  onResumeFailed?: () => string;

  onPermissionDecision?: (event: WorkerPermissionDecisionEvent) => void;
  onActivity?: (event: WorkerActivityEvent) => void;
  onStarted: (pid: number | null) => void;
  onProgress: (chunk: string) => void;
}

export interface WorkerAdapter {
  readonly defaultModel?: string;
  readonly name: WorkerName;
  readonly defaultRoles: WorkerRole[];
  readonly transport: WorkerTransport;
  probe(): Promise<WorkerProbeResult>;
  dispatch(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle>;
  resume?(
    req: WorkerDispatchRequest & { nativeSessionId: string },
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle>;
  cancel(handle: WorkerRunHandle, gracePeriodMs?: number): Promise<void>;
}

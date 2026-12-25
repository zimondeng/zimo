import { z } from "zod";

export const WorkerNameSchema = z.enum(["agy", "codex", "claude", "grok"]);
export type WorkerName = z.infer<typeof WorkerNameSchema>;

export const WorkerRoleSchema = z.enum([
  "planner",
  "developer",
  "reviewer",
  "researcher",
]);
export type WorkerRole = z.infer<typeof WorkerRoleSchema>;

export const ExecutionModeSchema = z.enum(["read-only", "workspace-write"]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const WorkerTransportSchema = z.enum(["acp", "native-cli", "mock"]);
export type WorkerTransport = z.infer<typeof WorkerTransportSchema>;

export const AuthStatusSchema = z.enum([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const HostImplSchema = z.enum(["ts", "rust"]);
export type HostImpl = z.infer<typeof HostImplSchema>;

export const RunStatusSchema = z.enum([
  "ACTIVE",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TaskStatusSchema = z.enum([
  "PENDING",
  "READY",
  "WAITING_USER",
  "RUNNING",
  "REVIEW",
  "DONE",
  "FAILED",
  "CANCELLED",
  "BLOCKED",
  "UNKNOWN",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ExecutionStatusSchema = z.enum([
  "QUEUED",
  "STARTING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "UNKNOWN",
]);
export type ExecutionStatus = z.infer<typeof ExecutionStatusSchema>;

export const ApprovalStatusSchema = z.enum([
  "PENDING",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
  "CONSUMED",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const SessionStatusSchema = z.enum(["ACTIVE", "CLOSED", "FAILED"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ArtifactKindSchema = z.enum([
  "plan",
  "stdout",
  "stderr",
  "output",
  "diff",
  "test_result",
  "other",
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const UsageSourceSchema = z.enum([
  "worker_cli",
  "pi_ai",
  "token_optimizer",
  "unavailable",
]);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

export const TraceEventSourceSchema = z.enum([
  "host",
  "runner",
  "worker",
  "cli",
  "evals",
]);
export type TraceEventSource = z.infer<typeof TraceEventSourceSchema>;

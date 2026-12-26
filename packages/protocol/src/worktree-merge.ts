import { z } from "zod";

export const IntegrationStageSchema = z.enum([
  "AWAITING_AUTH",
  "MERGE_PENDING",
  "MERGING",
  "REWORK",
  "BLOCKED",
  "MERGED",
  "NO_CHANGES",
]);
export type IntegrationStage = z.infer<typeof IntegrationStageSchema>;

export const IntegrationCheckCommandSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
});
export type IntegrationCheckCommand = z.infer<typeof IntegrationCheckCommandSchema>;

export const MergeStrategySchema = z.enum(["squash"]);
export type MergeStrategy = z.infer<typeof MergeStrategySchema>;

export const MergeScopeSchema = z.enum(["task", "run"]);
export type MergeScope = z.infer<typeof MergeScopeSchema>;

export const CleanupStatusSchema = z.enum(["PENDING", "CLEANED", "FAILED", "SKIPPED"]);
export type CleanupStatus = z.infer<typeof CleanupStatusSchema>;

export const MergeIntentPhaseSchema = z.enum(["NONE", "UPDATING_REF"]);
export type MergeIntentPhase = z.infer<typeof MergeIntentPhaseSchema>;

export const BaselineDraftInfoSchema = z.object({
  repoRoot: z.string().min(1),
  repoCommonDir: z.string().min(1),
  relativeSubdir: z.string(),
  targetBranch: z.string().min(1),
  baseCommit: z.string().min(1),
  targetCheckoutPath: z.string().min(1).nullable().optional(),
  stagedPaths: z.array(z.string()),
  unstagedPaths: z.array(z.string()),
  untrackedPaths: z.array(z.string()),
  hasLocalChanges: z.boolean(),
  warnings: z.array(z.string()),
  snapshotId: z.string().min(1).nullable().optional(),
  snapshotPath: z.string().min(1).nullable().optional(),
  snapshotSha256: z.string().min(1).nullable().optional(),
  snapshotPaths: z.array(z.string()).optional(),
});
export type BaselineDraftInfo = z.infer<typeof BaselineDraftInfoSchema>;

export const MergeAuthorizationRecordSchema = z.object({
  authorizationId: z.string().min(1),
  repoCommonDir: z.string().min(1),
  targetBranch: z.string().min(1),
  scope: MergeScopeSchema,
  runId: z.string().min(1).nullable(),
  allowedTaskIds: z.array(z.string().min(1)),
  strategy: MergeStrategySchema,
  integrationChecks: z.array(IntegrationCheckCommandSchema),
  approvalId: z.string().min(1).nullable(),
  authorizedBy: z.string().min(1),
  active: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  revokedBy: z.string().min(1).nullable(),
  revokeReason: z.string().nullable(),
});
export type MergeAuthorizationRecord = z.infer<typeof MergeAuthorizationRecordSchema>;

export const TaskDeliveryRecordSchema = z.object({
  deliveryId: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().min(1),
  dispatchId: z.string().min(1).nullable(),
  planVersion: z.number().int().nonnegative(),
  repoCommonDir: z.string().min(1),
  repoRoot: z.string().min(1),
  relativeSubdir: z.string(),
  targetBranch: z.string().min(1),
  worktreeBranch: z.string().min(1),
  worktreePath: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  changedFiles: z.array(z.string()),
  noChanges: z.boolean(),
  noChangesReason: z.string().nullable(),
  diffArtifactId: z.string().min(1).nullable(),
  evidenceArtifactIds: z.array(z.string().min(1)),
  createdAt: z.iso.datetime({ offset: true }),
});
export type TaskDeliveryRecord = z.infer<typeof TaskDeliveryRecordSchema>;

export const IntegrationCheckResultSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  exitCode: z.number().int().nullable(),
  passed: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  artifactId: z.string().min(1).nullable(),
  summary: z.string().nullable(),
});
export type IntegrationCheckResult = z.infer<typeof IntegrationCheckResultSchema>;

export const IntegrationRecordSchema = z.object({
  queueId: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().min(1),
  deliveryId: z.string().min(1),
  planVersion: z.number().int().nonnegative(),
  repoCommonDir: z.string().min(1),
  targetBranch: z.string().min(1),
  worktreeBranch: z.string().min(1),
  headCommit: z.string().min(1),
  strategy: MergeStrategySchema,
  stage: IntegrationStageSchema,
  authorizationId: z.string().min(1).nullable(),
  expectedTargetCommit: z.string().min(1).nullable(),
  candidateCommit: z.string().min(1).nullable(),
  mergedCommit: z.string().min(1).nullable(),
  mergeIntentPhase: MergeIntentPhaseSchema,
  attempt: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  conflictFiles: z.array(z.string()),
  failedChecks: z.array(IntegrationCheckResultSchema),
  checkResults: z.array(IntegrationCheckResultSchema),
  failureReason: z.string().nullable(),
  nextAction: z.string().nullable(),
  cleanupStatus: CleanupStatusSchema,
  cleanupError: z.string().nullable(),
  enqueuedAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type IntegrationRecord = z.infer<typeof IntegrationRecordSchema>;

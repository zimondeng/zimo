import { z } from "zod";
import { SEMVER_RE } from "./semver.js";

export const DEFAULT_GITHUB_REPO = "zimondeng/zimo";
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const STALE_UPDATE_LOCK_MS = 30 * 60 * 1000;

export const SUPPORTED_RELEASE_TARGETS = [
  "win32-x64",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
] as const;

export type ReleaseTarget = (typeof SUPPORTED_RELEASE_TARGETS)[number];

const SemverSchema = z.string().regex(SEMVER_RE, "Expected a strict semantic version (x.y.z)");
const Sha256Schema = z.string().regex(/^[a-fA-F0-9]{64}$/, "Expected a 64-character hex SHA-256 digest");

export const ReleaseAssetSchema = z.object({
  fileName: z.string().min(1),
  url: z.string().min(1),
  sha256: Sha256Schema,
  size: z.number().int().positive().optional(),
  archiveType: z.enum(["zip", "tar.gz"]),
});
export type ReleaseAsset = z.infer<typeof ReleaseAssetSchema>;

export const ReleaseManifestSchema = z.object({
  schemaVersion: z.literal(1),
  version: SemverSchema,
  tag: z.string().min(1),
  channel: z.string().min(1).default("stable"),
  publishedAt: z.string().min(1),
  minNodeMajor: z.number().int().positive().optional(),
  releaseNotesUrl: z.string().min(1).optional(),
  assets: z.record(z.string(), ReleaseAssetSchema),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export const CurrentPointerSchema = z.object({
  schemaVersion: z.literal(1),
  version: SemverSchema,
  previousVersion: SemverSchema.optional(),
  channel: z.string().min(1),
  repo: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type CurrentPointer = z.infer<typeof CurrentPointerSchema>;

export const UpdateCheckResultSchema = z.enum([
  "up-to-date",
  "update-available",
  "updated",
  "error",
  "skipped",
]);
export type UpdateCheckResult = z.infer<typeof UpdateCheckResultSchema>;

export const UpdateStateSchema = z.object({
  schemaVersion: z.literal(1),
  lastCheckedAt: z.string().min(1).optional(),
  lastCheckResult: UpdateCheckResultSchema.optional(),
  latestVersion: z.string().min(1).optional(),
  stagedVersion: z.string().min(1).optional(),
  lastAppliedAt: z.string().min(1).optional(),
  lastError: z.string().nullable().optional(),
  autoUpdateEnabled: z.boolean().default(true),
});
export type UpdateState = z.infer<typeof UpdateStateSchema>;

export const InstalledVersionManifestSchema = z.object({
  schemaVersion: z.literal(1),
  version: SemverSchema,
  target: z.string().min(1),
  nodeVersion: z.string().min(1).optional(),
  builtAt: z.string().min(1).optional(),
});
export type InstalledVersionManifest = z.infer<typeof InstalledVersionManifestSchema>;

export const UpdateLockPayloadSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  mode: z.enum(["foreground", "background"]),
});
export type UpdateLockPayload = z.infer<typeof UpdateLockPayloadSchema>;

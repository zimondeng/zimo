import { spawnSync } from "node:child_process";
import type { BaselineDraftInfo } from "@zimo/protocol";
import type {
  IntegrationCheckCommand,
  IntegrationCheckResult,
  MergeAuthorizationRecord,
} from "@zimo/protocol";
import {
  detectSensitivePaths,
  findBaselineSnapshotLeakage,
  getHeadCommit,
  isCommitAncestor,
  inspectLocalDrafts,
  normalizeGitRelPath,
  normalizePathCmp,
  resolveBranchCommit,
  runGitSync,
  type GitWorktreeManager,
  type ManagedWorktreeRecord,
} from "./worktree-manager.js";

export const DEFAULT_MAX_REWORK_ATTEMPTS = 3;

export function redactPotentialSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(gh[pousr]_[a-zA-Z0-9]{20,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED_TOKEN]");
}

export interface DeliveryInspectionResult {
  ok: boolean;
  reason?:
    | "ownership_failed"
    | "uncommitted_changes"
    | "empty_diff"
    | "out_of_scope_path"
    | "sensitive_file_detected"
    | "baseline_draft_in_delivery"
    | "git_error";
  detail?: string;
  headCommit: string | null;
  changedFiles: string[];
  dirtyPaths: string[];
  outOfScopePaths: string[];
  sensitivePaths: string[];
  leakedSnapshotPaths: string[];
  noChanges: boolean;
  diffPatch: string;
}

export function inspectTaskDelivery(input: {
  worktreeManager: GitWorktreeManager;
  worktree: ManagedWorktreeRecord;
  expectedRepoCommonDir: string;
  noChangesReason?: string | null;
  baseline?: BaselineDraftInfo | null;
}): DeliveryInspectionResult {
  const { worktreeManager, worktree } = input;
  const ownership = worktreeManager.verifyOwnership(worktree, input.expectedRepoCommonDir);
  if (!ownership.ok) {
    return {
      ok: false,
      reason: "ownership_failed",
      detail: ownership.detail ?? ownership.reason,
      headCommit: null,
      changedFiles: [],
      dirtyPaths: [],
      outOfScopePaths: [],
      sensitivePaths: [],
      leakedSnapshotPaths: [],
      noChanges: false,
      diffPatch: "",
    };
  }

  const drafts = inspectLocalDrafts(worktree.path);
  const dirtyPaths = [
    ...new Set([...drafts.stagedPaths, ...drafts.unstagedPaths, ...drafts.untrackedPaths]),
  ].sort();
  if (dirtyPaths.length > 0) {
    return {
      ok: false,
      reason: "uncommitted_changes",
      detail: `Worktree has uncommitted or untracked files: ${dirtyPaths.slice(0, 12).join(", ")}`,
      headCommit: getHeadCommit(worktree.path),
      changedFiles: [],
      dirtyPaths,
      outOfScopePaths: [],
      sensitivePaths: [],
      leakedSnapshotPaths: [],
      noChanges: false,
      diffPatch: "",
    };
  }

  const headCommit = getHeadCommit(worktree.path);
  if (!headCommit) {
    return {
      ok: false,
      reason: "git_error",
      detail: "Failed to resolve task worktree HEAD commit",
      headCommit: null,
      changedFiles: [],
      dirtyPaths: [],
      outOfScopePaths: [],
      sensitivePaths: [],
      leakedSnapshotPaths: [],
      noChanges: false,
      diffPatch: "",
    };
  }

  // Use merge-base against target branch when the worker synced newer target commits during rework,
  // so unrelated upstream target changes do not trigger out_of_scope_path or sensitive_file_detected.
  let diffBase = worktree.baseCommit;
  if (worktree.targetBranch) {
    const targetHead = resolveBranchCommit(worktree.repoRoot, worktree.targetBranch);
    if (targetHead) {
      const mbRes = runGitSync(worktree.path, ["merge-base", headCommit, targetHead]);
      const mergeBase = mbRes.status === 0 ? mbRes.stdout.trim() : "";
      if (mergeBase && isCommitAncestor(worktree.path, worktree.baseCommit, mergeBase)) {
        diffBase = mergeBase;
      }
    }
  }

  const nameRes = runGitSync(worktree.path, [
    "-c",
    "core.quotepath=false",
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    `${diffBase}..${headCommit}`,
  ]);
  if (nameRes.status !== 0) {
    return {
      ok: false,
      reason: "git_error",
      detail: `Failed to diff ${diffBase}..${headCommit}: ${nameRes.stderr.trim()}`,
      headCommit,
      changedFiles: [],
      dirtyPaths: [],
      outOfScopePaths: [],
      sensitivePaths: [],
      leakedSnapshotPaths: [],
      noChanges: false,
      diffPatch: "",
    };
  }

  const changedFiles = nameRes.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(normalizeGitRelPath)
    .sort();

  if (changedFiles.length === 0) {
    if (input.noChangesReason?.trim()) {
      return {
        ok: true,
        headCommit,
        changedFiles: [],
        dirtyPaths: [],
        outOfScopePaths: [],
        sensitivePaths: [],
        leakedSnapshotPaths: [],
        noChanges: true,
        diffPatch: "",
      };
    }
    return {
      ok: false,
      reason: "empty_diff",
      detail: `No committed changes between ${diffBase.slice(0, 12)} and ${headCommit.slice(0, 12)}`,
      headCommit,
      changedFiles: [],
      dirtyPaths: [],
      outOfScopePaths: [],
      sensitivePaths: [],
      leakedSnapshotPaths: [],
      noChanges: true,
      diffPatch: "",
    };
  }

  const subdir = worktree.relativeSubdir
    ? normalizeGitRelPath(worktree.relativeSubdir).replace(/\/+$/, "")
    : "";
  if (subdir) {
    const prefix = `${subdir}/`;
    const outOfScopePaths = changedFiles.filter(
      (file) => file !== subdir && !file.startsWith(prefix),
    );
    if (outOfScopePaths.length > 0) {
      return {
        ok: false,
        reason: "out_of_scope_path",
        detail: `Changed files outside authorized subdir "${subdir}": ${outOfScopePaths.slice(0, 12).join(", ")}`,
        headCommit,
        changedFiles,
        dirtyPaths: [],
        outOfScopePaths,
        sensitivePaths: [],
        leakedSnapshotPaths: [],
        noChanges: false,
        diffPatch: "",
      };
    }
  }

  const sensitivePaths = detectSensitivePaths(changedFiles);
  if (sensitivePaths.length > 0) {
    return {
      ok: false,
      reason: "sensitive_file_detected",
      detail: `Refusing auto-merge containing sensitive file(s): ${sensitivePaths.join(", ")}`,
      headCommit,
      changedFiles,
      dirtyPaths: [],
      outOfScopePaths: [],
      sensitivePaths,
      leakedSnapshotPaths: [],
      noChanges: false,
      diffPatch: "",
    };
  }

  if (worktree.baselineSnapshotId || input.baseline?.snapshotId) {
    let leaked: string[];
    try {
      leaked = findBaselineSnapshotLeakage(worktree, headCommit, input.baseline, changedFiles);
    } catch {
      return {
        ok: false, reason: "baseline_draft_in_delivery", detail: "Cannot verify private baseline snapshot",
        headCommit, changedFiles, dirtyPaths: [], outOfScopePaths: [], sensitivePaths: [],
        leakedSnapshotPaths: [], noChanges: false, diffPatch: "",
      };
    }
    if (leaked.length > 0) {
      return {
        ok: false,
        reason: "baseline_draft_in_delivery",
        detail: `Private baseline snapshot content detected in committed delivery: ${leaked.join(", ")}. Commit the baseline first and re-verify.`,
        headCommit,
        changedFiles,
        dirtyPaths: [],
        outOfScopePaths: [],
        sensitivePaths: [],
        leakedSnapshotPaths: leaked,
        noChanges: false,
        diffPatch: "",
      };
    }
  }

  const diffRes = runGitSync(worktree.path, [
    "-c",
    "core.quotepath=false",
    "diff",
    `${diffBase}..${headCommit}`,
  ]);

  return {
    ok: true,
    headCommit,
    changedFiles,
    dirtyPaths: [],
    outOfScopePaths: [],
    sensitivePaths: [],
    leakedSnapshotPaths: [],
    noChanges: false,
    diffPatch: redactPotentialSecrets(diffRes.status === 0 ? diffRes.stdout : ""),
  };
}

export function findMatchingMergeAuthorization(
  authorizations: readonly MergeAuthorizationRecord[],
  input: {
    repoCommonDir: string;
    targetBranch: string;
    taskId: string;
    runId: string;
  },
): MergeAuthorizationRecord | null {
  const wantRepo = normalizePathCmp(input.repoCommonDir);
  const wantBranch = input.targetBranch.replace(/^refs\/heads\//, "");
  for (const auth of authorizations) {
    if (!auth.active) continue;
    if (normalizePathCmp(auth.repoCommonDir) !== wantRepo) continue;
    if (auth.targetBranch.replace(/^refs\/heads\//, "") !== wantBranch) continue;
    if (auth.scope === "task" && auth.allowedTaskIds.includes(input.taskId)) {
      return auth;
    }
    if (auth.scope === "run" && auth.runId !== null && auth.runId === input.runId) {
      return auth;
    }
  }
  return null;
}

export function mergeCheckCommands(
  ...lists: Array<readonly IntegrationCheckCommand[] | undefined>
): IntegrationCheckCommand[] {
  const seen = new Set<string>();
  const out: IntegrationCheckCommand[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const cmd of list) {
      const key = JSON.stringify([cmd.name, cmd.command, cmd.args ?? []]);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cmd);
    }
  }
  return out;
}

function buildCommitMessage(input: {
  taskId: string;
  runId: string;
  deliveryId: string;
  planVersion: number;
  baseCommit: string;
  headCommit: string;
  targetBranch: string;
  goal: string;
  evidenceArtifactIds: readonly string[];
}): string {
  const shortGoal = input.goal.replace(/[\r\n]+/g, " ").trim().slice(0, 72) || "task delivery";
  const lines = [
    `zimo(${input.taskId}): ${shortGoal}`,
    "",
    `Zimo-Task: ${input.taskId}`,
    `Zimo-Run: ${input.runId}`,
    `Zimo-Delivery: ${input.deliveryId}`,
    `Zimo-Plan-Version: v${input.planVersion}`,
    `Zimo-Base-Commit: ${input.baseCommit}`,
    `Zimo-Head-Commit: ${input.headCommit}`,
    `Zimo-Target-Branch: ${input.targetBranch}`,
  ];
  if (input.evidenceArtifactIds.length > 0) {
    lines.push(`Zimo-Evidence: ${input.evidenceArtifactIds.join(",")}`);
  }
  return `${lines.join("\n")}\n`;
}

function ensureGitIdentityArgs(cwd: string): string[] {
  const name = runGitSync(cwd, ["config", "user.name"]).stdout.trim();
  const email = runGitSync(cwd, ["config", "user.email"]).stdout.trim();
  const args: string[] = [];
  if (!name) args.push("-c", "user.name=Zimo Integrator");
  if (!email) args.push("-c", "user.email=zimo-integrator@local");
  return args;
}

export interface CandidateBuildResult {
  ok: boolean;
  kind?: "conflict" | "check_failed" | "git_error";
  alreadyContained?: boolean;
  candidateCommit: string | null;
  integrationWtPath: string | null;
  conflictFiles: string[];
  checkResults: IntegrationCheckResult[];
  failedChecks: IntegrationCheckResult[];
  detail?: string;
}

export function buildAndVerifySquashCandidate(input: {
  worktreeManager: GitWorktreeManager;
  repoRoot: string;
  repoCommonDir: string;
  targetBranch: string;
  expectedTargetCommit: string;
  taskId: string;
  runId: string;
  deliveryId: string;
  planVersion: number;
  baseCommit: string;
  headCommit: string;
  goal: string;
  evidenceArtifactIds: readonly string[];
  checks: readonly IntegrationCheckCommand[];
  persistCheckArtifact: (name: string, fileName: string, content: string) => string;
}): CandidateBuildResult {
  let wtPath: string | null = null;
  try {
    wtPath = input.worktreeManager.createIntegrationWorktree({
      repoRoot: input.repoRoot,
      repoCommonDir: input.repoCommonDir,
      targetBranch: input.targetBranch,
      baseCommit: input.expectedTargetCommit,
      id: `${input.taskId}_${Date.now()}`,
    });

    const mergeRes = runGitSync(
      wtPath,
      ["merge", "--squash", "--no-commit", input.headCommit],
      30_000,
    );
    if (mergeRes.status !== 0) {
      const conflictRes = runGitSync(wtPath, [
        "-c",
        "core.quotepath=false",
        "diff",
        "--name-only",
        "--diff-filter=U",
        "-z",
      ]);
      const conflictFiles = conflictRes.stdout
        .split("\0")
        .filter((f) => f.length > 0)
        .map(normalizeGitRelPath)
        .sort();
      const stderrText = redactPotentialSecrets(
        [mergeRes.stdout.trim(), mergeRes.stderr.trim()].filter(Boolean).join("\n"),
      );
      input.worktreeManager.cleanupIntegrationWorktree(input.repoRoot, wtPath);
      if (conflictFiles.length > 0 || /CONFLICT/i.test(stderrText)) {
        return {
          ok: false,
          kind: "conflict",
          candidateCommit: null,
          integrationWtPath: null,
          conflictFiles,
          checkResults: [],
          failedChecks: [],
          detail: stderrText || `Merge conflict in ${conflictFiles.join(", ")}`,
        };
      }
      return {
        ok: false,
        kind: "git_error",
        candidateCommit: null,
        integrationWtPath: null,
        conflictFiles: [],
        checkResults: [],
        failedChecks: [],
        detail: stderrText || "git merge --squash failed",
      };
    }

    const diffCached = runGitSync(wtPath, ["diff", "--cached", "--quiet"]);
    if (diffCached.status === 0) {
      input.worktreeManager.cleanupIntegrationWorktree(input.repoRoot, wtPath);
      return {
        ok: true,
        alreadyContained: true,
        candidateCommit: input.expectedTargetCommit,
        integrationWtPath: null,
        conflictFiles: [],
        checkResults: [],
        failedChecks: [],
      };
    }

    const commitMsg = buildCommitMessage(input);
    const idArgs = ensureGitIdentityArgs(wtPath);
    const commitRes = runGitSync(wtPath, [...idArgs, "commit", "-m", commitMsg]);
    if (commitRes.status !== 0) {
      const msg = redactPotentialSecrets(commitRes.stderr.trim() || commitRes.stdout.trim());
      input.worktreeManager.cleanupIntegrationWorktree(input.repoRoot, wtPath);
      return {
        ok: false,
        kind: "git_error",
        candidateCommit: null,
        integrationWtPath: null,
        conflictFiles: [],
        checkResults: [],
        failedChecks: [],
        detail: `Failed to commit squash candidate: ${msg}`,
      };
    }

    const candidateCommit = getHeadCommit(wtPath);
    if (!candidateCommit) {
      input.worktreeManager.cleanupIntegrationWorktree(input.repoRoot, wtPath);
      return {
        ok: false,
        kind: "git_error",
        candidateCommit: null,
        integrationWtPath: null,
        conflictFiles: [],
        checkResults: [],
        failedChecks: [],
        detail: "Failed to resolve squash candidate commit SHA",
      };
    }

    const checkResults: IntegrationCheckResult[] = [];
    const failedChecks: IntegrationCheckResult[] = [];

    for (let i = 0; i < input.checks.length; i += 1) {
      const chk = input.checks[i]!;
      const start = Date.now();
      const res = spawnSync(chk.command, chk.args ?? [], {
        cwd: wtPath,
        encoding: "utf8",
        shell: false,
        windowsHide: true,
        timeout: chk.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      const durationMs = Math.max(0, Date.now() - start);
      const passed = !res.error && res.status === 0;
      const combined = redactPotentialSecrets(
        [
          `# Integration check: ${chk.name}`,
          `command: ${chk.command} ${(chk.args ?? []).join(" ")}`.trim(),
          `exitCode: ${String(res.status)}`,
          ...(res.error ? [`error: ${res.error.message}`] : []),
          "",
          "## stdout",
          res.stdout ?? "",
          "",
          "## stderr",
          res.stderr ?? "",
        ].join("\n"),
      );
      const safeName = chk.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const artifactId = input.persistCheckArtifact(
        chk.name,
        `check-${i + 1}-${safeName}.log`,
        combined,
      );
      const summarySource = (res.error?.message ?? res.stderr?.trim() ?? res.stdout?.trim() ?? "")
        .replace(/\r?\n/g, " ")
        .slice(0, 240);
      const record: IntegrationCheckResult = {
        name: chk.name,
        command: [chk.command, ...(chk.args ?? [])].join(" "),
        exitCode: res.status ?? null,
        passed,
        durationMs,
        artifactId,
        summary: summarySource ? redactPotentialSecrets(summarySource) : passed ? "passed" : "failed",
      };
      checkResults.push(record);
      if (!passed) {
        failedChecks.push(record);
        break;
      }
    }

    if (failedChecks.length > 0) {
      input.worktreeManager.cleanupIntegrationWorktree(input.repoRoot, wtPath);
      return {
        ok: false,
        kind: "check_failed",
        candidateCommit,
        integrationWtPath: null,
        conflictFiles: [],
        checkResults,
        failedChecks,
        detail: `Integration check "${failedChecks[0]!.name}" failed: ${failedChecks[0]!.summary ?? "non-zero exit"}`,
      };
    }

    return {
      ok: true,
      alreadyContained: false,
      candidateCommit,
      integrationWtPath: wtPath,
      conflictFiles: [],
      checkResults,
      failedChecks: [],
    };
  } catch (err) {
    if (wtPath) {
      input.worktreeManager.cleanupIntegrationWorktree(input.repoRoot, wtPath);
    }
    return {
      ok: false,
      kind: "git_error",
      candidateCommit: null,
      integrationWtPath: null,
      conflictFiles: [],
      checkResults: [],
      failedChecks: [],
      detail: redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

export interface TargetAdvanceResult {
  ok: boolean;
  mergedCommit: string | null;
  reason?: string;
  dirtyPaths?: string[];
  detail?: string;
  targetMoved?: boolean;
}

export function advanceTargetBranchConditionally(input: {
  worktreeManager: GitWorktreeManager;
  repoRoot: string;
  targetBranch: string;
  expectedTargetCommit: string;
  candidateCommit: string;
  pinnedCheckoutPath?: string | null;
}): TargetAdvanceResult {
  const normalizedBranch = input.targetBranch.replace(/^refs\/heads\//, "");
  const checkout = input.worktreeManager.inspectTargetCheckout(
    input.repoRoot,
    normalizedBranch,
    input.expectedTargetCommit,
    input.pinnedCheckoutPath,
  );
  if (!checkout.clean) {
    return {
      ok: false,
      mergedCommit: null,
      reason: checkout.reason ?? "target_not_clean",
      dirtyPaths: checkout.dirtyPaths,
      detail: checkout.detail,
      targetMoved: checkout.reason === "target_head_mismatch",
    };
  }

  if (checkout.checkedOutAt) {
    const ff = runGitSync(checkout.checkedOutAt, ["merge", "--ff-only", input.candidateCommit]);
    if (ff.status !== 0) {
      const currentHead = getHeadCommit(checkout.checkedOutAt);
      return {
        ok: false,
        mergedCommit: null,
        reason: "ff_merge_failed",
        detail: redactPotentialSecrets(ff.stderr.trim() || ff.stdout.trim() || "git merge --ff-only failed"),
        targetMoved: currentHead !== null && currentHead !== input.expectedTargetCommit,
      };
    }
    const afterHead = getHeadCommit(checkout.checkedOutAt);
    if (!afterHead || !isCommitAncestor(input.repoRoot, input.candidateCommit, afterHead)) {
      return {
        ok: false,
        mergedCommit: null,
        reason: "verify_target_failed",
        detail: "Candidate commit was not found in checked-out target history after ff-only merge",
      };
    }
    return { ok: true, mergedCommit: input.candidateCommit };
  }

  const ref = `refs/heads/${normalizedBranch}`;
  const upd = runGitSync(input.repoRoot, [
    "update-ref",
    ref,
    input.candidateCommit,
    input.expectedTargetCommit,
  ]);
  if (upd.status !== 0) {
    const currentHead = resolveBranchCommit(input.repoRoot, normalizedBranch);
    return {
      ok: false,
      mergedCommit: null,
      reason: "update_ref_failed",
      detail: redactPotentialSecrets(upd.stderr.trim() || "git update-ref failed"),
      targetMoved: currentHead !== null && currentHead !== input.expectedTargetCommit,
    };
  }
  const verifiedHead = resolveBranchCommit(input.repoRoot, normalizedBranch);
  if (!verifiedHead || !isCommitAncestor(input.repoRoot, input.candidateCommit, verifiedHead)) {
    return {
      ok: false,
      mergedCommit: null,
      reason: "verify_target_failed",
      detail: "Candidate commit was not found in target ref history after update-ref",
    };
  }
  return { ok: true, mergedCommit: input.candidateCommit };
}

export function integrationQueueKey(repoCommonDir: string, targetBranch: string): string {
  return `${normalizePathCmp(repoCommonDir)}::${targetBranch.replace(/^refs\/heads\//, "")}`;
}

export function isCandidateInTargetBranch(
  repoRoot: string,
  targetBranch: string,
  candidateCommit: string,
): boolean {
  const head = resolveBranchCommit(repoRoot, targetBranch);
  if (!head) return false;
  return head === candidateCommit || isCommitAncestor(repoRoot, candidateCommit, head);
}

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BaselineDraftInfo } from "@zimo/protocol";

export interface ParsedGitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  lockReason: string | null;
  bare: boolean;
}

export interface ManagedWorktreeRecord {
  taskId: string;
  repoRoot: string;
  repoCommonDir?: string;
  relativeSubdir?: string;
  targetBranch?: string;
  effectiveWorkspace?: string;
  path: string;
  branch: string;
  baseCommit: string;
  baselineSnapshotId?: string | null;
  createdAt: string;
}

export type RepoInspectionResult =
  | {
      isGitRepo: false;
      reason: "not_a_git_repository";
      detail?: string;
    }
  | {
      isGitRepo: true;
      repoRoot: string;
      repoCommonDir: string;
      relativeSubdir: string;
      currentBranch: string | null;
      detachedHead: boolean;
      hasCommits: boolean;
      targetBranch: string | null;
      baseCommit: string | null;
      errorReason?:
        | "empty_repository_no_baseline"
        | "detached_head_no_target_branch"
        | "target_branch_not_found"
        | "invalid_repo_identity"
        | "subdir_outside_repo";
      detail?: string;
    };

export interface LocalDraftStatus {
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  hasLocalChanges: boolean;
}

export interface BaselineSnapshotManifest {
  snapshotId: string;
  repoRoot: string;
  repoCommonDir: string;
  baseCommit: string;
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  includedUntrackedPaths: string[];
  patchSha256: string | null;
  fileHashes: Record<string, string>;
  snapshotSha256: string;
  createdAt: string;
}

export interface WorktreeOwnershipCheck {
  ok: boolean;
  reason?:
    | "missing_directory"
    | "outside_managed_root"
    | "not_in_git_worktree_list"
    | "repo_mismatch"
    | "branch_mismatch"
    | "subdir_escape"
    | "git_error";
  detail?: string;
  actualBranch?: string | null;
  actualCommonDir?: string | null;
}

export interface TargetCheckoutState {
  checkedOutAt: string | null;
  clean: boolean;
  dirtyPaths: string[];
  inProgressOps: string[];
  actualBranch: string | null;
  actualHead: string | null;
  reason?:
    | "target_branch_missing"
    | "target_branch_switched"
    | "target_dirty"
    | "target_git_op_in_progress"
    | "target_head_mismatch"
    | "git_error";
  detail?: string;
}

export interface RemoveWorktreeResult {
  removed: boolean;
  reason:
    | "removed"
    | "not_managed"
    | "outside_managed_root"
    | "dirty_worktree"
    | "locked_worktree"
    | "missing_directory"
    | "repo_mismatch"
    | "git_error";
  dirtyPaths?: string[];
  message?: string;
}

export function normalizePathCmp(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeCmp(p: string): string {
  return normalizePathCmp(p);
}

function resolveExistingAncestorRealpath(target: string): string {
  const abs = path.resolve(target);
  const missingParts: string[] = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realCursor = safeRealpath(cursor);
  return missingParts.length > 0 ? path.join(realCursor, ...missingParts) : realCursor;
}

function isWithinDir(candidate: string, root: string): boolean {
  const nc = normalizeCmp(resolveExistingAncestorRealpath(candidate));
  const nr = normalizeCmp(resolveExistingAncestorRealpath(root));
  if (nc === nr) return true;
  const sep = path.sep;
  return nc.startsWith(nr.endsWith(sep) ? nr : `${nr}${sep}`);
}

export function runGitSync(
  cwd: string,
  args: string[],
  timeout = 15_000,
): { status: number; stdout: string; stderr: string; error?: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error.message } : {}),
  };
}

function runGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = runGitSync(cwd, args);
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function resolveGitCommonDir(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--git-common-dir"]);
  if (res.status !== 0) {
    return null;
  }
  const raw = res.stdout.trim();
  if (!raw) {
    return null;
  }
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  return safeRealpath(resolved);
}

export function resolveGitDir(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--git-dir"]);
  if (res.status !== 0) {
    return null;
  }
  const raw = res.stdout.trim();
  if (!raw) {
    return null;
  }
  return safeRealpath(path.isAbsolute(raw) ? raw : path.resolve(cwd, raw));
}

export function resolveBranchCommit(repoRoot: string, branch: string): string | null {
  const ref = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
  const res = runGit(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

export function isCommitAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  const res = runGit(repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return res.status === 0;
}

export function getHeadCommit(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (res.status !== 0) return null;
  return res.stdout.trim() || null;
}

export function getCurrentBranchName(cwd: string): string | null {
  const res = runGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (res.status !== 0) return null;
  return res.stdout.trim() || null;
}

export function computeRepoHash(repoCommonDir: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizeCmp(repoCommonDir))
    .digest("hex")
    .slice(0, 12);
}

export function normalizeGitRelPath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function inspectGitRepo(
  workspacePath: string,
  requestedTargetBranch?: string | null,
): RepoInspectionResult {
  const realWorkspace = safeRealpath(workspacePath);
  const topRes = runGit(realWorkspace, ["rev-parse", "--show-toplevel"]);
  if (topRes.status !== 0) {
    return {
      isGitRepo: false,
      reason: "not_a_git_repository",
      detail: topRes.stderr.trim() || undefined,
    };
  }
  const rawTop = topRes.stdout.trim();
  const repoRoot = safeRealpath(rawTop);
  const repoCommonDir = resolveGitCommonDir(realWorkspace);
  if (!repoCommonDir) {
    return {
      isGitRepo: true,
      repoRoot,
      repoCommonDir: repoRoot,
      relativeSubdir: "",
      currentBranch: null,
      detachedHead: false,
      hasCommits: false,
      targetBranch: null,
      baseCommit: null,
      errorReason: "invalid_repo_identity",
      detail: "Failed to resolve git common directory",
    };
  }

  const rel = path.relative(repoRoot, realWorkspace);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return {
      isGitRepo: true,
      repoRoot,
      repoCommonDir,
      relativeSubdir: "",
      currentBranch: null,
      detachedHead: false,
      hasCommits: false,
      targetBranch: null,
      baseCommit: null,
      errorReason: "subdir_outside_repo",
      detail: `Workspace ${realWorkspace} is outside repository root ${repoRoot}`,
    };
  }
  const relativeSubdir = rel ? normalizeGitRelPath(rel) : "";

  const headCommit = getHeadCommit(realWorkspace);
  const currentBranch = getCurrentBranchName(realWorkspace);
  const detachedHead = currentBranch === null && headCommit !== null;

  if (!headCommit) {
    return {
      isGitRepo: true,
      repoRoot,
      repoCommonDir,
      relativeSubdir,
      currentBranch,
      detachedHead: false,
      hasCommits: false,
      targetBranch: requestedTargetBranch ?? currentBranch,
      baseCommit: null,
      errorReason: "empty_repository_no_baseline",
      detail: "Repository has no commits yet; create an initial commit before using isolated worktrees",
    };
  }

  const targetBranch = requestedTargetBranch?.trim() || currentBranch;
  if (!targetBranch) {
    return {
      isGitRepo: true,
      repoRoot,
      repoCommonDir,
      relativeSubdir,
      currentBranch: null,
      detachedHead,
      hasCommits: true,
      targetBranch: null,
      baseCommit: null,
      errorReason: "detached_head_no_target_branch",
      detail: "Repository HEAD is detached and no targetBranch was specified",
    };
  }

  const normalizedTarget = targetBranch.replace(/^refs\/heads\//, "");
  const targetCommit = resolveBranchCommit(repoRoot, normalizedTarget);
  if (!targetCommit) {
    return {
      isGitRepo: true,
      repoRoot,
      repoCommonDir,
      relativeSubdir,
      currentBranch,
      detachedHead,
      hasCommits: true,
      targetBranch: normalizedTarget,
      baseCommit: null,
      errorReason: "target_branch_not_found",
      detail: `Target local branch refs/heads/${normalizedTarget} does not exist`,
    };
  }

  return {
    isGitRepo: true,
    repoRoot,
    repoCommonDir,
    relativeSubdir,
    currentBranch,
    detachedHead,
    hasCommits: true,
    targetBranch: normalizedTarget,
    baseCommit: targetCommit,
  };
}

export function inspectLocalDrafts(cwd: string): LocalDraftStatus {
  const status = runGit(cwd, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (status.status !== 0) {
    return {
      stagedPaths: [],
      unstagedPaths: [],
      untrackedPaths: [],
      hasLocalChanges: false,
    };
  }
  const staged = new Set<string>();
  const unstaged = new Set<string>();
  const untracked = new Set<string>();
  const records = status.stdout.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    if (rec.length < 4) continue;
    const x = rec[0]!;
    const y = rec[1]!;
    const filePath = normalizeGitRelPath(rec.slice(3));
    if (x === "?" && y === "?") {
      untracked.add(filePath);
      continue;
    }
    if (x !== " " && x !== "?") {
      staged.add(filePath);
    }
    if (y !== " " && y !== "?") {
      unstaged.add(filePath);
    }
    if ((x === "R" || x === "C") && records[i + 1]) {
      const origPath = normalizeGitRelPath(records[++i]!);
      staged.add(origPath);
    }
  }
  const stagedPaths = [...staged].sort();
  const unstagedPaths = [...unstaged].sort();
  const untrackedPaths = [...untracked].sort();
  return {
    stagedPaths,
    unstagedPaths,
    untrackedPaths,
    hasLocalChanges:
      stagedPaths.length > 0 || unstagedPaths.length > 0 || untrackedPaths.length > 0,
  };
}

export function detectInProgressGitOps(gitDir: string): string[] {
  const ops: string[] = [];
  const checks: Array<[string, string]> = [
    ["MERGE_HEAD", "merge"],
    ["REBASE_HEAD", "rebase"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["BISECT_LOG", "bisect"],
    ["sequencer", "sequencer"],
  ];
  for (const [entry, label] of checks) {
    if (fs.existsSync(path.join(gitDir, entry)) && !ops.includes(label)) {
      ops.push(label);
    }
  }
  return ops;
}

function sha256Buf(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isSensitiveDraftPath(relPath: string): boolean {
  const norm = normalizeGitRelPath(relPath).toLowerCase();
  const base = path.posix.basename(norm);
  if (base === ".env.example" || base === ".env.sample" || base === ".env.template") {
    return false;
  }
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === "credentials.json" ||
    base === ".npmrc"
  );
}

export function detectSensitivePaths(paths: readonly string[]): string[] {
  return paths.filter(isSensitiveDraftPath);
}

export function createBaselineSnapshot(input: {
  repoRoot: string;
  repoCommonDir: string;
  baseCommit: string;
  snapshotDir: string;
  snapshotId: string;
  drafts: LocalDraftStatus;
  relativeSubdir: string;
  includePaths?: readonly string[];
}): BaselineSnapshotManifest {
  const realRepo = safeRealpath(input.repoRoot);
  fs.mkdirSync(input.snapshotDir, { recursive: true });

  const allowSet = input.includePaths?.length
    ? new Set(input.includePaths.map(normalizeGitRelPath))
    : null;

  const trackedPaths = [...new Set([...input.drafts.stagedPaths, ...input.drafts.unstagedPaths])]
    .filter((p) => !allowSet || allowSet.has(p))
    .sort();
  const includedUntrackedPaths = input.drafts.untrackedPaths
    .filter((p) => !allowSet || allowSet.has(p))
    .sort();

  const selected = new Set([...trackedPaths, ...includedUntrackedPaths]);
  if (allowSet && [...allowSet].some(name => !selected.has(name))) throw new Error("Unknown draft path");
  for (const name of selected) {
    if (isSensitiveDraftPath(name) || (input.relativeSubdir && !name.startsWith(input.relativeSubdir + "/")) ||
        name.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase()))) {
      throw new Error("Unsafe draft path");
    }
    const full = path.join(realRepo, name);
    if (fs.lstatSync(full, { throwIfNoEntry: false }) &&
        (!fs.lstatSync(full).isFile() || fs.realpathSync.native(full) !== full)) throw new Error("Unsafe draft source");
  }
  const fileHashes: Record<string, string> = Object.create(null);
  let patchSha256: string | null = null;

  if (trackedPaths.length > 0) {
    const diffRes = spawnSync(
      "git",
      ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", "HEAD", "--", ...trackedPaths],
      {
        cwd: realRepo,
        encoding: null,
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    if ((diffRes.status ?? 1) !== 0) {
      throw new Error(`Failed to capture baseline diff snapshot: ${diffRes.stderr?.toString("utf8") ?? ""}`);
    }
    const patchBuf = diffRes.stdout ?? Buffer.alloc(0);
    if (patchBuf.byteLength > 0) {
      fs.writeFileSync(path.join(input.snapshotDir, "tracked.patch"), patchBuf);
      patchSha256 = sha256Buf(patchBuf);
    }
    for (const rel of trackedPaths) {
      const full = path.join(realRepo, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        fileHashes[rel] = sha256Buf(fs.readFileSync(full));
      } else {
        fileHashes[rel] = "__deleted__";
      }
    }
  }

  const untrackedDir = path.join(input.snapshotDir, "untracked");
  for (const rel of includedUntrackedPaths) {
    const src = path.join(realRepo, rel);
    const realSrc = fs.realpathSync.native(src);
    if (realSrc !== src || !fs.statSync(realSrc).isFile()) throw new Error("Unsafe draft source");
    const dest = path.join(untrackedDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const data = fs.readFileSync(realSrc);
    fs.writeFileSync(dest, data);
    fileHashes[rel] = sha256Buf(data);
  }

  const digestSource = JSON.stringify({
    baseCommit: input.baseCommit,
    patchSha256,
    fileHashes,
  });
  const manifest: BaselineSnapshotManifest = {
    snapshotId: input.snapshotId,
    repoRoot: realRepo,
    repoCommonDir: input.repoCommonDir,
    baseCommit: input.baseCommit,
    stagedPaths: input.drafts.stagedPaths,
    unstagedPaths: input.drafts.unstagedPaths,
    untrackedPaths: input.drafts.untrackedPaths,
    includedUntrackedPaths,
    patchSha256,
    fileHashes,
    snapshotSha256: sha256Buf(digestSource),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(input.snapshotDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  return manifest;
}

export function applyBaselineSnapshot(worktreePath: string, snapshotDir: string, manifest: BaselineSnapshotManifest): void {
  const patchPath = path.join(snapshotDir, "tracked.patch");
  if (manifest.patchSha256) {
    if (sha256Buf(fs.readFileSync(patchPath)) !== manifest.patchSha256) throw new Error("Draft patch changed");
    const apply = runGit(worktreePath, ["apply", "--binary", "--", patchPath]);
    if (apply.status !== 0) throw new Error("Failed to apply draft patch");
  }
  for (const rel of manifest.includedUntrackedPaths) {
    const src = path.join(snapshotDir, "untracked", rel);
    const dest = path.resolve(worktreePath, rel);
    if (!isWithinDir(dest, worktreePath) || fs.realpathSync.native(src) !== src) throw new Error("Unsafe draft path");
    let dir = worktreePath;
    for (const part of rel.split("/").slice(0, -1)) {
      dir = path.join(dir, part);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir);
      if (fs.realpathSync.native(dir) !== dir) throw new Error("Unsafe draft destination");
    }
    const data = fs.readFileSync(src);
    if (sha256Buf(data) !== manifest.fileHashes[rel]) throw new Error("Draft changed");
    fs.writeFileSync(dest, data, { flag: "wx" });
  }
}

export function findBaselineSnapshotLeakage(
  wt: ManagedWorktreeRecord,
  headCommit: string,
  baseline: BaselineDraftInfo | null | undefined,
  changedFiles: string[],
): string[] {
  if (!baseline?.snapshotPath || !baseline.snapshotId || wt.baselineSnapshotId !== baseline.snapshotId ||
      !baseline.snapshotPaths) throw new Error("Missing snapshot");
  const file = path.join(baseline.snapshotPath, "manifest.json");
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || fs.realpathSync.native(file) !== file) throw new Error("Unsafe manifest");
  const { snapshotId, baseCommit, patchSha256, fileHashes } = JSON.parse(fs.readFileSync(file, "utf8")) as BaselineSnapshotManifest;
  if (snapshotId !== baseline.snapshotId || baseCommit !== wt.baseCommit ||
      JSON.stringify(Object.keys(fileHashes).sort()) !== JSON.stringify([...baseline.snapshotPaths].sort()) ||
      sha256Buf(JSON.stringify({ baseCommit, patchSha256, fileHashes })) !== baseline.snapshotSha256) {
    throw new Error("Invalid snapshot");
  }
  const normalize = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;
  const reserved = new Set(baseline.snapshotPaths.map(normalize));
  const hashes = new Set(Object.values(fileHashes));
  return changedFiles.filter(rel => {
    if (reserved.has(normalize(rel))) return true;
    const full = path.join(wt.path, rel);
    const entry = runGit(wt.path, ["--literal-pathspecs", "ls-tree", "-z", headCommit, "--", rel]);
    if (entry.status !== 0) throw new Error("Cannot inspect delivery");
    if (!entry.stdout) return false;
    const blob = spawnSync("git", ["cat-file", "blob", headCommit + ":" + rel], {
      cwd: wt.path, windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    });
    if (blob.status !== 0 || !fs.lstatSync(full).isFile() || fs.realpathSync.native(full) !== full) throw new Error("Unsafe delivery");
    const data = fs.readFileSync(full);
    return (blob.stdout.length > 0 && hashes.has(sha256Buf(blob.stdout))) || (data.length > 0 && hashes.has(sha256Buf(data)));
  });
}

export function buildBaselineDraftInfo(
  repo: Extract<RepoInspectionResult, { isGitRepo: true }>,
  drafts: LocalDraftStatus,
  snapshot?: { snapshotId: string; snapshotPath: string; snapshotSha256: string; snapshotPaths: string[] } | null,
): BaselineDraftInfo {
  const warnings: string[] = [];
  if (drafts.hasLocalChanges) {
    const parts: string[] = [];
    if (drafts.stagedPaths.length > 0) parts.push(`${drafts.stagedPaths.length} staged`);
    if (drafts.unstagedPaths.length > 0) parts.push(`${drafts.unstagedPaths.length} unstaged`);
    if (drafts.untrackedPaths.length > 0) parts.push(`${drafts.untrackedPaths.length} untracked`);
    warnings.push(
      snapshot
        ? `Private baseline snapshot ${snapshot.snapshotId} captured (${parts.join(", ")}); main working tree and index unchanged; snapshot drafts must not enter auto-merge.`
        : `Task starts from committed baseline ${repo.baseCommit?.slice(0, 12)} on ${repo.targetBranch}; local changes not included (${parts.join(", ")}).`,
    );
  }
  return {
    repoRoot: repo.repoRoot,
    repoCommonDir: repo.repoCommonDir,
    relativeSubdir: repo.relativeSubdir,
    targetBranch: repo.targetBranch ?? "",
    baseCommit: repo.baseCommit ?? "",
    stagedPaths: drafts.stagedPaths,
    unstagedPaths: drafts.unstagedPaths,
    untrackedPaths: drafts.untrackedPaths,
    hasLocalChanges: drafts.hasLocalChanges,
    warnings,
    ...(snapshot
      ? {
          snapshotId: snapshot.snapshotId,
          snapshotPath: snapshot.snapshotPath,
          snapshotSha256: snapshot.snapshotSha256,
          snapshotPaths: snapshot.snapshotPaths,
        }
      : {
          snapshotId: null,
          snapshotPath: null,
          snapshotSha256: null,
        }),
  };
}

/** Parses `git worktree list --porcelain -z` safely across spaces and Windows paths. */
export function parseWorktreeListPorcelainZ(output: string): ParsedGitWorktree[] {
  const records = output.split("\0");
  const list: ParsedGitWorktree[] = [];
  let current: ParsedGitWorktree | null = null;

  for (const raw of records) {
    if (!raw) {
      if (current) {
        list.push(current);
        current = null;
      }
      continue;
    }
    if (raw.startsWith("worktree ")) {
      if (current) list.push(current);
      current = {
        path: raw.slice("worktree ".length),
        head: null,
        branch: null,
        locked: false,
        lockReason: null,
        bare: false,
      };
    } else if (current) {
      if (raw.startsWith("HEAD ")) {
        current.head = raw.slice("HEAD ".length);
      } else if (raw.startsWith("branch ")) {
        current.branch = raw.slice("branch ".length);
      } else if (raw === "bare") {
        current.bare = true;
      } else if (raw === "locked") {
        current.locked = true;
      } else if (raw.startsWith("locked ")) {
        current.locked = true;
        current.lockReason = raw.slice("locked ".length);
      }
    }
  }
  if (current) list.push(current);
  return list;
}

/**
 * Safe Git Worktree manager following ComposioHQ/agent-orchestrator & Worktrunk rules:
 * - Only manages worktrees created inside `managedRoot` and recorded in `registry.json`.
 * - Refuses removal of unmanaged, dirty (modified/untracked), or locked worktrees.
 * - Never runs `--force`, never merges, and never pushes.
 */
export class GitWorktreeManager {
  readonly managedRoot: string;
  private readonly registryPath: string;

  constructor(managedRoot: string) {
    this.managedRoot = path.resolve(managedRoot);
    this.registryPath = path.join(this.managedRoot, "registry.json");
  }

  private readRegistry(): ManagedWorktreeRecord[] {
    if (!fs.existsSync(this.registryPath)) {
      return [];
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.registryPath, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as ManagedWorktreeRecord[]) : [];
    } catch {
      return [];
    }
  }

  private writeRegistry(records: ManagedWorktreeRecord[]): void {
    fs.mkdirSync(this.managedRoot, { recursive: true });
    fs.writeFileSync(this.registryPath, JSON.stringify(records, null, 2), "utf8");
  }

  listManaged(): ManagedWorktreeRecord[] {
    return this.readRegistry();
  }

  listGitWorktrees(repoRoot: string): ParsedGitWorktree[] {
    const res = runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
    if (res.status !== 0) {
      throw new Error(`git worktree list failed: ${res.stderr.trim()}`);
    }
    return parseWorktreeListPorcelainZ(res.stdout);
  }

  createForTask(input: {
    repoRoot: string;
    repoCommonDir?: string;
    relativeSubdir?: string;
    targetBranch?: string;
    taskId: string;
    baseCommit?: string;
    branch?: string;
    baselineSnapshotId?: string | null;
  }): ManagedWorktreeRecord {
    const canonicalRepo = safeRealpath(input.repoRoot);
    const repoCommonDir = input.repoCommonDir
      ? safeRealpath(input.repoCommonDir)
      : (resolveGitCommonDir(canonicalRepo) ?? canonicalRepo);
    const relativeSubdir = input.relativeSubdir
      ? normalizeGitRelPath(input.relativeSubdir)
      : "";
    const rev = runGit(canonicalRepo, ["rev-parse", "--verify", `${input.baseCommit ?? "HEAD"}^{commit}`]);
    if (rev.status !== 0) {
      throw new Error(`Failed to resolve base commit: ${rev.stderr.trim()}`);
    }
    const baseCommit = rev.stdout.trim();
    const targetBranch =
      input.targetBranch?.replace(/^refs\/heads\//, "") ??
      getCurrentBranchName(canonicalRepo) ??
      undefined;
    const repoHash = computeRepoHash(repoCommonDir);
    const safeTaskId = input.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const targetPath = path.join(this.managedRoot, repoHash, safeTaskId);
    if (!isWithinDir(targetPath, this.managedRoot)) {
      throw new Error(`Refusing worktree path outside managed root: ${targetPath}`);
    }
    const branch = input.branch ?? `zimo/${safeTaskId}`;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    const existing = this.readRegistry().find((r) => r.taskId === input.taskId);
    if (existing) {
      const check = this.verifyOwnership(existing, repoCommonDir);
      if (!check.ok) {
        throw new Error(
          `Existing managed worktree for ${input.taskId} failed ownership check (${check.reason}): ${check.detail ?? ""}`,
        );
      }
      return existing;
    }

    const existingBranchRef = resolveBranchCommit(canonicalRepo, branch);
    if (existingBranchRef) {
      throw new Error(
        `Managed branch refs/heads/${branch} already exists without a registry record; refusing to overwrite`,
      );
    }

    const add = runGit(canonicalRepo, [
      "worktree",
      "add",
      "-b",
      branch,
      targetPath,
      baseCommit,
    ]);
    if (add.status !== 0) {
      throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
    }

    const realWtPath = fs.existsSync(targetPath) ? safeRealpath(targetPath) : targetPath;
    const effectiveWorkspace = relativeSubdir
      ? path.resolve(realWtPath, relativeSubdir)
      : realWtPath;
    if (!isWithinDir(effectiveWorkspace, realWtPath)) {
      throw new Error(`Refusing worktree subdir outside worktree root: ${relativeSubdir}`);
    }

    const record: ManagedWorktreeRecord = {
      taskId: input.taskId,
      repoRoot: canonicalRepo,
      repoCommonDir,
      relativeSubdir,
      ...(targetBranch ? { targetBranch } : {}),
      effectiveWorkspace,
      path: realWtPath,
      branch,
      baseCommit,
      ...(input.baselineSnapshotId !== undefined
        ? { baselineSnapshotId: input.baselineSnapshotId }
        : {}),
      createdAt: new Date().toISOString(),
    };
    const next = this.readRegistry().filter((r) => r.taskId !== input.taskId);
    next.push(record);
    this.writeRegistry(next);
    return record;
  }

  verifyOwnership(
    record: Pick<ManagedWorktreeRecord, "taskId" | "repoRoot" | "repoCommonDir" | "path" | "branch" | "relativeSubdir">,
    expectedRepoCommonDir?: string,
  ): WorktreeOwnershipCheck {
    if (!isWithinDir(record.path, this.managedRoot)) {
      return {
        ok: false,
        reason: "outside_managed_root",
        detail: `Path ${record.path} is outside managedRoot ${this.managedRoot}`,
      };
    }
    if (!fs.existsSync(record.path)) {
      return {
        ok: false,
        reason: "missing_directory",
        detail: `Managed worktree directory is missing: ${record.path}`,
      };
    }
    const wantCommon = expectedRepoCommonDir ?? record.repoCommonDir ?? resolveGitCommonDir(record.repoRoot);
    const actualCommon = resolveGitCommonDir(record.path);
    if (!actualCommon || !wantCommon || normalizeCmp(actualCommon) !== normalizeCmp(wantCommon)) {
      return {
        ok: false,
        reason: "repo_mismatch",
        actualCommonDir: actualCommon,
        detail: `Worktree ${record.path} belongs to repo ${actualCommon ?? "unknown"}, expected ${wantCommon ?? "unknown"}`,
      };
    }
    const actualBranch = getCurrentBranchName(record.path);
    if (actualBranch !== record.branch) {
      return {
        ok: false,
        reason: "branch_mismatch",
        actualBranch,
        actualCommonDir: actualCommon,
        detail: `Worktree ${record.path} is on branch ${actualBranch ?? "DETACHED"}, expected ${record.branch}`,
      };
    }
    try {
      const worktrees = this.listGitWorktrees(record.path);
      const match = worktrees.find(
        (wt) => normalizeCmp(wt.path) === normalizeCmp(record.path),
      );
      if (!match) {
        return {
          ok: false,
          reason: "not_in_git_worktree_list",
          actualBranch,
          actualCommonDir: actualCommon,
          detail: `Worktree ${record.path} is not registered in git worktree list`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        reason: "git_error",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    if (record.relativeSubdir) {
      const subPath = path.resolve(record.path, record.relativeSubdir);
      if (!isWithinDir(subPath, record.path)) {
        return {
          ok: false,
          reason: "subdir_escape",
          detail: `Relative subdir escapes worktree: ${record.relativeSubdir}`,
        };
      }
      if (fs.existsSync(subPath)) {
        const realSub = safeRealpath(subPath);
        if (!isWithinDir(realSub, safeRealpath(record.path))) {
          return {
            ok: false,
            reason: "subdir_escape",
            detail: `Relative subdir symlink escapes worktree: ${record.relativeSubdir}`,
          };
        }
      }
    }
    return { ok: true, actualBranch, actualCommonDir: actualCommon };
  }

  inspectTargetCheckout(
    repoRoot: string,
    targetBranch: string,
    expectedCommit?: string | null,
    pinnedCheckoutPath?: string | null,
  ): TargetCheckoutState {
    const normalizedBranch = targetBranch.replace(/^refs\/heads\//, "");
    const branchRef = `refs/heads/${normalizedBranch}`;
    const branchHead = resolveBranchCommit(repoRoot, normalizedBranch);
    if (!branchHead) {
      return {
        checkedOutAt: null,
        clean: false,
        dirtyPaths: [],
        inProgressOps: [],
        actualBranch: null,
        actualHead: null,
        reason: "target_branch_missing",
        detail: `Target branch ${branchRef} does not exist`,
      };
    }

    let worktrees: ParsedGitWorktree[];
    try {
      worktrees = this.listGitWorktrees(repoRoot);
    } catch (err) {
      return {
        checkedOutAt: null,
        clean: false,
        dirtyPaths: [],
        inProgressOps: [],
        actualBranch: null,
        actualHead: branchHead,
        reason: "git_error",
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    const match = worktrees.find((wt) => wt.branch === branchRef && !wt.bare);
    if (!match) {
      if (pinnedCheckoutPath && fs.existsSync(pinnedCheckoutPath)) {
        const actualPinnedBranch = getCurrentBranchName(pinnedCheckoutPath);
        if (actualPinnedBranch !== normalizedBranch) {
          return {
            checkedOutAt: safeRealpath(pinnedCheckoutPath),
            clean: false,
            dirtyPaths: [],
            inProgressOps: [],
            actualBranch: actualPinnedBranch,
            actualHead: getHeadCommit(pinnedCheckoutPath),
            reason: "target_branch_switched",
            detail: `Target checkout ${pinnedCheckoutPath} switched to ${actualPinnedBranch ?? "DETACHED"} (expected ${normalizedBranch})`,
          };
        }
      }
      if (expectedCommit && branchHead !== expectedCommit) {
        return {
          checkedOutAt: null,
          clean: false,
          dirtyPaths: [],
          inProgressOps: [],
          actualBranch: normalizedBranch,
          actualHead: branchHead,
          reason: "target_head_mismatch",
          detail: `Target branch moved from ${expectedCommit.slice(0, 12)} to ${branchHead.slice(0, 12)}`,
        };
      }
      return {
        checkedOutAt: null,
        clean: true,
        dirtyPaths: [],
        inProgressOps: [],
        actualBranch: normalizedBranch,
        actualHead: branchHead,
      };
    }

    const wtPath = safeRealpath(match.path);
    const actualBranch = getCurrentBranchName(wtPath);
    if (actualBranch !== normalizedBranch) {
      return {
        checkedOutAt: wtPath,
        clean: false,
        dirtyPaths: [],
        inProgressOps: [],
        actualBranch,
        actualHead: getHeadCommit(wtPath),
        reason: "target_branch_switched",
        detail: `Target checkout ${wtPath} switched to ${actualBranch ?? "DETACHED"} (expected ${normalizedBranch})`,
      };
    }

    const gitDir = resolveGitDir(wtPath);
    const inProgressOps = gitDir ? detectInProgressGitOps(gitDir) : [];
    if (inProgressOps.length > 0) {
      return {
        checkedOutAt: wtPath,
        clean: false,
        dirtyPaths: [],
        inProgressOps,
        actualBranch,
        actualHead: getHeadCommit(wtPath),
        reason: "target_git_op_in_progress",
        detail: `Target checkout ${wtPath} has in-progress git operation(s): ${inProgressOps.join(", ")}`,
      };
    }

    const drafts = inspectLocalDrafts(wtPath);
    const dirtyPaths = [...new Set([...drafts.stagedPaths, ...drafts.unstagedPaths, ...drafts.untrackedPaths])].sort();
    if (dirtyPaths.length > 0) {
      return {
        checkedOutAt: wtPath,
        clean: false,
        dirtyPaths,
        inProgressOps: [],
        actualBranch,
        actualHead: getHeadCommit(wtPath),
        reason: "target_dirty",
        detail: `Target checkout ${wtPath} has local changes: ${dirtyPaths.slice(0, 8).join(", ")}`,
      };
    }

    const actualHead = getHeadCommit(wtPath);
    if (expectedCommit && actualHead !== expectedCommit) {
      return {
        checkedOutAt: wtPath,
        clean: false,
        dirtyPaths: [],
        inProgressOps: [],
        actualBranch,
        actualHead,
        reason: "target_head_mismatch",
        detail: `Target checkout HEAD moved from ${expectedCommit.slice(0, 12)} to ${actualHead?.slice(0, 12) ?? "unknown"}`,
      };
    }

    return {
      checkedOutAt: wtPath,
      clean: true,
      dirtyPaths: [],
      inProgressOps: [],
      actualBranch,
      actualHead,
    };
  }

  createIntegrationWorktree(input: {
    repoRoot: string;
    repoCommonDir: string;
    targetBranch: string;
    baseCommit: string;
    id: string;
  }): string {
    const repoHash = computeRepoHash(input.repoCommonDir);
    const branchHash = crypto
      .createHash("sha256")
      .update(input.targetBranch)
      .digest("hex")
      .slice(0, 8);
    const safeId = input.id.replace(/[^a-zA-Z0-9._-]/g, "_");
    const wtPath = path.join(this.managedRoot, repoHash, `__integration_${branchHash}_${safeId}`);
    if (!isWithinDir(wtPath, this.managedRoot)) {
      throw new Error(`Refusing integration worktree outside managed root: ${wtPath}`);
    }
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    if (fs.existsSync(wtPath)) {
      this.cleanupIntegrationWorktree(input.repoRoot, wtPath);
    }
    const add = runGit(input.repoRoot, [
      "worktree",
      "add",
      "--detach",
      wtPath,
      input.baseCommit,
    ]);
    if (add.status !== 0) {
      throw new Error(`Failed to create temporary integration worktree: ${add.stderr.trim()}`);
    }
    return safeRealpath(wtPath);
  }

  cleanupIntegrationWorktree(repoRoot: string, wtPath: string): void {
    if (!isWithinDir(wtPath, this.managedRoot)) {
      return;
    }
    if (fs.existsSync(wtPath)) {
      const gitDir = resolveGitDir(wtPath);
      if (gitDir && fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
        runGit(wtPath, ["merge", "--abort"]);
      }
      runGit(wtPath, ["reset", "--hard", "HEAD"]);
      runGit(wtPath, ["clean", "-fd"]);
      const rm = runGit(repoRoot, ["worktree", "remove", wtPath]);
      if (rm.status !== 0 && fs.existsSync(wtPath)) {
        try {
          runGit(repoRoot, ["worktree", "prune"]);
        } catch {
          // ignore prune error
        }
      }
    }
  }

  removeForTask(taskId: string): RemoveWorktreeResult {
    const records = this.readRegistry();
    const record = records.find((r) => r.taskId === taskId);
    if (!record) {
      return { removed: false, reason: "not_managed" };
    }
    if (!isWithinDir(record.path, this.managedRoot)) {
      return {
        removed: false,
        reason: "outside_managed_root",
        message: `Path ${record.path} is outside managedRoot ${this.managedRoot}`,
      };
    }
    if (!fs.existsSync(record.path)) {
      return { removed: false, reason: "missing_directory" };
    }
    if (record.repoCommonDir) {
      const actualCommon = resolveGitCommonDir(record.path);
      if (!actualCommon || normalizeCmp(actualCommon) !== normalizeCmp(record.repoCommonDir)) {
        return {
          removed: false,
          reason: "repo_mismatch",
          message: `Worktree repo identity mismatch: expected ${record.repoCommonDir}, got ${actualCommon ?? "unknown"}`,
        };
      }
    }

    const worktrees = this.listGitWorktrees(record.repoRoot);
    const match = worktrees.find(
      (wt) => normalizeCmp(wt.path) === normalizeCmp(record.path),
    );
    if (match?.locked) {
      return {
        removed: false,
        reason: "locked_worktree",
        message: match.lockReason ?? "Worktree is locked",
      };
    }

    const drafts = inspectLocalDrafts(record.path);
    const dirtyPaths = [...new Set([...drafts.stagedPaths, ...drafts.unstagedPaths, ...drafts.untrackedPaths])].sort();
    if (dirtyPaths.length > 0) {
      return {
        removed: false,
        reason: "dirty_worktree",
        dirtyPaths,
        message: "Preserving worktree with uncommitted or untracked changes",
      };
    }

    // Never pass --force; preserve any unexpected state and keep task branch intact.
    const rm = runGit(record.repoRoot, ["worktree", "remove", record.path]);
    if (rm.status !== 0) {
      return {
        removed: false,
        reason: "git_error",
        message: rm.stderr.trim() || "git worktree remove failed",
      };
    }

    this.writeRegistry(records.filter((r) => r.taskId !== taskId));
    return { removed: true, reason: "removed" };
  }
}

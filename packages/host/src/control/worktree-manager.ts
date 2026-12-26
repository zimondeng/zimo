import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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
  path: string;
  branch: string;
  baseCommit: string;
  createdAt: string;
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
    | "git_error";
  dirtyPaths?: string[];
  message?: string;
}

function normalizeCmp(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinDir(candidate: string, root: string): boolean {
  const nc = normalizeCmp(candidate);
  const nr = normalizeCmp(root);
  if (nc === nr) return true;
  const sep = path.sep;
  return nc.startsWith(nr.endsWith(sep) ? nr : `${nr}${sep}`);
}

function runGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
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
    taskId: string;
    baseCommit?: string;
    branch?: string;
  }): ManagedWorktreeRecord {
    const canonicalRepo = fs.realpathSync(input.repoRoot);
    const rev = runGit(canonicalRepo, ["rev-parse", input.baseCommit ?? "HEAD"]);
    if (rev.status !== 0) {
      throw new Error(`Failed to resolve base commit: ${rev.stderr.trim()}`);
    }
    const baseCommit = rev.stdout.trim();
    const repoHash = crypto
      .createHash("sha256")
      .update(normalizeCmp(canonicalRepo))
      .digest("hex")
      .slice(0, 12);
    const safeTaskId = input.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const targetPath = path.join(this.managedRoot, repoHash, safeTaskId);
    if (!isWithinDir(targetPath, this.managedRoot)) {
      throw new Error(`Refusing worktree path outside managed root: ${targetPath}`);
    }
    const branch = input.branch ?? `zimo/${safeTaskId}`;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    const existing = this.readRegistry().find((r) => r.taskId === input.taskId);
    if (existing && fs.existsSync(existing.path)) {
      return existing;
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

    const record: ManagedWorktreeRecord = {
      taskId: input.taskId,
      repoRoot: canonicalRepo,
      path: fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : targetPath,
      branch,
      baseCommit,
      createdAt: new Date().toISOString(),
    };
    const next = this.readRegistry().filter((r) => r.taskId !== input.taskId);
    next.push(record);
    this.writeRegistry(next);
    return record;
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

    const status = runGit(record.path, [
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain",
      "--untracked-files=all",
    ]);
    if (status.status !== 0) {
      return {
        removed: false,
        reason: "git_error",
        message: status.stderr.trim() || "git status failed",
      };
    }
    const dirtyPaths = status.stdout
      .split(/\r?\n/)
      .filter((line) => line.length >= 4)
      .map((line) => line.slice(3).trim());
    if (dirtyPaths.length > 0) {
      return {
        removed: false,
        reason: "dirty_worktree",
        dirtyPaths,
        message: "Preserving worktree with uncommitted or untracked changes",
      };
    }

    // Never pass --force; preserve any unexpected state.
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

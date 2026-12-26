import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { terminateProcessTree } from "../adapters/process-utils.js";

export interface ReworkFeedbackCheckInput {
  feedbackDispatchId: string | null;
  latestDispatchId: string | null;
  latestDispatchStatus?: string | null;
  taskStatus: string | null;
  expectedOwnerConversationId?: string | null;
  currentOwnerConversationId?: string | null;
}

export interface ReworkFeedbackCheckResult {
  stale: boolean;
  reason:
    | "task_cancelled"
    | "task_done"
    | "already_fixed"
    | "superseded_dispatch"
    | "owner_changed"
    | null;
}

/**
 * Pure staleness guard inspired by ComposioHQ/agent-orchestrator `QueuedNudgeStale`.
 * Drops outdated rework prompts when a task is already cancelled/done, a newer
 * execution fixed/superseded the old attempt, or session ownership changed.
 */
export function evaluateReworkFeedback(
  input: ReworkFeedbackCheckInput,
): ReworkFeedbackCheckResult {
  if (
    input.expectedOwnerConversationId &&
    input.currentOwnerConversationId &&
    input.expectedOwnerConversationId !== input.currentOwnerConversationId
  ) {
    return { stale: true, reason: "owner_changed" };
  }
  const taskStatus = input.taskStatus?.toUpperCase() ?? null;
  if (taskStatus === "CANCELLED") {
    return { stale: true, reason: "task_cancelled" };
  }
  if (taskStatus === "DONE") {
    return { stale: true, reason: "task_done" };
  }
  if (
    input.feedbackDispatchId &&
    input.latestDispatchId &&
    input.feedbackDispatchId !== input.latestDispatchId
  ) {
    const latestStatus = input.latestDispatchStatus?.toUpperCase() ?? null;
    if (latestStatus === "SUCCEEDED") {
      return { stale: true, reason: "already_fixed" };
    }
    return { stale: true, reason: "superseded_dispatch" };
  }
  return { stale: false, reason: null };
}

export interface WorkspaceBaselineSnapshot {
  gitChecked: boolean;
  preExistingPaths: string[];
}

const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
const defaultGitOutputLimit = 1024 * 1024;

function gitPath(file: string): string {
  return file.replaceAll("\\", "/");
}

function parseStatus(stdout: string) {
  const changedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    // In -z mode a rename or copy lists the destination before the source.
    if (/[RC]/.test(code) && records[i + 1]) changedFiles.push(gitPath(records[++i]!));
    (code === "??" ? untrackedFiles : changedFiles).push(gitPath(record.slice(3)));
  }
  return { gitChecked: true, changedFiles, untrackedFiles };
}

function uncheckedStatus(): ReturnType<typeof parseStatus> {
  return { gitChecked: false, changedFiles: [], untrackedFiles: [] };
}

export async function readWorkspaceStatus(
  cwd: string,
  timeout: number,
  signal?: AbortSignal,
  maxOutputBytes = defaultGitOutputLimit,
): Promise<ReturnType<typeof parseStatus>> {
  if (signal?.aborted || !(timeout > 0) || !(maxOutputBytes > 0)) return uncheckedStatus();
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: ReturnType<typeof parseStatus>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fail);
      resolve(status);
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fail);
      void terminateProcessTree(child?.pid, null, 0).finally(() => resolve(uncheckedStatus()));
    };
    try {
      child = execFile(
        "git",
        statusArgs,
        { cwd, encoding: "utf8", maxBuffer: maxOutputBytes, windowsHide: true },
        (error, stdout) => {
          if (error || typeof stdout !== "string") fail();
          else finish(parseStatus(stdout));
        },
      );
    } catch {
      resolve(uncheckedStatus());
      return;
    }
    timer = setTimeout(fail, timeout);
    signal?.addEventListener("abort", fail, { once: true });
    child.on("error", fail);
  });
}

function baseline({ gitChecked, changedFiles, untrackedFiles }: ReturnType<typeof parseStatus>) {
  return { gitChecked, preExistingPaths: [...new Set([...changedFiles, ...untrackedFiles])].sort() };
}

export async function captureWorkspaceBaselineAsync(
  workspaceDir: string,
  signal?: AbortSignal,
): Promise<WorkspaceBaselineSnapshot> {
  return baseline(await readWorkspaceStatus(workspaceDir, 5_000, signal));
}

export function captureWorkspaceBaseline(workspaceDir: string): WorkspaceBaselineSnapshot {
  try {
    return baseline(parseStatus(execFileSync("git", statusArgs, {
      cwd: workspaceDir,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: defaultGitOutputLimit,
      windowsHide: true,
      stdio: "pipe",
    })));
  } catch {
    return { gitChecked: false, preExistingPaths: [] };
  }
}

export function computeBaselineDeltaPaths(
  baseline: WorkspaceBaselineSnapshot,
  currentChangedPaths: readonly string[],
  currentUntrackedPaths: readonly string[],
): string[] {
  const preExisting = new Set(baseline.preExistingPaths);
  const all = new Set(
    [...currentChangedPaths, ...currentUntrackedPaths].map((p) => p.replaceAll("\\", "/")),
  );
  return [...all].filter((p) => !preExisting.has(p)).sort();
}

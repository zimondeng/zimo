import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type {
  ActiveWorkerSnapshot,
  PendingApprovalInfo,
} from "../superagent/attention-gate.js";
import { style } from "./theme.js";

function formatElapsed(startedAtIso: string): string {
  const start = Date.parse(startedAtIso);
  if (Number.isNaN(start)) {
    return "0s";
  }
  const sec = Math.max(0, Math.floor((Date.now() - start) / 1_000));
  if (sec < 60) {
    return `${sec}s`;
  }
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${String(rem).padStart(2, "0")}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  return `${(bytes / 1024).toFixed(1)}KB`;
}

/**
 * Live sub-ACP worker progress and pending-approval banner.
 * Renders zero lines when idle so the transcript stays uncluttered.
 */
export class WorkerStatusPanel implements Component {
  private workers: ActiveWorkerSnapshot[] = [];
  private approvals: PendingApprovalInfo[] = [];

  setState(
    workers: readonly ActiveWorkerSnapshot[],
    approvals: readonly PendingApprovalInfo[],
  ): void {
    this.workers = [...workers];
    this.approvals = [...approvals];
  }

  invalidate(): void {
    // Dynamic live timestamps; no stale cache to clear.
  }

  render(width: number): readonly string[] {
    if (this.workers.length === 0 && this.approvals.length === 0) {
      return [];
    }

    const lines: string[] = [];
    if (width <= 0) return [];
    const framed = width >= 5;
    const innerWidth = framed ? width - 4 : width;

    if (this.workers.length > 0) {
      if (framed) {
        const header = truncateToWidth(`Active ACP Workers (${this.workers.length})`, width - 5, "…");
        const topFill = width - visibleWidth(header) - 5;
        lines.push(style.cyan(`┌─ ${header} ${"─".repeat(topFill)}┐`));
      }

      for (const w of this.workers) {
        const rolePart = w.role ? `/${w.role}` : "";
        const modePart = w.mode ? ` [${w.mode}]` : "";
        const elapsed = formatElapsed(w.startedAt);
        const activity = w.lastActivity ? ` · ${w.lastActivity}` : "";
        const perm = w.lastPermission ? ` · perm:${w.lastPermission}` : "";
        const bytes = w.progressBytes > 0 ? ` · ${formatBytes(w.progressBytes)}` : "";
        const raw = `● ${w.worker}${rolePart}${modePart} ${elapsed}${activity}${perm}${bytes}`;
        const body = truncateToWidth(raw.replace(/[\r\n\t]/g, " "), innerWidth, "…", true);
        lines.push(framed ? `${style.cyan("│")} ${body} ${style.cyan("│")}` : body);
      }

      if (framed) lines.push(style.cyan(`└${"─".repeat(width - 2)}┘`));
    }

    if (this.approvals.length > 0) {
      for (const apr of this.approvals) {
        const margin = width >= 3 ? " " : "";
        const msg = truncateToWidth(
          `! Approval waiting: ${apr.approvalId} (plan v${apr.planVersion ?? "?"}${apr.taskId ? `, task ${apr.taskId}` : ""}) — press Ctrl+O to review`,
          width - 2 * margin.length, "…", true,
        );
        lines.push(style.bgWarn(style.bold(style.brightYellow(`${margin}${msg}${margin}`))));
      }
    }

    return lines;
  }
}

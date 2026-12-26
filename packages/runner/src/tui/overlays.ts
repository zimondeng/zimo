import fs from "node:fs";
import {
  Box,
  SelectList,
  Text,
  type Component,
  type Focusable,
  type SelectItem,
} from "@earendil-works/pi-tui";
import type { PendingApprovalInfo } from "../superagent/attention-gate.js";
import { createSelectListTheme, style } from "./theme.js";

export type ApprovalAction =
  | "approve-merge-continue"
  | "approve-continue"
  | "approve-only"
  | "reject"
  | "dismiss";

export interface PickerOverlayOptions {
  title: string;
  subtitle?: string;
  items: SelectItem[];
  maxVisible?: number;
  hint?: string;
  onSelect: (item: SelectItem) => void;
  onCancel: () => void;
}

export class PickerOverlay implements Component, Focusable {
  focused = false;
  private readonly box: Box;
  private readonly list: SelectList;

  constructor(options: PickerOverlayOptions) {
    this.box = new Box(2, 1, style.bgOverlay);
    this.box.addChild(new Text(style.bold(style.brightCyan(options.title)), 0, 0));
    if (options.subtitle) {
      this.box.addChild(new Text(style.gray(options.subtitle), 0, 0));
    }
    this.box.addChild(new Text("", 0, 0));

    this.list = new SelectList(
      options.items,
      options.maxVisible ?? 10,
      createSelectListTheme(),
    );
    this.list.onSelect = options.onSelect;
    this.list.onCancel = options.onCancel;
    this.box.addChild(this.list);

    this.box.addChild(new Text("", 0, 0));
    this.box.addChild(
      new Text(
        style.dim(options.hint ?? "↑↓ move · Enter select · Esc cancel"),
        0,
        0,
      ),
    );
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }

  invalidate(): void {
    this.box.invalidate();
  }

  render(width: number): readonly string[] {
    return this.box.render(width);
  }
}

function readPlanPreview(planPath: string | null, maxLines = 16): string[] {
  if (!planPath) {
    return [];
  }
  try {
    if (!fs.existsSync(planPath)) {
      return [`(Plan file not found: ${planPath})`];
    }
    const raw = fs.readFileSync(planPath, "utf8");
    const lines = raw.split(/\r?\n/);
    if (lines.length <= maxLines) {
      return lines;
    }
    return [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more lines in ${planPath})`];
  } catch {
    return [`(Unable to read plan file: ${planPath})`];
  }
}

export interface ApprovalOverlayOptions {
  approval: PendingApprovalInfo;
  onDecision: (action: ApprovalAction) => void;
}

export class ApprovalOverlay implements Component, Focusable {
  focused = false;
  private readonly box: Box;
  private readonly list: SelectList;

  constructor(options: ApprovalOverlayOptions) {
    const a = options.approval;
    this.box = new Box(2, 1, style.bgOverlay);
    this.box.addChild(
      new Text(
        style.bold(style.brightYellow(`Human Approval Required — Plan v${a.planVersion ?? "?"}`)),
        0,
        0,
      ),
    );
    this.box.addChild(
      new Text(
        style.gray(
          `approvalId=${a.approvalId}${a.taskId ? ` · taskId=${a.taskId}` : ""}`,
        ),
        0,
        0,
      ),
    );
    if (a.planPath) {
      this.box.addChild(new Text(style.gray(`planPath=${a.planPath}`), 0, 0));
    }
    if (a.summary) {
      this.box.addChild(new Text("", 0, 0));
      this.box.addChild(new Text(a.summary, 0, 0));
    }

    const preview = readPlanPreview(a.planPath, 14);
    if (preview.length > 0) {
      this.box.addChild(new Text("", 0, 0));
      this.box.addChild(new Text(style.cyan("── Plan Preview ──"), 0, 0));
      for (const line of preview) {
        this.box.addChild(new Text(style.gray(line), 0, 0));
      }
    }

    this.box.addChild(new Text("", 0, 0));
    const items: SelectItem[] = [
      {
        value: "approve-continue",
        label: "Approve & Continue",
        description: "Approve plan (privileged CLI) and tell Superagent to proceed",
      },
      {
        value: "approve-merge-continue",
        label: "Approve, Authorize Auto-Merge & Continue",
        description: "Approve plan and grant local squash auto-merge for this task's target branch",
      },
      {
        value: "approve-only",
        label: "Approve Only",
        description: "Approve plan without sending a follow-up prompt",
      },
      {
        value: "reject",
        label: "Reject Plan",
        description: "Reject plan and block workspace-write dispatch",
      },
      {
        value: "dismiss",
        label: "Dismiss",
        description: "Keep pending (reopen later with Ctrl+O or /approve)",
      },
    ];

    this.list = new SelectList(items, 5, createSelectListTheme());
    this.list.onSelect = (item) => {
      options.onDecision(item.value as ApprovalAction);
    };
    this.list.onCancel = () => {
      options.onDecision("dismiss");
    };
    this.box.addChild(this.list);

    this.box.addChild(new Text("", 0, 0));
    this.box.addChild(
      new Text(
        style.dim("↑↓ move · Enter confirm · Esc dismiss (runs via privileged CLI HostClient)"),
        0,
        0,
      ),
    );
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }

  invalidate(): void {
    this.box.invalidate();
  }

  render(width: number): readonly string[] {
    return this.box.render(width);
  }
}

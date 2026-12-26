import type { ChannelPlatform } from "@zimo/protocol";

export interface ParsedApprovalAction {
  decision: "APPROVED" | "REJECTED";
  approvalId: string;
  planVersion?: number;
  comment?: string;
}

export interface InboundChannelEvent {
  platform: ChannelPlatform;
  externalMessageId: string;
  externalUserId: string;
  externalChatId: string;
  isGroup: boolean;
  kind: "text" | "approval_callback";
  text?: string;
  callbackId?: string;
  approvalAction?: ParsedApprovalAction;
  rawReplyContext?: unknown;
  receivedAt: string;
}

export interface OutboundApprovalCard {
  approvalId: string;
  taskId: string;
  planVersion: number;
  planPath?: string;
  summary?: string;
  expiresAt?: string | null;
  action?: string;
}

export interface ChannelAdapter {
  readonly platform: ChannelPlatform;
  start(onEvent: (event: InboundChannelEvent) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  sendText(
    chatId: string,
    text: string,
    replyContext?: unknown,
  ): Promise<void>;
  sendApprovalCard(
    chatId: string,
    card: OutboundApprovalCard,
    replyContext?: unknown,
  ): Promise<void>;
  answerCallback?(callbackId: string, text: string): Promise<void>;
}

export type ChannelTextCommand =
  | { type: "bind"; code: string }
  | {
      type: "approval";
      decision: "APPROVED" | "REJECTED";
      approvalId: string;
      planVersion?: number;
      comment?: string;
    }
  | { type: "status"; taskId?: string }
  | { type: "tasks" }
  | { type: "cancel"; taskId: string }
  | { type: "help" }
  | { type: "prompt"; text: string };

const CALLBACK_DATA_RE = /^zimo:(approve|reject):([^:\s]+):v([1-9]\d*)$/i;

export function formatApprovalCallbackData(
  decision: "APPROVED" | "REJECTED",
  approvalId: string,
  planVersion: number,
): string {
  const verb = decision === "APPROVED" ? "approve" : "reject";
  return `zimo:${verb}:${approvalId}:v${planVersion}`;
}

export function parseApprovalCallbackData(
  raw: string | null | undefined,
): ParsedApprovalAction | null {
  if (!raw) {
    return null;
  }
  const match = CALLBACK_DATA_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  const decision =
    match[1]!.toLowerCase() === "approve" ? "APPROVED" : "REJECTED";
  const approvalId = match[2]!;
  const planVersion = Number(match[3]!);
  if (!Number.isSafeInteger(planVersion) || planVersion < 1) {
    return null;
  }
  return { decision, approvalId, planVersion };
}

export function parseChannelTextCommand(rawText: string): ChannelTextCommand {
  const text = rawText.trim();
  if (!text) {
    return { type: "help" };
  }
  if (/^\/help\b/i.test(text)) {
    return { type: "help" };
  }
  if (/^\/tasks\b/i.test(text)) {
    return { type: "tasks" };
  }
  const bindMatch = /^\/bind\s+(\S+)\s*$/i.exec(text);
  if (bindMatch) {
    return { type: "bind", code: bindMatch[1]! };
  }
  const statusMatch = /^\/status(?:\s+(\S+))?\s*$/i.exec(text);
  if (statusMatch) {
    return statusMatch[1]
      ? { type: "status", taskId: statusMatch[1] }
      : { type: "status" };
  }
  const cancelMatch = /^\/cancel\s+(\S+)\s*$/i.exec(text);
  if (cancelMatch) {
    return { type: "cancel", taskId: cancelMatch[1]! };
  }
  const approvalMatch = /^\/(approve|reject)\s+(\S+)(?:\s+(.*))?$/i.exec(text);
  if (approvalMatch) {
    const decision =
      approvalMatch[1]!.toLowerCase() === "approve" ? "APPROVED" : "REJECTED";
    const approvalId = approvalMatch[2]!;
    const rest = approvalMatch[3]?.trim() ?? "";
    let planVersion: number | undefined;
    let comment: string | undefined;
    if (rest) {
      const versioned = /^v([1-9]\d*)(?:\s+(.*))?$/i.exec(rest);
      if (versioned) {
        planVersion = Number(versioned[1]!);
        comment = versioned[2]?.trim() || undefined;
      } else {
        comment = rest;
      }
    }
    return {
      type: "approval",
      decision,
      approvalId,
      ...(planVersion !== undefined ? { planVersion } : {}),
      ...(comment ? { comment } : {}),
    };
  }
  return { type: "prompt", text };
}

export function formatApprovalCardText(card: OutboundApprovalCard): string {
  const lines = [
    `[Zimo Approval Required]`,
    `Task: ${card.taskId}`,
    `Approval: ${card.approvalId} (plan v${card.planVersion})`,
    ...(card.action ? [`Action: ${card.action}`] : []),
    ...(card.summary ? [`Summary: ${card.summary.slice(0, 300)}`] : []),
    ...(card.expiresAt ? [`Expires: ${card.expiresAt}`] : []),
    `Reply: /approve ${card.approvalId} v${card.planVersion}  or  /reject ${card.approvalId} v${card.planVersion} <reason>`,
  ];
  return lines.join("\n");
}

import type {
  ChannelBindingRecord,
  ChannelPlatform,
} from "@zimo/protocol";
import type { HostRpcClient } from "../rpc/host-client.js";
import type { PendingApprovalInfo } from "../superagent/attention-gate.js";
import type { StoredOutboxEvent } from "../superagent/session-store.js";
import type { SuperagentRunner } from "../superagent/superagent-runner.js";
import type { ChannelStore } from "./channel-store.js";
import {
  parseChannelTextCommand,
  type ChannelAdapter,
  type InboundChannelEvent,
  type OutboundApprovalCard,
  type ParsedApprovalAction,
} from "./types.js";

export interface ChannelGatewayOptions {
  store: ChannelStore;
  runner: SuperagentRunner;
  /** Privileged HostClient ONLY for verified owner decisions (never passed to LLM). */
  privilegedHostClient: HostRpcClient;
  adapters: readonly ChannelAdapter[];
  defaultWorkspace: string;
  allowGroupChatsByPlatform?: Partial<Record<ChannelPlatform, boolean>>;
}

export type ChannelInboundOutcome =
  | "duplicate"
  | "rejected_group"
  | "paired"
  | "pairing_failed"
  | "unauthorized"
  | "approval_decided"
  | "approval_rejected"
  | "control_handled"
  | "prompt_handled"
  | "ignored"
  | "error";

export interface ChannelHandleResult {
  outcome: ChannelInboundOutcome;
  reply?: string;
}

export class ChannelGateway {
  readonly store: ChannelStore;
  private readonly runner: SuperagentRunner;
  private readonly privilegedHostClient: HostRpcClient;
  private readonly adapters = new Map<ChannelPlatform, ChannelAdapter>();
  private readonly allowGroupChatsByPlatform: Partial<
    Record<ChannelPlatform, boolean>
  >;
  private readonly bindingQueues = new Map<string, Promise<unknown>>();
  private readonly latestReplyContext = new Map<string, unknown>();

  constructor(options: ChannelGatewayOptions) {
    if (!options.privilegedHostClient.privilegedCli) {
      throw new Error(
        "ChannelGateway requires a privilegedCli HostClient for owner approvals",
      );
    }
    this.store = options.store;
    this.runner = options.runner;
    this.privilegedHostClient = options.privilegedHostClient;
    this.allowGroupChatsByPlatform = options.allowGroupChatsByPlatform ?? {};
    for (const adapter of options.adapters) {
      this.adapters.set(adapter.platform, adapter);
    }
  }

  private replyKey(platform: ChannelPlatform, chatId: string): string {
    return `${platform}:${chatId}`;
  }

  private rememberReplyContext(event: InboundChannelEvent): void {
    if (event.rawReplyContext !== undefined) {
      this.latestReplyContext.set(
        this.replyKey(event.platform, event.externalChatId),
        event.rawReplyContext,
      );
    }
  }

  private getReplyContext(
    platform: ChannelPlatform,
    chatId: string,
    override?: unknown,
  ): unknown {
    return override ?? this.latestReplyContext.get(this.replyKey(platform, chatId));
  }

  private async safeSendText(
    platform: ChannelPlatform,
    chatId: string,
    text: string,
    replyContext?: unknown,
  ): Promise<void> {
    const adapter = this.adapters.get(platform);
    if (!adapter) {
      return;
    }
    try {
      await adapter.sendText(
        chatId,
        text,
        this.getReplyContext(platform, chatId, replyContext),
      );
    } catch {
      // Outbound notification failure must not crash inbound handling or Host state.
    }
  }

  private async safeAnswerCallback(
    platform: ChannelPlatform,
    callbackId: string | undefined,
    text: string,
  ): Promise<void> {
    if (!callbackId) {
      return;
    }
    const adapter = this.adapters.get(platform);
    if (!adapter?.answerCallback) {
      return;
    }
    try {
      await adapter.answerCallback(callbackId, text);
    } catch {
      // Non-fatal UI feedback acknowledgement.
    }
  }

  async start(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.start(async (event) => {
        await this.handleInbound(event);
      });
    }
  }

  async stop(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }
    await Promise.allSettled([...this.bindingQueues.values()]);
  }

  async handleInbound(
    event: InboundChannelEvent,
  ): Promise<ChannelHandleResult> {
    const { inserted } = this.store.recordInboundIfNew({
      platform: event.platform,
      externalMessageId: event.externalMessageId,
      externalUserId: event.externalUserId,
      externalChatId: event.externalChatId,
      kind: event.kind,
      payload: {
        isGroup: event.isGroup,
        text: event.text ?? null,
        approvalAction: event.approvalAction ?? null,
      },
      receivedAt: event.receivedAt,
    });
    if (!inserted) {
      return { outcome: "duplicate" };
    }

    this.rememberReplyContext(event);

    const allowGroup = this.allowGroupChatsByPlatform[event.platform] === true;
    if (event.isGroup && !allowGroup) {
      this.store.appendAudit({
        platform: event.platform,
        externalUserId: event.externalUserId,
        action: event.kind,
        outcome: "rejected_group",
        detail: `chat=${event.externalChatId}`,
      });
      this.store.markInboundProcessed(
        event.platform,
        event.externalMessageId,
        "rejected_group",
      );
      return { outcome: "rejected_group" };
    }

    // Check pairing command before owner auth gate so a new device can pair with a local code.
    if (event.kind === "text" && event.text) {
      const cmd = parseChannelTextCommand(event.text);
      if (cmd.type === "bind") {
        const res = this.store.consumePairingCode({
          code: cmd.code,
          platform: event.platform,
          externalUserId: event.externalUserId,
          externalChatId: event.externalChatId,
          fallbackConversationId: this.runner.getConversation().conversationId,
        });
        const outcome: ChannelInboundOutcome = res.ok
          ? "paired"
          : "pairing_failed";
        const reply = res.ok
          ? `Paired successfully.\nBinding: ${res.binding.bindingId}\nConversation: ${res.binding.conversationId}\nWorkspace: ${res.binding.workspace}`
          : `Pairing failed (${res.reason}). Run \`zimo channel pair ${event.platform}\` locally for a new code.`;
        this.store.appendAudit({
          platform: event.platform,
          bindingId: res.ok ? res.binding.bindingId : null,
          externalUserId: event.externalUserId,
          action: "bind",
          targetId: res.ok ? res.binding.conversationId : null,
          outcome,
          detail: res.ok ? "owner_paired" : res.reason,
        });
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          outcome,
        );
        await this.safeSendText(
          event.platform,
          event.externalChatId,
          reply,
          event.rawReplyContext,
        );
        return { outcome, reply };
      }
    }

    const binding = this.store.getActiveBinding(
      event.platform,
      event.externalUserId,
    );
    if (!binding) {
      const reply = `Unauthorized account. Run \`zimo channel pair ${event.platform}\` locally to get a one-time pairing code, then send \`/bind <code>\`.`;
      this.store.appendAudit({
        platform: event.platform,
        externalUserId: event.externalUserId,
        action: event.kind,
        targetId: event.approvalAction?.approvalId ?? null,
        outcome: "unauthorized",
      });
      this.store.markInboundProcessed(
        event.platform,
        event.externalMessageId,
        "unauthorized",
      );
      await this.safeAnswerCallback(
        event.platform,
        event.callbackId,
        "Unauthorized account",
      );
      await this.safeSendText(
        event.platform,
        event.externalChatId,
        reply,
        event.rawReplyContext,
      );
      return { outcome: "unauthorized", reply };
    }

    // Serialize execution per owner binding without blocking unrelated adapters.
    const previous = this.bindingQueues.get(binding.bindingId) ?? Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.executeBoundEvent(binding, event));
    this.bindingQueues.set(binding.bindingId, current);
    try {
      return await current;
    } finally {
      if (this.bindingQueues.get(binding.bindingId) === current) {
        this.bindingQueues.delete(binding.bindingId);
      }
    }
  }

  private async executeBoundEvent(
    binding: ChannelBindingRecord,
    event: InboundChannelEvent,
  ): Promise<ChannelHandleResult> {
    try {
      if (event.kind === "approval_callback") {
        if (!event.approvalAction) {
          this.store.markInboundProcessed(
            event.platform,
            event.externalMessageId,
            "ignored",
          );
          return { outcome: "ignored" };
        }
        return await this.processApprovalAction(
          binding,
          event,
          event.approvalAction,
        );
      }

      const cmd = parseChannelTextCommand(event.text ?? "");
      if (cmd.type === "approval") {
        return await this.processApprovalAction(binding, event, {
          decision: cmd.decision,
          approvalId: cmd.approvalId,
          ...(cmd.planVersion !== undefined
            ? { planVersion: cmd.planVersion }
            : {}),
          ...(cmd.comment ? { comment: cmd.comment } : {}),
        });
      }

      if (cmd.type === "help") {
        const reply = [
          "Zimo Mobile Commands:",
          "- /status [taskId]  Query task status",
          "- /tasks            List recent tasks",
          "- /cancel <taskId>  Cancel a task",
          "- /approve <approvalId> [v<N>] [note]",
          "- /reject <approvalId> [v<N>] [reason]",
          "- Any other text sends a message to your bound Superagent conversation.",
        ].join("\n");
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          "control_handled",
        );
        await this.safeSendText(
          event.platform,
          event.externalChatId,
          reply,
          event.rawReplyContext,
        );
        return { outcome: "control_handled", reply };
      }

      if (cmd.type === "tasks") {
        const res = await this.privilegedHostClient.queryTask({ limit: 15 });
        const tasks = res.tasks ?? [];
        const reply =
          tasks.length === 0
            ? "No tasks recorded."
            : tasks
                .map(
                  (t) =>
                    `- ${t.taskId} [${t.status}] v${t.planVersion} ${t.goal.slice(0, 60)}`,
                )
                .join("\n");
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          "control_handled",
        );
        await this.safeSendText(
          event.platform,
          event.externalChatId,
          reply,
          event.rawReplyContext,
        );
        return { outcome: "control_handled", reply };
      }

      if (cmd.type === "status") {
        const res = await this.privilegedHostClient.queryTask(
          cmd.taskId ? { taskId: cmd.taskId } : { limit: 10 },
        );
        let reply: string;
        if (cmd.taskId) {
          reply = res.task
            ? `Task ${res.task.taskId}: status=${res.task.status} plan=v${res.task.planVersion} runStatus=${res.runStatus ?? "-"} stopReason=${res.task.stopReason ?? "-"}`
            : `Task not found: ${cmd.taskId}`;
        } else {
          const list = res.tasks ?? [];
          reply =
            list.length === 0
              ? "No tasks recorded."
              : list
                  .map((t) => `- ${t.taskId}: ${t.status} (${t.goal.slice(0, 48)})`)
                  .join("\n");
        }
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          "control_handled",
        );
        await this.safeSendText(
          event.platform,
          event.externalChatId,
          reply,
          event.rawReplyContext,
        );
        return { outcome: "control_handled", reply };
      }

      if (cmd.type === "cancel") {
        const res = await this.privilegedHostClient.cancelTask({
          taskId: cmd.taskId,
          reason: `channel:${event.platform}:${event.externalUserId}`,
        });
        this.runner.markTaskCancelled(cmd.taskId);
        const reply = `Cancel ${res.taskId}: taskStatus=${res.taskStatus} cancelled=${String(res.cancelled)}`;
        this.store.appendAudit({
          platform: event.platform,
          bindingId: binding.bindingId,
          externalUserId: event.externalUserId,
          action: "cancel",
          targetId: cmd.taskId,
          outcome: "ok",
        });
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          "control_handled",
        );
        await this.safeSendText(
          event.platform,
          event.externalChatId,
          reply,
          event.rawReplyContext,
        );
        return { outcome: "control_handled", reply };
      }

      if (cmd.type !== "prompt") {
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          "ignored",
        );
        return { outcome: "ignored" };
      }

      // Route normal user text into the bound logical Superagent conversation.
      if (this.runner.getConversation().conversationId !== binding.conversationId) {
        if (this.runner.store.getConversation(binding.conversationId)) {
          this.runner.resumeConversation(binding.conversationId);
        }
      }
      const turn = await this.runner.sendMessage(cmd.text);
      const reply = turn.finalText || "(completed with no text output)";
      this.store.appendAudit({
        platform: event.platform,
        bindingId: binding.bindingId,
        externalUserId: event.externalUserId,
        action: "prompt",
        targetId: binding.conversationId,
        outcome: turn.errorMessage ? "error" : "ok",
        detail: turn.errorMessage ?? null,
      });
      this.store.markInboundProcessed(
        event.platform,
        event.externalMessageId,
        "prompt_handled",
      );
      await this.safeSendText(
        event.platform,
        event.externalChatId,
        reply,
        event.rawReplyContext,
      );
      if (turn.waitingForApproval) {
        const card: OutboundApprovalCard = {
          approvalId: turn.waitingForApproval.approvalId,
          taskId: turn.waitingForApproval.taskId,
          planVersion: turn.waitingForApproval.planVersion,
          planPath: turn.waitingForApproval.planPath,
          expiresAt: turn.waitingForApproval.expiresAt,
        };
        const adapter = this.adapters.get(event.platform);
        if (adapter) {
          await adapter
            .sendApprovalCard(
              event.externalChatId,
              card,
              this.getReplyContext(
                event.platform,
                event.externalChatId,
                event.rawReplyContext,
              ),
            )
            .catch(() => {});
        }
      }
      return { outcome: "prompt_handled", reply };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.appendAudit({
        platform: event.platform,
        bindingId: binding.bindingId,
        externalUserId: event.externalUserId,
        action: event.kind,
        outcome: "error",
        detail: msg.slice(0, 300),
      });
      this.store.markInboundProcessed(
        event.platform,
        event.externalMessageId,
        "error",
      );
      await this.safeSendText(
        event.platform,
        event.externalChatId,
        `Error: ${msg.slice(0, 300)}`,
        event.rawReplyContext,
      );
      return { outcome: "error", reply: msg };
    }
  }

  private async resolveApprovalMeta(approvalId: string): Promise<{
    taskId?: string;
    planVersion?: number;
  }> {
    try {
      const listed = await this.privilegedHostClient.queryTask({ limit: 50 });
      for (const task of listed.tasks ?? []) {
        const detail = await this.privilegedHostClient.queryTask({
          taskId: task.taskId,
        });
        const match = detail.approvals.find((a) => a.approvalId === approvalId);
        if (match) {
          return { taskId: match.taskId, planVersion: match.planVersion };
        }
      }
    } catch {
      // Fall through and let Host decide_approval return authoritative error.
    }
    return {};
  }

  private async processApprovalAction(
    binding: ChannelBindingRecord,
    event: InboundChannelEvent,
    action: ParsedApprovalAction,
  ): Promise<ChannelHandleResult> {
    const resolved = await this.resolveApprovalMeta(action.approvalId);
    const taskId = resolved.taskId;
    const planVersion = action.planVersion ?? resolved.planVersion;

    if (taskId) {
      const ownerConvId = this.runner.store.getTaskConversationId(taskId);
      if (ownerConvId && ownerConvId !== binding.conversationId) {
        const reply = `Approval ${action.approvalId} belongs to a different conversation and was denied.`;
        this.store.appendAudit({
          platform: event.platform,
          bindingId: binding.bindingId,
          externalUserId: event.externalUserId,
          action: action.decision,
          targetId: action.approvalId,
          outcome: "approval_wrong_conversation",
          detail: `task=${taskId} owner=${ownerConvId} bindingConv=${binding.conversationId}`,
        });
        this.store.markInboundProcessed(
          event.platform,
          event.externalMessageId,
          "approval_rejected",
        );
        await this.safeAnswerCallback(
          event.platform,
          event.callbackId,
          "Wrong conversation",
        );
        await this.safeSendText(
          event.platform,
          event.externalChatId,
          reply,
          event.rawReplyContext,
        );
        return { outcome: "approval_rejected", reply };
      }
    }

    try {
      const res = await this.privilegedHostClient.decideApproval({
        approvalId: action.approvalId,
        ...(taskId ? { taskId } : {}),
        ...(planVersion !== undefined ? { planVersion } : {}),
        decision: action.decision,
        decidedBy: `channel:${event.platform}:${event.externalUserId}`,
        ...(action.comment ? { comment: action.comment } : {}),
      });
      await this.runner.handleApprovalDecision({
        approvalId: res.approvalId,
        taskId: res.taskId,
        planVersion: res.planVersion,
        decision: action.decision,
        autoContinue: action.decision === "APPROVED",
      });
      const reply = `Approval ${res.approvalId} (task ${res.taskId}, v${res.planVersion}): ${res.status} (taskStatus=${res.taskStatus}).`;
      this.store.appendAudit({
        platform: event.platform,
        bindingId: binding.bindingId,
        externalUserId: event.externalUserId,
        action: action.decision,
        targetId: res.approvalId,
        outcome: "approval_decided",
        detail: `task=${res.taskId} v=${res.planVersion}`,
      });
      this.store.markInboundProcessed(
        event.platform,
        event.externalMessageId,
        "approval_decided",
      );
      await this.safeAnswerCallback(
        event.platform,
        event.callbackId,
        `${res.status} v${res.planVersion}`,
      );
      await this.safeSendText(
        event.platform,
        event.externalChatId,
        reply,
        event.rawReplyContext,
      );
      return { outcome: "approval_decided", reply };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const reply = `Approval rejected by Host: ${msg}`;
      this.store.appendAudit({
        platform: event.platform,
        bindingId: binding.bindingId,
        externalUserId: event.externalUserId,
        action: action.decision,
        targetId: action.approvalId,
        outcome: "approval_rejected_by_host",
        detail: msg.slice(0, 300),
      });
      this.store.markInboundProcessed(
        event.platform,
        event.externalMessageId,
        "approval_rejected",
      );
      await this.safeAnswerCallback(
        event.platform,
        event.callbackId,
        "Approval rejected",
      );
      await this.safeSendText(
        event.platform,
        event.externalChatId,
        reply,
        event.rawReplyContext,
      );
      return { outcome: "approval_rejected", reply };
    }
  }

  async notifyApprovalRequested(approval: PendingApprovalInfo): Promise<void> {
    if (!approval.conversationId || !approval.taskId || !approval.planVersion) {
      return;
    }
    const bindings = this.store.listActiveBindingsForConversation(
      approval.conversationId,
    );
    if (bindings.length === 0) {
      return;
    }
    const card: OutboundApprovalCard = {
      approvalId: approval.approvalId,
      taskId: approval.taskId,
      planVersion: approval.planVersion,
      ...(approval.planPath ? { planPath: approval.planPath } : {}),
      ...(approval.summary ? { summary: approval.summary } : {}),
    };
    await Promise.allSettled(
      bindings.map(async (b) => {
        const adapter = this.adapters.get(b.platform);
        if (!adapter) {
          return;
        }
        await adapter.sendApprovalCard(
          b.externalChatId,
          card,
          this.getReplyContext(b.platform, b.externalChatId),
        );
      }),
    );
  }

  async notifyL2Event(event: StoredOutboxEvent): Promise<void> {
    if (event.kind === "approval.requested") {
      return;
    }
    const bindings = this.store.listActiveBindingsForConversation(
      event.conversationId,
    );
    if (bindings.length === 0) {
      return;
    }
    const text = `[Zimo ${event.level}] ${event.summary}`;
    await Promise.allSettled(
      bindings.map((b) => this.safeSendText(b.platform, b.externalChatId, text)),
    );
  }
}

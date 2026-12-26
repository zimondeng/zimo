import {
  formatApprovalCardText,
  formatApprovalCallbackData,
  parseApprovalCallbackData,
  type ChannelAdapter,
  type InboundChannelEvent,
  type OutboundApprovalCard,
} from "./types.js";

export interface TelegramAdapterOptions {
  botToken: string;
  apiBaseUrl?: string;
  pollTimeoutSec?: number;
  fetchImpl?: typeof globalThis.fetch;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number };
    chat: { id: number; type: string };
    text?: string;
    date?: number;
  };
  callback_query?: {
    id: string;
    from: { id: number };
    data?: string;
    message?: {
      message_id: number;
      chat: { id: number; type: string };
    };
  };
}

export class TelegramChannelAdapter implements ChannelAdapter {
  readonly platform = "telegram" as const;

  private readonly baseUrl: string;
  private readonly pollTimeoutSec: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private offset = 0;
  private running = false;
  private abortController: AbortController | null = null;
  private pollTask: Promise<void> | null = null;

  constructor(options: TelegramAdapterOptions) {
    if (!options.botToken.trim()) {
      throw new Error("Telegram botToken is required");
    }
    const apiRoot = (options.apiBaseUrl ?? "https://api.telegram.org").replace(
      /\/+$/,
      "",
    );
    this.baseUrl = `${apiRoot}/bot${options.botToken.trim()}`;
    this.pollTimeoutSec = Math.max(
      1,
      Math.min(60, Math.floor(options.pollTimeoutSec ?? 25)),
    );
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async callApi(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    const json = (await res.json()) as {
      ok?: boolean;
      result?: unknown;
      description?: string;
    };
    if (!res.ok || json.ok === false) {
      throw new Error(
        `Telegram API ${method} failed (${res.status}): ${json.description ?? "unknown error"}`,
      );
    }
    return json.result;
  }

  async pollOnce(
    onEvent: (event: InboundChannelEvent) => Promise<void>,
    timeoutSec = 0,
  ): Promise<number> {
    const updates = (await this.callApi(
      "getUpdates",
      {
        offset: this.offset,
        timeout: timeoutSec,
        allowed_updates: ["message", "callback_query"],
      },
      this.abortController?.signal,
    )) as TelegramUpdate[] | undefined;

    if (!Array.isArray(updates) || updates.length === 0) {
      return 0;
    }

    let count = 0;
    for (const update of updates) {
      if (update.update_id >= this.offset) {
        this.offset = update.update_id + 1;
      }
      const event = this.normalizeUpdate(update);
      if (!event) {
        continue;
      }
      count += 1;
      await onEvent(event);
    }
    return count;
  }

  private normalizeUpdate(update: TelegramUpdate): InboundChannelEvent | null {
    const now = new Date().toISOString();
    if (update.message && update.message.from && update.message.text) {
      return {
        platform: "telegram",
        externalMessageId: `msg:${update.message.chat.id}:${update.message.message_id}`,
        externalUserId: String(update.message.from.id),
        externalChatId: String(update.message.chat.id),
        isGroup: update.message.chat.type !== "private",
        kind: "text",
        text: update.message.text,
        receivedAt: update.message.date
          ? new Date(update.message.date * 1_000).toISOString()
          : now,
      };
    }

    if (update.callback_query && update.callback_query.message) {
      const action = parseApprovalCallbackData(update.callback_query.data);
      if (!action) {
        return null;
      }
      return {
        platform: "telegram",
        externalMessageId: `cb:${update.callback_query.id}`,
        externalUserId: String(update.callback_query.from.id),
        externalChatId: String(update.callback_query.message.chat.id),
        isGroup: update.callback_query.message.chat.type !== "private",
        kind: "approval_callback",
        callbackId: update.callback_query.id,
        approvalAction: action,
        receivedAt: now,
      };
    }

    return null;
  }

  async start(
    onEvent: (event: InboundChannelEvent) => Promise<void>,
  ): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.abortController = new AbortController();
    this.pollTask = (async () => {
      let backoffMs = 500;
      while (this.running) {
        try {
          await this.pollOnce(onEvent, this.pollTimeoutSec);
          backoffMs = 500;
        } catch {
          if (!this.running) {
            break;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, backoffMs);
            timer.unref?.();
          });
          backoffMs = Math.min(10_000, backoffMs * 2);
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    this.abortController = null;
    if (this.pollTask) {
      await this.pollTask.catch(() => {});
      this.pollTask = null;
    }
  }

  async sendText(chatId: string, text: string): Promise<void> {
    await this.callApi("sendMessage", {
      chat_id: chatId,
      text: text.slice(0, 4_000),
    });
  }

  async sendApprovalCard(
    chatId: string,
    card: OutboundApprovalCard,
  ): Promise<void> {
    await this.callApi("sendMessage", {
      chat_id: chatId,
      text: formatApprovalCardText(card),
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: `Approve v${card.planVersion}`,
              callback_data: formatApprovalCallbackData(
                "APPROVED",
                card.approvalId,
                card.planVersion,
              ),
            },
            {
              text: `Reject v${card.planVersion}`,
              callback_data: formatApprovalCallbackData(
                "REJECTED",
                card.approvalId,
                card.planVersion,
              ),
            },
          ],
        ],
      },
    });
  }

  async answerCallback(callbackId: string, text: string): Promise<void> {
    await this.callApi("answerCallbackQuery", {
      callback_query_id: callbackId,
      text: text.slice(0, 200),
    });
  }
}

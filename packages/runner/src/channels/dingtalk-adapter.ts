import {
  formatApprovalCardText,
  parseApprovalCallbackData,
  type ChannelAdapter,
  type InboundChannelEvent,
  type OutboundApprovalCard,
} from "./types.js";

export interface ChannelWebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface DingTalkAdapterOptions {
  clientId: string;
  clientSecret: string;
  openApiBaseUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
  webSocketFactory?: (url: string) => ChannelWebSocketLike;
}

interface DingTalkStreamFrame {
  type?: string;
  headers?: {
    topic?: string;
    messageId?: string;
  };
  data?: string;
}

export class DingTalkChannelAdapter implements ChannelAdapter {
  readonly platform = "dingtalk" as const;

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly openApiBaseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly webSocketFactory: (url: string) => ChannelWebSocketLike;
  private ws: ChannelWebSocketLike | null = null;
  private stopped = false;

  constructor(options: DingTalkAdapterOptions) {
    if (!options.clientId.trim() || !options.clientSecret.trim()) {
      throw new Error("DingTalk clientId and clientSecret are required");
    }
    this.clientId = options.clientId.trim();
    this.clientSecret = options.clientSecret.trim();
    this.openApiBaseUrl = (
      options.openApiBaseUrl ?? "https://api.dingtalk.com"
    ).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.webSocketFactory =
      options.webSocketFactory ??
      ((url) => new WebSocket(url) as unknown as ChannelWebSocketLike);
  }

  private async openStreamConnection(): Promise<{
    endpoint: string;
    ticket: string;
  }> {
    const res = await this.fetchImpl(
      `${this.openApiBaseUrl}/v1.0/gateway/connections/open`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: this.clientId,
          clientSecret: this.clientSecret,
          subscriptions: [
            { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
            { type: "CALLBACK", topic: "/v1.0/card/instances/callback" },
          ],
          ua: "zimo-channel-gateway/0.1",
        }),
      },
    );
    const json = (await res.json()) as {
      endpoint?: string;
      ticket?: string;
      message?: string;
    };
    if (!res.ok || !json.endpoint || !json.ticket) {
      throw new Error(
        `DingTalk stream open failed (${res.status}): ${json.message ?? "missing endpoint/ticket"}`,
      );
    }
    return { endpoint: json.endpoint, ticket: json.ticket };
  }

  private sendAck(
    ws: ChannelWebSocketLike,
    messageId: string,
    data = "{}",
  ): void {
    ws.send(
      JSON.stringify({
        code: 200,
        headers: {
          contentType: "application/json",
          messageId,
        },
        message: "OK",
        data,
      }),
    );
  }

  private normalizeCallbackFrame(
    topic: string,
    messageId: string,
    rawData: string,
  ): InboundChannelEvent | null {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return null;
    }
    const now = new Date().toISOString();

    if (topic === "/v1.0/im/bot/messages/get") {
      const textObj = payload["text"] as { content?: string } | undefined;
      const content = typeof textObj?.content === "string" ? textObj.content.trim() : "";
      const userId = String(
        payload["senderStaffId"] ?? payload["senderId"] ?? "",
      );
      const chatId = String(payload["conversationId"] ?? "");
      if (!userId || !chatId || !content) {
        return null;
      }
      return {
        platform: "dingtalk",
        externalMessageId: String(payload["msgId"] ?? messageId),
        externalUserId: userId,
        externalChatId: chatId,
        isGroup: String(payload["conversationType"] ?? "1") !== "1",
        kind: "text",
        text: content,
        rawReplyContext:
          typeof payload["sessionWebhook"] === "string"
            ? { sessionWebhook: payload["sessionWebhook"] }
            : undefined,
        receivedAt: now,
      };
    }

    if (topic === "/v1.0/card/instances/callback") {
      const actionRaw =
        typeof payload["actionValue"] === "string"
          ? payload["actionValue"]
          : typeof payload["value"] === "string"
            ? payload["value"]
            : "";
      const action = parseApprovalCallbackData(actionRaw);
      const userId = String(payload["userId"] ?? payload["senderStaffId"] ?? "");
      const chatId = String(
        payload["conversationId"] ?? payload["openSpaceId"] ?? userId,
      );
      if (!action || !userId || !chatId) {
        return null;
      }
      return {
        platform: "dingtalk",
        externalMessageId: `card:${String(payload["outTrackId"] ?? messageId)}`,
        externalUserId: userId,
        externalChatId: chatId,
        isGroup: Boolean(payload["isGroup"]),
        kind: "approval_callback",
        callbackId: String(payload["callbackId"] ?? messageId),
        approvalAction: action,
        rawReplyContext:
          typeof payload["sessionWebhook"] === "string"
            ? { sessionWebhook: payload["sessionWebhook"] }
            : undefined,
        receivedAt: now,
      };
    }

    return null;
  }

  async start(
    onEvent: (event: InboundChannelEvent) => Promise<void>,
  ): Promise<void> {
    this.stopped = false;
    const { endpoint, ticket } = await this.openStreamConnection();
    const sep = endpoint.includes("?") ? "&" : "?";
    const ws = this.webSocketFactory(
      `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`,
    );
    this.ws = ws;

    ws.onmessage = (ev) => {
      if (this.stopped) {
        return;
      }
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
      let frame: DingTalkStreamFrame;
      try {
        frame = JSON.parse(raw) as DingTalkStreamFrame;
      } catch {
        return;
      }
      const messageId = frame.headers?.messageId ?? "";
      const topic = frame.headers?.topic ?? "";
      if (frame.type === "SYSTEM" && topic === "ping") {
        this.sendAck(ws, messageId, frame.data ?? "{}");
        return;
      }
      if (frame.type === "CALLBACK") {
        // Always ACK immediately so DingTalk Stream does not retry while Runner runs.
        this.sendAck(ws, messageId, "{}");
        const normalized = this.normalizeCallbackFrame(
          topic,
          messageId,
          frame.data ?? "{}",
        );
        if (normalized) {
          void onEvent(normalized);
        }
      }
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ws?.close();
    this.ws = null;
  }

  private async postWebhook(
    text: string,
    replyContext?: unknown,
  ): Promise<void> {
    const webhook =
      replyContext &&
      typeof replyContext === "object" &&
      typeof (replyContext as { sessionWebhook?: unknown }).sessionWebhook ===
        "string"
        ? (replyContext as { sessionWebhook: string }).sessionWebhook
        : null;
    if (!webhook) {
      throw new Error(
        "DingTalk reply requires sessionWebhook from an active Stream message callback",
      );
    }
    const res = await this.fetchImpl(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: {
          title: "Zimo",
          text: text.slice(0, 4_000),
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`DingTalk sessionWebhook reply failed (${res.status})`);
    }
  }

  async sendText(
    _chatId: string,
    text: string,
    replyContext?: unknown,
  ): Promise<void> {
    await this.postWebhook(text, replyContext);
  }

  async sendApprovalCard(
    _chatId: string,
    card: OutboundApprovalCard,
    replyContext?: unknown,
  ): Promise<void> {
    await this.postWebhook(formatApprovalCardText(card), replyContext);
  }
}

import type { ChannelWebSocketLike } from "./dingtalk-adapter.js";
import {
  formatApprovalCardText,
  parseApprovalCallbackData,
  type ChannelAdapter,
  type InboundChannelEvent,
  type OutboundApprovalCard,
} from "./types.js";

export interface QqAdapterOptions {
  appId: string;
  clientSecret: string;
  apiBaseUrl?: string;
  tokenUrl?: string;
  sandbox?: boolean;
  fetchImpl?: typeof globalThis.fetch;
  webSocketFactory?: (url: string) => ChannelWebSocketLike;
}

interface QqGatewayPayload {
  op?: number;
  t?: string;
  s?: number | null;
  d?: Record<string, unknown>;
}

// Official intents: GROUP_AND_C2C_EVENT (1 << 25) | INTERACTION (1 << 26)
const QQ_OFFICIAL_INTENTS = (1 << 25) | (1 << 26);

export class QqChannelAdapter implements ChannelAdapter {
  readonly platform = "qq" as const;

  private readonly appId: string;
  private readonly clientSecret: string;
  private readonly apiBaseUrl: string;
  private readonly tokenUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly webSocketFactory: (url: string) => ChannelWebSocketLike;
  private ws: ChannelWebSocketLike | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastSeq: number | null = null;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private readonly msgSeqById = new Map<string, number>();

  constructor(options: QqAdapterOptions) {
    if (!options.appId.trim() || !options.clientSecret.trim()) {
      throw new Error("QQ Bot appId and clientSecret are required");
    }
    this.appId = options.appId.trim();
    this.clientSecret = options.clientSecret.trim();
    const defaultBase = options.sandbox
      ? "https://sandbox.api.sgroup.qq.com"
      : "https://api.sgroup.qq.com";
    this.apiBaseUrl = (options.apiBaseUrl ?? defaultBase).replace(/\/+$/, "");
    this.tokenUrl =
      options.tokenUrl ?? "https://bots.qq.com/app/getAppAccessToken";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.webSocketFactory =
      options.webSocketFactory ??
      ((url) => new WebSocket(url) as unknown as ChannelWebSocketLike);
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAtMs - 30_000) {
      return this.cachedToken.token;
    }
    const res = await this.fetchImpl(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appId: this.appId,
        clientSecret: this.clientSecret,
      }),
    });
    const json = (await res.json()) as {
      access_token?: string;
      expires_in?: number | string;
      message?: string;
    };
    if (!res.ok || !json.access_token) {
      throw new Error(
        `QQ getAppAccessToken failed (${res.status}): ${json.message ?? "missing access_token"}`,
      );
    }
    const expiresInSec = Number(json.expires_in ?? 7200);
    this.cachedToken = {
      token: json.access_token,
      expiresAtMs: Date.now() + Math.max(60, expiresInSec) * 1_000,
    };
    return this.cachedToken.token;
  }

  private async getGatewayUrl(): Promise<string> {
    const token = await this.getAccessToken();
    const res = await this.fetchImpl(`${this.apiBaseUrl}/gateway`, {
      method: "GET",
      headers: { authorization: `QQBot ${token}` },
    });
    const json = (await res.json()) as { url?: string; message?: string };
    if (!res.ok || !json.url) {
      throw new Error(
        `QQ /gateway failed (${res.status}): ${json.message ?? "missing url"}`,
      );
    }
    return json.url;
  }

  private normalizeDispatch(
    eventType: string,
    data: Record<string, unknown>,
  ): InboundChannelEvent | null {
    const now = new Date().toISOString();

    if (eventType === "C2C_MESSAGE_CREATE") {
      const author = data["author"] as { user_openid?: string } | undefined;
      const openid = author?.user_openid ? String(author.user_openid) : "";
      const content =
        typeof data["content"] === "string" ? data["content"].trim() : "";
      const msgId = String(data["id"] ?? "");
      if (!openid || !content || !msgId) {
        return null;
      }
      return {
        platform: "qq",
        externalMessageId: msgId,
        externalUserId: openid,
        externalChatId: openid,
        isGroup: false,
        kind: "text",
        text: content,
        rawReplyContext: { msgId, isGroup: false },
        receivedAt:
          typeof data["timestamp"] === "string" ? data["timestamp"] : now,
      };
    }

    if (eventType === "GROUP_AT_MESSAGE_CREATE") {
      const author = data["author"] as
        | { member_openid?: string }
        | undefined;
      const memberOpenid = author?.member_openid
        ? String(author.member_openid)
        : "";
      const groupOpenid = String(data["group_openid"] ?? "");
      const content =
        typeof data["content"] === "string" ? data["content"].trim() : "";
      const msgId = String(data["id"] ?? "");
      if (!memberOpenid || !groupOpenid || !content || !msgId) {
        return null;
      }
      return {
        platform: "qq",
        externalMessageId: msgId,
        externalUserId: memberOpenid,
        externalChatId: groupOpenid,
        isGroup: true,
        kind: "text",
        text: content,
        rawReplyContext: { msgId, isGroup: true },
        receivedAt:
          typeof data["timestamp"] === "string" ? data["timestamp"] : now,
      };
    }

    if (eventType === "INTERACTION_CREATE") {
      const nested = data["data"] as
        | { resolved?: { button_data?: string } }
        | undefined;
      const buttonData = nested?.resolved?.button_data ?? "";
      const action = parseApprovalCallbackData(buttonData);
      const userId = String(data["user_openid"] ?? data["group_member_openid"] ?? "");
      const chatId = String(data["group_openid"] ?? userId);
      const id = String(data["id"] ?? "");
      if (!action || !userId || !id) {
        return null;
      }
      return {
        platform: "qq",
        externalMessageId: `interaction:${id}`,
        externalUserId: userId,
        externalChatId: chatId,
        isGroup: Boolean(data["group_openid"]),
        kind: "approval_callback",
        callbackId: id,
        approvalAction: action,
        receivedAt: now,
      };
    }

    return null;
  }

  async start(
    onEvent: (event: InboundChannelEvent) => Promise<void>,
  ): Promise<void> {
    const gatewayUrl = await this.getGatewayUrl();
    const token = await this.getAccessToken();
    const ws = this.webSocketFactory(gatewayUrl);
    this.ws = ws;

    ws.onmessage = (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
      let payload: QqGatewayPayload;
      try {
        payload = JSON.parse(raw) as QqGatewayPayload;
      } catch {
        return;
      }
      if (typeof payload.s === "number") {
        this.lastSeq = payload.s;
      }
      if (payload.op === 10) {
        const intervalMs = Number(
          payload.d?.["heartbeat_interval"] ?? 30_000,
        );
        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: QQ_OFFICIAL_INTENTS,
              shard: [0, 1],
            },
          }),
        );
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
        }
        this.heartbeatTimer = setInterval(() => {
          ws.send(JSON.stringify({ op: 1, d: this.lastSeq }));
        }, Math.max(1_000, intervalMs));
        this.heartbeatTimer.unref?.();
        return;
      }
      if (payload.op === 0 && payload.t && payload.d) {
        const normalized = this.normalizeDispatch(payload.t, payload.d);
        if (normalized) {
          void onEvent(normalized);
        }
      }
    };
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  async sendText(
    chatId: string,
    text: string,
    replyContext?: unknown,
  ): Promise<void> {
    const token = await this.getAccessToken();
    const ctx =
      replyContext && typeof replyContext === "object"
        ? (replyContext as { msgId?: string; isGroup?: boolean })
        : {};
    const pathSegment = ctx.isGroup ? "groups" : "users";
    const body: Record<string, unknown> = {
      content: text.slice(0, 2_000),
      msg_type: 0,
    };
    if (ctx.msgId) {
      const nextSeq = (this.msgSeqById.get(ctx.msgId) ?? 0) + 1;
      this.msgSeqById.set(ctx.msgId, nextSeq);
      body["msg_id"] = ctx.msgId;
      body["msg_seq"] = nextSeq;
    }
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/v2/${pathSegment}/${encodeURIComponent(chatId)}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `QQBot ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`QQ send message failed (${res.status}): ${detail}`);
    }
  }

  async sendApprovalCard(
    chatId: string,
    card: OutboundApprovalCard,
    replyContext?: unknown,
  ): Promise<void> {
    await this.sendText(chatId, formatApprovalCardText(card), replyContext);
  }
}

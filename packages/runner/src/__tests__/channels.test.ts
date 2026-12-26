import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostService,
  createMockWorkerAdapters,
  type HostService,
} from "@zimo/host";
import { SCHEMA_VERSION } from "@zimo/protocol";
import {
  ChannelGateway,
  ChannelStore,
  DingTalkChannelAdapter,
  QqChannelAdapter,
  SuperagentRunner,
  TelegramChannelAdapter,
  createScriptedRunnerStreamFn,
  formatApprovalCallbackData,
  parseApprovalCallbackData,
  parseChannelTextCommand,
  runZimoCli,
  type ChannelAdapter,
  type ChannelWebSocketLike,
  type HostRpcClient,
  type InboundChannelEvent,
  type OutboundApprovalCard,
} from "../index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHostBridge(
  host: HostService,
  privilegedCli: boolean,
): HostRpcClient {
  return {
    privilegedCli,
    onEvent: (l) => host.onEvent(l),
    hostInfo: () => host.hostInfo({ schemaVersion: SCHEMA_VERSION }),
    listWorkers: (p) =>
      host.listWorkers({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    createTask: (p) => host.createTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    requestApproval: (p) =>
      host.requestApproval({ ...p, schemaVersion: SCHEMA_VERSION }),
    decideApproval: (p) => {
      if (!privilegedCli) {
        throw new Error("decide_approval requires privilegedCli");
      }
      return host.decideApproval({ ...p, schemaVersion: SCHEMA_VERSION });
    },
    dispatchTask: (p) =>
      host.dispatchTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    queryTask: (p) =>
      host.queryTask({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    messageWorker: (p) =>
      host.messageWorker({ ...p, schemaVersion: SCHEMA_VERSION }),
    cancelTask: (p) => host.cancelTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    readResult: (p) => host.readResult({ ...p, schemaVersion: SCHEMA_VERSION }),
    completeTask: (p) =>
      host.completeTask({ ...p, schemaVersion: SCHEMA_VERSION }),
    recoveryStatus: () =>
      host.recoveryStatus({ schemaVersion: SCHEMA_VERSION }),
    worktreeManage: (p) =>
      host.worktreeManage({ ...p, schemaVersion: SCHEMA_VERSION }),
    memorySearch: (p) =>
      host.invoke("memory_search", {
        ...(p ?? {}),
        schemaVersion: SCHEMA_VERSION,
      }),
    memoryRead: (p) =>
      host.invoke("memory_read", {
        ...(p ?? {}),
        schemaVersion: SCHEMA_VERSION,
      }),
    memoryGetBrief: (p) =>
      host.invoke("memory_get_brief", {
        ...(p ?? {}),
        schemaVersion: SCHEMA_VERSION,
      }),
    memoryUpsertNote: (p) =>
      host.invoke("memory_upsert_note", {
        ...p,
        schemaVersion: SCHEMA_VERSION,
      }),
    memoryProfile: (p) =>
      host.invoke("memory_profile", { ...p, schemaVersion: SCHEMA_VERSION }),
    memoryQuerySql: (p) =>
      host.invoke("memory_query_sql", {
        ...p,
        schemaVersion: SCHEMA_VERSION,
      }),
    memoryBackfill: (p) =>
      host.invoke("memory_backfill", {
        ...(p ?? {}),
        schemaVersion: SCHEMA_VERSION,
      }),
    memoryStats: (p) =>
      host.invoke("memory_stats", {
        ...(p ?? {}),
        schemaVersion: SCHEMA_VERSION,
      }),
    usageSummary: (p) =>
      host.usageSummary({ ...(p ?? {}), schemaVersion: SCHEMA_VERSION }),
    waitForDispatch: async () => {
      throw new Error("unused");
    },
    close: async () => {},
  };
}

class FakeChannelAdapter implements ChannelAdapter {
  readonly platform = "telegram" as const;
  readonly sentTexts: Array<{ chatId: string; text: string }> = [];
  readonly sentCards: Array<{ chatId: string; card: OutboundApprovalCard }> =
    [];
  readonly answeredCallbacks: Array<{ callbackId: string; text: string }> = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async sendText(chatId: string, text: string): Promise<void> {
    this.sentTexts.push({ chatId, text });
  }
  async sendApprovalCard(
    chatId: string,
    card: OutboundApprovalCard,
  ): Promise<void> {
    this.sentCards.push({ chatId, card });
  }
  async answerCallback(callbackId: string, text: string): Promise<void> {
    this.answeredCallbacks.push({ callbackId, text });
  }
}

class FakeWebSocket implements ChannelWebSocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  emitMessage(data: unknown): void {
    this.onmessage?.({
      data: typeof data === "string" ? data : JSON.stringify(data),
    });
  }
}

describe("Channel types & SQLite store", () => {
  it("parses callback payloads and text commands strictly", () => {
    const encoded = formatApprovalCallbackData("APPROVED", "apr_123", 2);
    expect(encoded).toBe("zimo:approve:apr_123:v2");
    expect(parseApprovalCallbackData(encoded)).toEqual({
      decision: "APPROVED",
      approvalId: "apr_123",
      planVersion: 2,
    });
    expect(parseApprovalCallbackData("zimo:approve:apr_123")).toBeNull();
    expect(parseApprovalCallbackData("zimo:approve:apr_123:v0")).toBeNull();
    expect(parseChannelTextCommand("/bind ZIMO-AB12-CD34")).toEqual({
      type: "bind",
      code: "ZIMO-AB12-CD34",
    });
    expect(
      parseChannelTextCommand("/reject apr_9 v3 narrow scope"),
    ).toEqual({
      type: "approval",
      decision: "REJECTED",
      approvalId: "apr_9",
      planVersion: 3,
      comment: "narrow scope",
    });
    expect(parseChannelTextCommand("fix clamp bug")).toEqual({
      type: "prompt",
      text: "fix clamp bug",
    });
  });

  it("hashes pairing codes, enforces single-use & TTL expiry, and revokes bindings", () => {
    const dir = makeTempDir("zimo-chan-store-");
    const dbPath = path.join(dir, "channels.sqlite");
    const store = new ChannelStore(dbPath);
    cleanups.push(() => store.close());

    const pairing = store.createPairingCode({
      platform: "telegram",
      workspace: dir,
      conversationId: "conv_1",
      label: "phone",
      ttlSec: 60,
    });
    // Raw plaintext code must never appear inside SQLite file bytes.
    const rawFile = fs.readFileSync(dbPath, "utf8");
    expect(rawFile).not.toContain(pairing.code);

    // Wrong platform rejected.
    expect(
      store.consumePairingCode({
        code: pairing.code,
        platform: "qq",
        externalUserId: "u1",
        externalChatId: "c1",
        fallbackConversationId: "conv_fallback",
      }),
    ).toEqual({ ok: false, reason: "platform_mismatch" });

    // Expired code rejected.
    expect(
      store.consumePairingCode({
        code: pairing.code,
        platform: "telegram",
        externalUserId: "u1",
        externalChatId: "c1",
        fallbackConversationId: "conv_fallback",
        nowMs: Date.parse(pairing.expiresAt) + 1_000,
      }),
    ).toEqual({ ok: false, reason: "code_expired" });

    // Valid consume binds owner.
    const bound = store.consumePairingCode({
      code: pairing.code,
      platform: "telegram",
      externalUserId: "u1",
      externalChatId: "c1",
      fallbackConversationId: "conv_fallback",
    });
    expect(bound.ok).toBe(true);
    if (bound.ok) {
      expect(bound.binding.conversationId).toBe("conv_1");
      expect(store.getActiveBinding("telegram", "u1")?.bindingId).toBe(
        bound.binding.bindingId,
      );
      // Replay of same pairing code is rejected.
      expect(
        store.consumePairingCode({
          code: pairing.code,
          platform: "telegram",
          externalUserId: "u2",
          externalChatId: "c2",
          fallbackConversationId: "conv_fallback",
        }),
      ).toEqual({ ok: false, reason: "code_already_consumed" });
      // Revocation takes effect immediately.
      expect(store.revokeBinding(bound.binding.bindingId)).toBe(true);
      expect(store.getActiveBinding("telegram", "u1")).toBeNull();
    }
  });
});

describe("ChannelGateway & cross-device approval E2E", () => {
  it("deduplicates inbound messages, rejects strangers/groups/revoked users, blocks stale v1 approval, approves v2, auto-continues worker, and blocks replay", async () => {
    const zimoHome = makeTempDir("zimo-cg-home-");
    const workspace = makeTempDir("zimo-cg-ws-");
    let workerCalls = 0;
    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters({
        codex: {
          handler: async (req) => {
            workerCalls += 1;
            return {
              dispatchId: req.dispatchId,
              worker: "codex",
              transport: "mock",
              status: "SUCCEEDED",
              nativeSessionId: null,
              stdout: "done",
              stderr: "",
              outputText: "fixed from mobile approval",
              outcome: "completed",
              usage: {
                inputTokens: null,
                outputTokens: null,
                cacheTokens: null,
                costUsd: null,
                source: "unavailable",
                reason: "mock",
              },
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 10,
              errorMessage: null,
            };
          },
        },
      }),
    });
    cleanups.push(() => host.close());

    const store = new ChannelStore(path.join(zimoHome, "channels.sqlite"));
    cleanups.push(() => store.close());
    const adapter = new FakeChannelAdapter();
    let gatewayRef: ChannelGateway | null = null;
    let taskId = "";
    let aprV2Id = "";

    const runner = new SuperagentRunner({
      hostClient: makeHostBridge(host, false),
      workspace,
      zimoHome,
      dbPath: path.join(zimoHome, "runner.sqlite"),
      autoContinue: true,
      autoContinueCoalesceMs: 0,
      onApprovalRequested: (a) => {
        void gatewayRef?.notifyApprovalRequested(a);
      },
      onL2Event: (ev) => {
        void gatewayRef?.notifyL2Event(ev);
      },
      streamFn: createScriptedRunnerStreamFn([
        { text: "Mobile prompt received once." },
        () => ({
          toolCalls: [
            {
              name: "dispatch_task",
              arguments: {
                taskId,
                worker: "codex",
                role: "developer",
                workspace,
                mode: "workspace-write",
                approvalId: aprV2Id,
                planVersion: 2,
                prompt: "apply approved v2",
              },
            },
          ],
        }),
        { text: "Dispatched codex v2." },
        { text: "Codex v2 finished cleanly." },
      ]),
    });
    cleanups.push(() => runner.close());
    await runner.init();
    const convId = runner.getConversation().conversationId;

    const gateway = new ChannelGateway({
      store,
      runner,
      privilegedHostClient: makeHostBridge(host, true),
      adapters: [adapter],
      defaultWorkspace: workspace,
    });
    gatewayRef = gateway;

    // 1. Group message rejected by default.
    expect(
      await gateway.handleInbound({
        platform: "telegram",
        externalMessageId: "grp_1",
        externalUserId: "stranger",
        externalChatId: "-100",
        isGroup: true,
        kind: "text",
        text: "hello group",
        receivedAt: new Date().toISOString(),
      }),
    ).toEqual({ outcome: "rejected_group" });

    // 2. Stranger private message rejected.
    expect(
      await gateway.handleInbound({
        platform: "telegram",
        externalMessageId: "stranger_1",
        externalUserId: "stranger",
        externalChatId: "999",
        isGroup: false,
        kind: "text",
        text: "do work",
        receivedAt: new Date().toISOString(),
      }),
    ).toMatchObject({ outcome: "unauthorized" });

    // 3. Pair owner via one-time code.
    const pairing = store.createPairingCode({
      platform: "telegram",
      workspace,
      conversationId: convId,
      label: "owner-phone",
    });
    const pairRes = await gateway.handleInbound({
      platform: "telegram",
      externalMessageId: "pair_1",
      externalUserId: "owner_42",
      externalChatId: "chat_42",
      isGroup: false,
      kind: "text",
      text: `/bind ${pairing.code}`,
      receivedAt: new Date().toISOString(),
    });
    expect(pairRes.outcome).toBe("paired");

    // 4. Inbound deduplication: identical message delivered twice executes once.
    const promptEv: InboundChannelEvent = {
      platform: "telegram",
      externalMessageId: "dup_msg_1",
      externalUserId: "owner_42",
      externalChatId: "chat_42",
      isGroup: false,
      kind: "text",
      text: "Check status",
      receivedAt: new Date().toISOString(),
    };
    expect((await gateway.handleInbound(promptEv)).outcome).toBe(
      "prompt_handled",
    );
    expect((await gateway.handleInbound(promptEv)).outcome).toBe("duplicate");
    expect(runner.getActiveTurns().filter((t) => t.role === "user")).toHaveLength(
      1,
    );

    // 5. Desktop creates task, freezes v1, then updates to v2.
    const created = await host.createTask({
      schemaVersion: SCHEMA_VERSION,
      goal: "Cross-device approval task",
      workspace,
    });
    taskId = created.taskId;
    runner.bindTask(taskId, created.runId, convId);
    const aprV1 = await host.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId,
      planContent: "# Plan v1",
    });
    const aprV2 = await host.requestApproval({
      schemaVersion: SCHEMA_VERSION,
      taskId,
      planContent: "# Plan v2",
    });
    aprV2Id = aprV2.approvalId;

    await gateway.notifyApprovalRequested({
      approvalId: aprV2.approvalId,
      taskId,
      planVersion: 2,
      planPath: aprV2.planPath,
      summary: "Plan v2",
      createdAt: new Date().toISOString(),
      conversationId: convId,
    });
    expect(adapter.sentCards).toHaveLength(1);
    expect(adapter.sentCards[0]?.card.planVersion).toBe(2);

    // 6. Stranger cannot approve v2.
    expect(
      (
        await gateway.handleInbound({
          platform: "telegram",
          externalMessageId: "cb_stranger",
          externalUserId: "stranger",
          externalChatId: "999",
          isGroup: false,
          kind: "approval_callback",
          callbackId: "q_s",
          approvalAction: {
            decision: "APPROVED",
            approvalId: aprV2.approvalId,
            planVersion: 2,
          },
          receivedAt: new Date().toISOString(),
        })
      ).outcome,
    ).toBe("unauthorized");

    // 7. Stale v1 approval callback is rejected by Host APPROVAL_MISMATCH.
    const staleRes = await gateway.handleInbound({
      platform: "telegram",
      externalMessageId: "cb_stale_v1",
      externalUserId: "owner_42",
      externalChatId: "chat_42",
      isGroup: false,
      kind: "approval_callback",
      callbackId: "q_stale",
      approvalAction: {
        decision: "APPROVED",
        approvalId: aprV1.approvalId,
        planVersion: 1,
      },
      receivedAt: new Date().toISOString(),
    });
    expect(staleRes.outcome).toBe("approval_rejected");
    expect(workerCalls).toBe(0);

    // 8. Owner approves v2 -> Host records channel decidedBy -> Runner auto-continues -> Worker runs -> L2 push!
    const okRes = await gateway.handleInbound({
      platform: "telegram",
      externalMessageId: "cb_ok_v2",
      externalUserId: "owner_42",
      externalChatId: "chat_42",
      isGroup: false,
      kind: "approval_callback",
      callbackId: "q_ok",
      approvalAction: {
        decision: "APPROVED",
        approvalId: aprV2.approvalId,
        planVersion: 2,
      },
      receivedAt: new Date().toISOString(),
    });
    expect(okRes.outcome).toBe("approval_decided");
    await runner.waitForAutoContinue(convId);
    await host.waitForAllActive();
    await runner.waitForAutoContinue(convId);

    expect(host.db.getApproval(aprV2.approvalId)?.decidedBy).toBe(
      "channel:telegram:owner_42",
    );
    expect(host.db.getApproval(aprV2.approvalId)?.status).toBe("CONSUMED");
    expect(workerCalls).toBe(1);
    expect(
      adapter.sentTexts.some((m) => m.text.includes("[Zimo L2]")),
    ).toBe(true);

    // 9. Different externalMessageId trying to reuse consumed approval is rejected with zero 2nd write.
    const replayRes = await gateway.handleInbound({
      platform: "telegram",
      externalMessageId: "cb_replay_v2",
      externalUserId: "owner_42",
      externalChatId: "chat_42",
      isGroup: false,
      kind: "approval_callback",
      callbackId: "q_replay",
      approvalAction: {
        decision: "APPROVED",
        approvalId: aprV2.approvalId,
        planVersion: 2,
      },
      receivedAt: new Date().toISOString(),
    });
    expect(replayRes.outcome).toBe("approval_rejected");
    expect(workerCalls).toBe(1);

    // 10. Revoking owner immediately blocks further commands.
    store.revokeByPlatformUser("telegram", "owner_42");
    expect(
      (
        await gateway.handleInbound({
          platform: "telegram",
          externalMessageId: "after_revoke",
          externalUserId: "owner_42",
          externalChatId: "chat_42",
          isGroup: false,
          kind: "text",
          text: "/tasks",
          receivedAt: new Date().toISOString(),
        })
      ).outcome,
    ).toBe("unauthorized");
  });
});

describe("Official Platform Adapters (offline mocked transport)", () => {
  it("TelegramChannelAdapter polls messages/callbacks, sends approval keyboard, and answers callbacks", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url: String(url), body });
      if (String(url).endsWith("/getUpdates")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 10,
                message: {
                  message_id: 5,
                  from: { id: 123 },
                  chat: { id: 456, type: "private" },
                  text: "/status",
                  date: 1700000000,
                },
              },
              {
                update_id: 11,
                callback_query: {
                  id: "cb_11",
                  from: { id: 123 },
                  data: "zimo:approve:apr_7:v2",
                  message: { message_id: 6, chat: { id: 456, type: "private" } },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const tg = new TelegramChannelAdapter({
      botToken: "tok_test",
      apiBaseUrl: "https://tg.test",
      fetchImpl,
    });
    const events: InboundChannelEvent[] = [];
    const count = await tg.pollOnce(async (ev) => {
      events.push(ev);
    }, 0);
    expect(count).toBe(2);
    expect(events[0]).toMatchObject({ kind: "text", externalUserId: "123", isGroup: false, text: "/status" });
    expect(events[1]).toMatchObject({
      kind: "approval_callback",
      callbackId: "cb_11",
      approvalAction: { decision: "APPROVED", approvalId: "apr_7", planVersion: 2 },
    });

    await tg.sendApprovalCard("456", { approvalId: "apr_7", taskId: "task_1", planVersion: 2 });
    await tg.answerCallback("cb_11", "Approved");
    expect(calls.some((c) => c.url.endsWith("/sendMessage"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/answerCallbackQuery"))).toBe(true);
  });

  it("DingTalkChannelAdapter opens Stream, ACKs ping/callback, parses card action, and posts webhook reply", async () => {
    const ws = new FakeWebSocket();
    const webhookPosts: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/gateway/connections/open")) {
        return new Response(
          JSON.stringify({ endpoint: "wss://dt.test/stream", ticket: "tkt_1" }),
          { status: 200 },
        );
      }
      webhookPosts.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const dt = new DingTalkChannelAdapter({
      clientId: "cid",
      clientSecret: "csec",
      openApiBaseUrl: "https://api.dt.test",
      fetchImpl,
      webSocketFactory: () => ws,
    });
    const events: InboundChannelEvent[] = [];
    await dt.start(async (ev) => {
      events.push(ev);
    });
    ws.emitMessage({ type: "SYSTEM", headers: { topic: "ping", messageId: "p1" }, data: "{\"opaque\":1}" });
    ws.emitMessage({
      type: "CALLBACK",
      headers: { topic: "/v1.0/im/bot/messages/get", messageId: "m1" },
      data: JSON.stringify({
        msgId: "dm_1",
        senderStaffId: "staff_1",
        conversationId: "conv_dt",
        conversationType: "1",
        text: { content: "/tasks" },
        sessionWebhook: "https://hook.dt.test/reply",
      }),
    });
    ws.emitMessage({
      type: "CALLBACK",
      headers: { topic: "/v1.0/card/instances/callback", messageId: "m2" },
      data: JSON.stringify({
        outTrackId: "trk_1",
        userId: "staff_1",
        conversationId: "conv_dt",
        actionValue: "zimo:reject:apr_2:v1",
      }),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(ws.sent).toHaveLength(3);
    expect(events[0]).toMatchObject({ kind: "text", externalUserId: "staff_1", isGroup: false, text: "/tasks" });
    expect(events[1]).toMatchObject({
      kind: "approval_callback",
      approvalAction: { decision: "REJECTED", approvalId: "apr_2", planVersion: 1 },
    });
    await dt.sendText("conv_dt", "ok", events[0]?.rawReplyContext);
    expect(webhookPosts).toHaveLength(1);
    await dt.stop();
    expect(ws.closed).toBe(true);
  });

  it("QqChannelAdapter authenticates, identifies on Hello, parses C2C/interaction events, and sends passive reply", async () => {
    const ws = new FakeWebSocket();
    const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "qq_tok", expires_in: 7200 }), { status: 200 });
      }
      if (u.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://qq.test/ws" }), { status: 200 });
      }
      sentPayloads.push({ url: u, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const qq = new QqChannelAdapter({
      appId: "app_1",
      clientSecret: "sec_1",
      apiBaseUrl: "https://api.qq.test",
      tokenUrl: "https://bots.qq.test/app/getAppAccessToken",
      fetchImpl,
      webSocketFactory: () => ws,
    });
    const events: InboundChannelEvent[] = [];
    await qq.start(async (ev) => {
      events.push(ev);
    });
    ws.emitMessage({ op: 10, d: { heartbeat_interval: 60_000 } });
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ op: 2, d: { token: "QQBot qq_tok" } });
    ws.emitMessage({
      op: 0,
      s: 2,
      t: "C2C_MESSAGE_CREATE",
      d: { id: "qq_m1", author: { user_openid: "openid_1" }, content: "hello" },
    });
    ws.emitMessage({
      op: 0,
      s: 3,
      t: "INTERACTION_CREATE",
      d: {
        id: "int_1",
        user_openid: "openid_1",
        data: { resolved: { button_data: "zimo:approve:apr_3:v1" } },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(events[0]).toMatchObject({ kind: "text", externalUserId: "openid_1", isGroup: false, text: "hello" });
    expect(events[1]).toMatchObject({
      kind: "approval_callback",
      approvalAction: { decision: "APPROVED", approvalId: "apr_3", planVersion: 1 },
    });
    await qq.sendText("openid_1", "reply 1", events[0]?.rawReplyContext);
    await qq.sendText("openid_1", "reply 2", events[0]?.rawReplyContext);
    expect(sentPayloads[0]?.body).toMatchObject({ msg_id: "qq_m1", msg_seq: 1 });
    expect(sentPayloads[1]?.body).toMatchObject({ msg_id: "qq_m1", msg_seq: 2 });
    await qq.stop();
    expect(ws.closed).toBe(true);
  });
});

describe("zimo channel CLI", () => {
  it("supports pair, bind, list, revoke, and status --json without leaking secrets", async () => {
    const zimoHome = makeTempDir("zimo-chan-cli-");
    const run = async (args: string[]) => {
      let out = "";
      let err = "";
      const code = await runZimoCli([...args, "--zimo-home", zimoHome, "--json"], {
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        env: { ZIMO_TELEGRAM_BOT_TOKEN: "super-secret-value" },
        cwd: () => zimoHome,
      });
      return { code, out, err };
    };

    const paired = await run(["channel", "pair", "telegram", "--label", "phone"]);
    expect(paired.code).toBe(0);
    expect((JSON.parse(paired.out) as { code: string }).code).toMatch(/^ZIMO-[A-F0-9]{4}-[A-F0-9]{4}$/);

    const bound = await run(["channel", "bind", "telegram", "u_9", "--chat-id", "c_9", "--conversation", "conv_9"]);
    expect(bound.code).toBe(0);
    const bindingId = (JSON.parse(bound.out) as { bindingId: string }).bindingId;

    const listed = await run(["channel", "list"]);
    expect(listed.code).toBe(0);
    expect((JSON.parse(listed.out) as { bindings: unknown[] }).bindings).toHaveLength(1);

    const status = await run(["channel", "status"]);
    expect(status.code).toBe(0);
    expect(status.out).not.toContain("super-secret-value");
    expect((JSON.parse(status.out) as { activeBindings: number }).activeBindings).toBe(1);

    const revoked = await run(["channel", "revoke", bindingId]);
    expect(revoked.code).toBe(0);
    expect((JSON.parse(revoked.out) as { revoked: boolean }).revoked).toBe(true);
  });
});

import { createServer as createNetServer } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { NapCatChannel } from "../../src/adapters/napcat/napcat-channel.js";
import {
  buildGetFriendMsgHistoryParams,
  buildSendPrivateForwardMsgParams,
  buildSendPrivateMsgParams,
  parseOneBotFriendHistoryResponse,
  parseOneBotPrivateMessageEvent,
  splitTextIntoChunks
} from "../../src/adapters/napcat/onebot-protocol.js";
import type { ChannelInboundMessage } from "../../src/domain/types.js";

describe("NapCat OneBot 11 protocol contract", () => {
  test("parses private message event with reply, text, image, and forward segments while ignoring self and non-private events", () => {
    const privateEvent = {
      time: 1718000000,
      self_id: 123456789,
      post_type: "message",
      message_type: "private",
      sub_type: "friend",
      message_id: 100000001,
      user_id: 987654321,
      font: 0,
      raw_message: "你好",
      sender: {
        user_id: 987654321,
        nickname: "OwnerNick",
        sex: "unknown",
        age: 0,
        card: ""
      },
      message: [
        { type: "reply", data: { id: "99999999" } },
        { type: "text", data: { text: "看看这张图 " } },
        {
          type: "image",
          data: {
            file: "6B4DE3DFD1BD271E3297859D41C530F5.jpg",
            url: "https://gchat.qpic.cn/gchatpic_new/abc",
            sub_type: 0
          }
        },
        {
          type: "forward",
          data: {
            id: "fwd-res-42"
          }
        }
      ]
    };

    const parsed = parseOneBotPrivateMessageEvent(privateEvent, "qq-napcat");

    expect(parsed).toEqual({
      messageId: "100000001",
      channelId: "qq-napcat",
      senderId: "987654321",
      conversationType: "private",
      conversationId: "private:987654321",
      timestampMs: 1718000000000,
      replyToMessageId: "99999999",
      text: "看看这张图",
      segments: [
        { type: "reply", messageId: "99999999" },
        { type: "text", text: "看看这张图 " },
        {
          type: "image",
          file: "6B4DE3DFD1BD271E3297859D41C530F5.jpg",
          url: "https://gchat.qpic.cn/gchatpic_new/abc",
          summary: undefined
        },
        { type: "forward", id: "fwd-res-42" }
      ],
      attachments: [
        {
          kind: "image",
          url: "https://gchat.qpic.cn/gchatpic_new/abc",
          title: "6B4DE3DFD1BD271E3297859D41C530F5.jpg",
          metadata: {
            file: "6B4DE3DFD1BD271E3297859D41C530F5.jpg",
            subType: 0
          }
        },
        {
          kind: "forward",
          metadata: {
            forwardId: "fwd-res-42"
          }
        }
      ],
      rawMetadata: {
        platform: "onebot11",
        subType: "friend",
        selfId: "123456789",
        senderNickname: "OwnerNick",
        rawMessage: "你好"
      }
    });

    // Self-message must be ignored
    expect(
      parseOneBotPrivateMessageEvent(
        {
          ...privateEvent,
          user_id: 123456789,
          sender: { user_id: 123456789, nickname: "Kokoro" }
        },
        "qq-napcat"
      )
    ).toBeUndefined();

    // Group message must be ignored
    expect(
      parseOneBotPrivateMessageEvent(
        {
          ...privateEvent,
          message_type: "group",
          group_id: 555666
        },
        "qq-napcat"
      )
    ).toBeUndefined();

    // Heartbeat / meta_event must be ignored
    expect(
      parseOneBotPrivateMessageEvent(
        {
          time: 1718000005,
          self_id: 123456789,
          post_type: "meta_event",
          meta_event_type: "heartbeat"
        },
        "qq-napcat"
      )
    ).toBeUndefined();
  });

  test("parses escaped-string json share cards (detail_1 qqdocurl and news jumpUrl) and unknown segments into share/other", () => {
    const bilibiliCardJson = JSON.stringify({
      app: "com.tencent.miniapp_01",
      prompt: "[QQ小程序] 哔哩哔哩",
      meta: {
        detail_1: {
          title: "哔哩哔哩",
          desc: "从零手写 TypeScript Agent 核心",
          qqdocurl: "https://www.bilibili.com/video/BV1xx411c7mD",
          url: "https://m.q.qq.com/a/s/fallback",
          preview: "https://i0.hdslb.com/bfs/archive/cover.jpg"
        }
      }
    });

    const newsCardJson = JSON.stringify({
      app: "com.tencent.structmsg",
      meta: {
        news: {
          title: "SQLite FTS5 Practical Guide",
          desc: "Lightweight full-text indexing without external servers",
          jumpUrl: "https://example.com/sqlite-fts5",
          preview: "https://example.com/cover.png"
        }
      }
    });

    const bilibiliEvent = parseOneBotPrivateMessageEvent(
      {
        time: 1718000100,
        self_id: 123456789,
        post_type: "message",
        message_type: "private",
        message_id: -2000001,
        user_id: 987654321,
        message: [
          { type: "json", data: { data: bilibiliCardJson } },
          { type: "face", data: { id: 178 } }
        ]
      },
      "qq-napcat"
    );

    expect(bilibiliEvent?.messageId).toBe("-2000001");
    expect(bilibiliEvent?.text).toBe("");
    expect(bilibiliEvent?.segments).toEqual([
      {
        type: "share",
        url: "https://www.bilibili.com/video/BV1xx411c7mD",
        title: "哔哩哔哩",
        summary: "从零手写 TypeScript Agent 核心",
        imageUrl: "https://i0.hdslb.com/bfs/archive/cover.jpg"
      },
      {
        type: "other",
        rawType: "face",
        data: { id: 178 }
      }
    ]);
    expect(bilibiliEvent?.attachments).toEqual([
      {
        kind: "share",
        url: "https://www.bilibili.com/video/BV1xx411c7mD",
        title: "哔哩哔哩",
        metadata: {
          summary: "从零手写 TypeScript Agent 核心",
          imageUrl: "https://i0.hdslb.com/bfs/archive/cover.jpg",
          app: "com.tencent.miniapp_01"
        }
      }
    ]);

    const newsEvent = parseOneBotPrivateMessageEvent(
      {
        time: 1718000200,
        self_id: 123456789,
        post_type: "message",
        message_type: "private",
        message_id: 100000002,
        user_id: 987654321,
        message: [
          { type: "json", data: { data: newsCardJson } },
          { type: "text", data: { text: "这个检索方案不错" } }
        ]
      },
      "qq-napcat"
    );

    expect(newsEvent?.text).toBe("这个检索方案不错");
    expect(newsEvent?.segments[0]).toEqual({
      type: "share",
      url: "https://example.com/sqlite-fts5",
      title: "SQLite FTS5 Practical Guide",
      summary: "Lightweight full-text indexing without external servers",
      imageUrl: "https://example.com/cover.png"
    });

    const malformedJsonEvent = parseOneBotPrivateMessageEvent(
      {
        time: 1718000300,
        self_id: 123456789,
        post_type: "message",
        message_type: "private",
        message_id: 100000003,
        user_id: 987654321,
        message: [{ type: "json", data: { data: "{not-valid-json" } }]
      },
      "qq-napcat"
    );
    expect(malformedJsonEvent?.segments).toEqual([
      {
        type: "other",
        rawType: "json",
        data: { data: "{not-valid-json" }
      }
    ]);
  });

  test("formats send_private_msg, send_private_forward_msg node payloads, chunking, and get_friend_msg_history mapping", () => {
    const target = {
      channelId: "qq-napcat",
      conversationType: "private" as const,
      conversationId: "private:987654321",
      recipientId: "987654321"
    };

    expect(buildSendPrivateMsgParams(target, "测试回复")).toEqual({
      user_id: 987654321,
      message: [{ type: "text", data: { text: "测试回复" } }],
      auto_escape: false
    });

    const forwardParams = buildSendPrivateForwardMsgParams(
      target,
      {
        digestId: "dig_001",
        generatedAtMs: 1718000500000,
        entries: [
          {
            index: 1,
            captureId: "cap_1",
            title: "TypeScript Core",
            originalLinks: ["https://example.com/ts"],
            summary: "轻量级端口解耦架构",
            keyPoints: ["ports", "adapters"],
            rawAnnotations: ["值得参考"],
            relatedCaptures: [],
            extractionQuality: "full",
            createdAtMs: 1718000100000
          }
        ],
        inProgressItems: [
          {
            captureId: "cap_2",
            preview: "长播客还在消化",
            createdAtMs: 1718000200000
          }
        ],
        renderedText: "Kokoro Digest（本次新增 1 条）..."
      },
      { selfId: "123456789", nickname: "Kokoro" }
    );

    expect(forwardParams.user_id).toBe(987654321);
    expect(forwardParams.messages).toHaveLength(3);
    expect(forwardParams.messages[0]).toEqual({
      type: "node",
      data: {
        user_id: "123456789",
        nickname: "Kokoro",
        content: [{ type: "text", data: { text: "Kokoro Digest（本次新增 1 条）" } }]
      }
    });
    expect(forwardParams.messages[1].type).toBe("node");
    expect(forwardParams.messages[1].data.user_id).toBe("123456789");
    expect(forwardParams.messages[1].data.nickname).toBe("Kokoro");
    expect(forwardParams.messages[1].data.content[0].type).toBe("text");
    expect(forwardParams.messages[1].data.content[0].data.text).toContain("#1 TypeScript Core");
    expect(forwardParams.messages[1].data.content[0].data.text).toContain("https://example.com/ts");
    expect(forwardParams.messages[2].data.content[0].data.text).toContain("仍在处理中");
    expect(forwardParams.messages[2].data.content[0].data.text).toContain("长播客还在消化");

    expect(splitTextIntoChunks("第一行\n第二行\n第三行", 7)).toEqual([
      "第一行\n第二行",
      "第三行"
    ]);

    expect(buildGetFriendMsgHistoryParams("private:987654321", { count: 30 })).toEqual({
      user_id: 987654321,
      message_seq: 0,
      count: 30,
      reverseOrder: false
    });

    const historyMessages = parseOneBotFriendHistoryResponse(
      {
        messages: [
          {
            self_id: 123456789,
            user_id: 987654321,
            time: 1718000200,
            message_id: 202,
            message_seq: 202,
            message_type: "private",
            sub_type: "friend",
            sender: { user_id: 987654321, nickname: "Owner" },
            message: [{ type: "text", data: { text: "第二条离线消息" } }]
          },
          {
            self_id: 123456789,
            user_id: 987654321,
            time: 1718000150,
            message_id: 201,
            message_seq: 201,
            message_type: "private",
            sub_type: "friend",
            sender: { user_id: 123456789, nickname: "Kokoro" },
            message: [{ type: "text", data: { text: "bot own msg should skip" } }]
          },
          {
            self_id: 123456789,
            user_id: 987654321,
            time: 1718000100,
            message_id: 200,
            message_seq: 200,
            message_type: "private",
            sub_type: "friend",
            sender: { user_id: 987654321, nickname: "Owner" },
            message: [{ type: "text", data: { text: "第一条离线消息" } }]
          }
        ]
      },
      "qq-napcat",
      "987654321"
    );

    expect(historyMessages.map((m) => [m.messageId, m.text])).toEqual([
      ["200", "第一条离线消息"],
      ["202", "第二条离线消息"]
    ]);
  });

  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startMockNapCatServer(): Promise<{
    url: string;
    server: WebSocketServer;
    getSockets: () => WebSocket[];
    getAuthHeaders: () => Array<string | undefined>;
    receivedActions: Array<{ action: string; params: Record<string, unknown>; echo: string }>;
    setActionHandler: (
      handler: (req: { action: string; params: Record<string, unknown>; echo: string }, ws: WebSocket) => void
    ) => void;
  }> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected server address");
    }
    const sockets: WebSocket[] = [];
    const authHeaders: Array<string | undefined> = [];
    const receivedActions: Array<{
      action: string;
      params: Record<string, unknown>;
      echo: string;
    }> = [];

    let actionHandler = (
      req: { action: string; params: Record<string, unknown>; echo: string },
      ws: WebSocket
    ) => {
      ws.send(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: 9001 },
          echo: req.echo
        })
      );
    };

    server.on("connection", (ws, req) => {
      sockets.push(ws);
      authHeaders.push(req.headers.authorization);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as {
          action: string;
          params: Record<string, unknown>;
          echo: string;
        };
        receivedActions.push(parsed);
        actionHandler(parsed, ws);
      });
    });

    cleanups.push(async () => {
      for (const s of sockets) {
        s.terminate();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    return {
      url: `ws://127.0.0.1:${address.port}`,
      server,
      getSockets: () => sockets,
      getAuthHeaders: () => authHeaders,
      receivedActions,
      setActionHandler: (handler) => {
        actionHandler = handler;
      }
    };
  }

  test("NapCatChannel authenticates via Bearer token, ignores heartbeats, delivers private events, correlates echo actions, and never calls set_msg_emoji_like", async () => {
    const mock = await startMockNapCatServer();
    const received: ChannelInboundMessage[] = [];

    const channel = new NapCatChannel({
      wsUrl: mock.url,
      accessToken: "test-napcat-token",
      channelId: "qq-napcat",
      nickname: "Kokoro"
    });
    cleanups.push(() => channel.stop());

    await channel.start((msg) => {
      received.push(msg);
    });

    expect(mock.getAuthHeaders()).toEqual(["Bearer test-napcat-token"]);
    const serverWs = mock.getSockets()[0];

    // Send heartbeat + private message event + notice event
    serverWs.send(
      JSON.stringify({
        time: 1718000000,
        self_id: 123456789,
        post_type: "meta_event",
        meta_event_type: "heartbeat"
      })
    );
    serverWs.send(
      JSON.stringify({
        time: 1718000001,
        self_id: 123456789,
        post_type: "notice",
        notice_type: "friend_recall"
      })
    );
    serverWs.send(
      JSON.stringify({
        time: 1718000002,
        self_id: 123456789,
        post_type: "message",
        message_type: "private",
        sub_type: "friend",
        message_id: 5001,
        user_id: 987654321,
        sender: { user_id: 987654321, nickname: "Owner" },
        message: [{ type: "text", data: { text: "https://example.com/ws-check" } }]
      })
    );

    await expect
      .poll(() => received.length, { timeout: 2000 })
      .toBe(1);
    expect(received[0].messageId).toBe("5001");
    expect(received[0].text).toBe("https://example.com/ws-check");

    // Outbound text & forward digest
    const target = {
      channelId: "qq-napcat",
      conversationType: "private" as const,
      conversationId: "private:987654321",
      recipientId: "987654321"
    };

    await channel.sendText(target, "确认收到");
    await channel.sendForwardDigest(target, {
      digestId: "dig_ws_1",
      generatedAtMs: 1718000100000,
      entries: [
        {
          index: 1,
          captureId: "cap_ws_1",
          title: "WS Check",
          originalLinks: ["https://example.com/ws-check"],
          summary: "WS 通道测试",
          keyPoints: ["要点"],
          rawAnnotations: [],
          relatedCaptures: [],
          extractionQuality: "full",
          createdAtMs: 1718000002000
        }
      ],
      inProgressItems: [],
      renderedText: "fallback text"
    });

    expect(mock.receivedActions.map((a) => a.action)).toEqual([
      "send_private_msg",
      "send_private_forward_msg"
    ]);
    expect(
      mock.receivedActions.some((a) => a.action === "set_msg_emoji_like")
    ).toBe(false);
    expect(
      (mock.receivedActions[1].params.messages as Array<{ data: { user_id: string } }>)[0].data
        .user_id
    ).toBe("123456789");
  });

  test("NapCatChannel falls back to chunked send_private_msg when send_private_forward_msg fails, fetches friend history, times out hung actions, and invokes onConnected on reconnect", async () => {
    const mock = await startMockNapCatServer();
    mock.setActionHandler((req, ws) => {
      if (req.action === "send_private_forward_msg") {
        ws.send(
          JSON.stringify({
            status: "failed",
            retcode: 100,
            wording: "forward msg rate limited",
            echo: req.echo
          })
        );
        return;
      }
      if (req.action === "get_friend_msg_history") {
        ws.send(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  self_id: 123456789,
                  user_id: 987654321,
                  time: 1718000200,
                  message_id: 702,
                  message_type: "private",
                  sender: { user_id: 987654321 },
                  message: [{ type: "text", data: { text: "later" } }]
                },
                {
                  self_id: 123456789,
                  user_id: 987654321,
                  time: 1718000100,
                  message_id: 701,
                  message_type: "private",
                  sender: { user_id: 987654321 },
                  message: [{ type: "text", data: { text: "earlier" } }]
                }
              ]
            },
            echo: req.echo
          })
        );
        return;
      }
      if (req.action === "send_private_msg") {
        const text = (req.params.message as Array<{ data: { text: string } }>)[0].data.text;
        if (text === "TIMEOUT") {
          return; // Intentionally never reply to test timeout
        }
        ws.send(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: { message_id: 999 },
            echo: req.echo
          })
        );
      }
    });

    let connectedCount = 0;
    const channel = new NapCatChannel({
      wsUrl: mock.url,
      channelId: "qq-napcat",
      selfId: "123456789",
      requestTimeoutMs: 100,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 60,
      maxTextChunkLength: 10
    });
    cleanups.push(() => channel.stop());

    await channel.start(
      () => {},
      {
        onConnected: () => {
          connectedCount += 1;
        }
      }
    );
    expect(connectedCount).toBe(1);

    const target = {
      channelId: "qq-napcat",
      conversationType: "private" as const,
      conversationId: "private:987654321",
      recipientId: "987654321"
    };

    // Fallback chunked send_private_msg on send_private_forward_msg failure
    await channel.sendForwardDigest(target, {
      digestId: "dig_fb_1",
      generatedAtMs: 1718000300000,
      entries: [
        {
          index: 1,
          captureId: "cap_1",
          originalLinks: ["https://example.com"],
          summary: "summary",
          keyPoints: [],
          rawAnnotations: [],
          relatedCaptures: [],
          extractionQuality: "full",
          createdAtMs: 1718000100000
        }
      ],
      inProgressItems: [],
      renderedText: "第一段内容\n第二段内容"
    });

    const msgActions = mock.receivedActions.filter((a) => a.action === "send_private_msg");
    expect(msgActions).toHaveLength(2);
    expect(
      msgActions.map((a) => (a.params.message as Array<{ data: { text: string } }>)[0].data.text)
    ).toEqual(["第一段内容", "第二段内容"]);
    expect(
      mock.receivedActions.some((a) => a.action === "set_msg_emoji_like")
    ).toBe(false);

    // Fetch history over WS
    const history = await channel.fetchPrivateHistory!("987654321", { count: 20 });
    expect(history.map((m) => [m.messageId, m.text])).toEqual([
      ["701", "earlier"],
      ["702", "later"]
    ]);

    // Echo timeout rejection
    await expect(channel.sendText(target, "TIMEOUT")).rejects.toThrow(/timed out/i);

    // Drop server-side socket -> automatic reconnect invokes onConnected again
    mock.getSockets()[0].close();
    await expect.poll(() => connectedCount, { timeout: 2000 }).toBe(2);
  });

  test("buildSendPrivateForwardMsgParams renders keyPoints, timestamped chapters, worthWatching, and deferredNotifications alongside entries identically to Digest text", () => {
    const target = {
      channelId: "qq-napcat",
      conversationType: "private" as const,
      conversationId: "private:987654321",
      recipientId: "987654321"
    };

    const forwardParams = buildSendPrivateForwardMsgParams(
      target,
      {
        digestId: "dig_full_1",
        generatedAtMs: 1718000600000,
        entries: [
          {
            index: 1,
            captureId: "cap_bili_1",
            title: "长播客架构拆解",
            originalLinks: ["https://www.bilibili.com/video/BV1full"],
            worthWatching: "值得精看",
            summary: "详细对比三种门控模式。",
            keyPoints: ["核心要点一：静默默认", "核心要点二：按需拉取"],
            chapters: [
              { title: "问题背景", startTime: "00:15", summary: "为什么周期推送令人反感" },
              { title: "门控实现", startTime: "12:40", summary: "每日配额与免打扰时段" }
            ],
            rawAnnotations: ["重点看 12:40"],
            relatedCaptures: [
              {
                captureId: "cap_prev",
                title: "旧版门控设计",
                relation: "continuation",
                reason: "延续了早期的配额思想",
                score: 0.9
              }
            ],
            extractionQuality: "limited",
            extractionError: "字幕缺失部分片段",
            createdAtMs: 1718000100000
          }
        ],
        inProgressItems: [],
        deferredNotifications: [
          {
            index: 2,
            id: "def_res_1",
            logId: "ag_1",
            sourceType: "research_result",
            taskId: "task_res_1",
            title: "SQLite WAL 稳定性调研",
            summary: "WAL 在单机容器下稳定。",
            payloadText: "调研完整结论：WAL 搭配 busy_timeout=5000 表现稳定。",
            reason: "low_urgency",
            createdAtMs: 1718000200000
          }
        ],
        renderedText: "fallback text"
      },
      { selfId: "123456789", nickname: "Kokoro" }
    );

    const nodeTexts = forwardParams.messages.map((m) => m.data.content[0].data.text);
    expect(nodeTexts.length).toBeGreaterThanOrEqual(3);

    const entryNode = nodeTexts[1];
    expect(entryNode).toContain("#1 长播客架构拆解");
    expect(entryNode).toContain("值不值得看：值得精看");
    expect(entryNode).toContain("提取受限（字幕缺失部分片段）");
    expect(entryNode).toContain("核心要点：");
    expect(entryNode).toContain("核心要点一：静默默认");
    expect(entryNode).toContain("章节要点：");
    expect(entryNode).toContain("[00:15] 问题背景：为什么周期推送令人反感");
    expect(entryNode).toContain("[12:40] 门控实现：每日配额与免打扰时段");
    expect(entryNode).toContain("重点看 12:40");
    expect(entryNode).toContain("[延伸关联] 旧版门控设计");

    const deferredNodesText = nodeTexts.slice(2).join("\n");
    expect(deferredNodesText).toContain("#2");
    expect(deferredNodesText).toContain("SQLite WAL 稳定性调研");
    expect(deferredNodesText).toContain("WAL 在单机容器下稳定。");
  });

  test("NapCatChannel.start retries transient initial ECONNREFUSED by default, fires onConnected when server comes up, and throws when retryOnInitialConnect is false", async () => {
    const reserveProbe = createNetServer();
    await new Promise<void>((resolve) =>
      reserveProbe.listen(0, "127.0.0.1", () => resolve())
    );
    const addr = reserveProbe.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to allocate test port");
    }
    const port = addr.port;
    await new Promise<void>((resolve) => reserveProbe.close(() => resolve()));

    const wsUrl = `ws://127.0.0.1:${port}`;

    // 1. retryOnInitialConnect: false preserves rejecting on initial failure
    const failFastChannel = new NapCatChannel({
      wsUrl,
      retryOnInitialConnect: false
    });
    cleanups.push(() => failFastChannel.stop());
    await expect(failFastChannel.start(() => {})).rejects.toThrow();

    // 2. Default retryOnInitialConnect: true survives cold-start ECONNREFUSED and connects later
    let connectedCount = 0;
    const received: ChannelInboundMessage[] = [];
    const coldStartChannel = new NapCatChannel({
      wsUrl,
      channelId: "qq-napcat",
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 60
    });
    cleanups.push(() => coldStartChannel.stop());

    await coldStartChannel.start(
      (msg) => {
        received.push(msg);
      },
      {
        onConnected: () => {
          connectedCount += 1;
        }
      }
    );
    expect(connectedCount).toBe(0);

    const lateServer = new WebSocketServer({ host: "127.0.0.1", port });
    const serverSockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const s of serverSockets) {
        s.terminate();
      }
      await new Promise<void>((resolve) => lateServer.close(() => resolve()));
    });
    lateServer.on("connection", (ws) => {
      serverSockets.push(ws);
      ws.send(
        JSON.stringify({
          time: 1718000500,
          self_id: 123456789,
          post_type: "message",
          message_type: "private",
          sub_type: "friend",
          message_id: 8801,
          user_id: 987654321,
          sender: { user_id: 987654321, nickname: "Owner" },
          message: [{ type: "text", data: { text: "cold start catchup ready" } }]
        })
      );
    });

    await expect.poll(() => connectedCount, { timeout: 2000 }).toBe(1);
    await expect.poll(() => received.length, { timeout: 2000 }).toBe(1);
    expect(received[0].text).toBe("cold start catchup ready");
  });

  test("NapCatChannel.fetchPrivateHistory returns [] on NapCat empty-history retcode 1200 (消息0不存在) and rethrows real errors", async () => {
    const mock = await startMockNapCatServer();
    let historyMode: "empty_1200" | "real_error" = "empty_1200";
    mock.setActionHandler((req, ws) => {
      if (req.action === "get_friend_msg_history") {
        if (historyMode === "empty_1200") {
          ws.send(
            JSON.stringify({
              status: "failed",
              retcode: 1200,
              message: "消息0不存在",
              wording: "消息0不存在",
              echo: req.echo
            })
          );
          return;
        }
        ws.send(
          JSON.stringify({
            status: "failed",
            retcode: 100,
            message: "internal error",
            wording: "internal error",
            echo: req.echo
          })
        );
      }
    });

    const channel = new NapCatChannel({
      wsUrl: mock.url,
      channelId: "qq-napcat",
      retryOnInitialConnect: false
    });
    cleanups.push(() => channel.stop());
    await channel.start(() => {});

    await expect(channel.fetchPrivateHistory!("2297472882")).resolves.toEqual([]);

    historyMode = "real_error";
    await expect(channel.fetchPrivateHistory!("2297472882")).rejects.toThrow(/100/);
  });
});

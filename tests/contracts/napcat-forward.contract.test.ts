import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { NapCatChannel } from "../../src/adapters/napcat/napcat-channel.js";
import {
  buildGetForwardMsgParams,
  parseOneBotForwardMessagesResponse
} from "../../src/adapters/napcat/onebot-protocol.js";

describe("NapCat OneBot 11 get_forward_msg contract", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startMockNapCatForwardServer(
    handler: (
      req: { action: string; params: Record<string, unknown>; echo: string },
      ws: WebSocket
    ) => void
  ): Promise<{
    url: string;
    receivedActions: Array<{ action: string; params: Record<string, unknown>; echo: string }>;
  }> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected server address");
    }

    const sockets: WebSocket[] = [];
    const receivedActions: Array<{
      action: string;
      params: Record<string, unknown>;
      echo: string;
    }> = [];

    server.on("connection", (ws) => {
      sockets.push(ws);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as {
          action: string;
          params: Record<string, unknown>;
          echo: string;
        };
        receivedActions.push(parsed);
        handler(parsed, ws);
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
      receivedActions
    };
  }

  test("builds get_forward_msg params with both id and message_id and parses child content nodes with speakers, reply context, links, and placeholder tolerance", () => {
    expect(buildGetForwardMsgParams("res-fwd-001")).toEqual({
      id: "res-fwd-001",
      message_id: "res-fwd-001"
    });
    expect(() => buildGetForwardMsgParams("   ")).toThrow(/empty/i);

    const parsed = parseOneBotForwardMessagesResponse(
      {
        messages: [
          {
            self_id: 123456789,
            user_id: 10002,
            time: 1717000200,
            message_id: "node-2",
            message_type: "group",
            sender: { user_id: 10002, nickname: "Bob", card: "Bob-Dev" },
            content: [
              { type: "reply", data: { id: "node-1" } },
              { type: "text", data: { text: "补充链接 https://example.com/fts5" } },
              { type: "forward", data: { id: "nested-fwd-1" } }
            ]
          },
          {
            self_id: 123456789,
            user_id: 123456789,
            time: 1717000100,
            message_id: "node-1",
            message_type: "group",
            sender: { user_id: 123456789, nickname: "Alice", card: "" },
            content: [
              { type: "text", data: { text: "先看下这个数据库方案" } }
            ]
          },
          {
            type: "node",
            data: {
              uin: "0",
              name: "",
              time: 1717000300,
              content: [
                {
                  type: "json",
                  data: {
                    data: JSON.stringify({
                      app: "com.tencent.structmsg",
                      meta: {
                        news: {
                          title: "SQLite WAL Guide",
                          desc: "Concurrency guide",
                          jumpUrl: "https://example.com/sqlite-wal"
                        }
                      }
                    })
                  }
                }
              ]
            }
          }
        ]
      },
      "qq-napcat",
      "res-fwd-001"
    );

    expect(parsed).toHaveLength(3);
    expect(parsed.map((m) => m.messageId)).toEqual([
      "node-1",
      "node-2",
      "res-fwd-001#2"
    ]);
    expect(parsed[0].senderId).toBe("123456789");
    expect(parsed[0].rawMetadata?.senderNickname).toBe("Alice");
    expect(parsed[0].text).toBe("先看下这个数据库方案");

    expect(parsed[1].senderId).toBe("10002");
    expect(parsed[1].replyToMessageId).toBe("node-1");
    expect(parsed[1].rawMetadata?.senderNickname).toBe("Bob-Dev");
    expect(parsed[1].segments).toContainEqual({ type: "forward", id: "nested-fwd-1" });

    expect(parsed[2].senderId).toBe("0");
    expect(parsed[2].attachments?.[0]).toMatchObject({
      kind: "share",
      url: "https://example.com/sqlite-wal",
      title: "SQLite WAL Guide"
    });
  });

  test("NapCatChannel.fetchForwardMessages recursively expands nested forwards, enforces maxDepth, guards cycles, and tolerates single nested node failures", async () => {
    const server = await startMockNapCatForwardServer((req, ws) => {
      if (req.action !== "get_forward_msg") {
        ws.send(JSON.stringify({ status: "failed", retcode: 1, echo: req.echo }));
        return;
      }

      const id = String(req.params.id ?? req.params.message_id ?? "");
      if (req.params.id !== req.params.message_id) {
        ws.send(
          JSON.stringify({
            status: "failed",
            retcode: 400,
            wording: "id and message_id mismatch",
            echo: req.echo
          })
        );
        return;
      }

      const fixtures: Record<string, unknown[]> = {
        "fwd-root": [
          {
            time: 1717000100,
            message_id: "r1",
            sender: { user_id: 2001, nickname: "Alice" },
            content: [{ type: "text", data: { text: "根消息1：讨论 Rust 异步" } }]
          },
          {
            time: 1717000200,
            message_id: "r2",
            sender: { user_id: 2002, nickname: "Bob" },
            content: [
              { type: "reply", data: { id: "r1" } },
              { type: "text", data: { text: "附带子讨论和坏节点" } },
              { type: "forward", data: { id: "fwd-child" } },
              { type: "forward", data: { id: "fwd-broken" } }
            ]
          },
          {
            time: 1717000300,
            message_id: "r3",
            sender: { user_id: 2003, nickname: "Carol" },
            content: [{ type: "text", data: { text: "根消息3：收尾总结" } }]
          }
        ],
        "fwd-child": [
          {
            time: 1717000050,
            message_id: "c1",
            sender: { user_id: 3001, nickname: "Dave" },
            content: [
              { type: "text", data: { text: "子层内容 https://example.com/tokio" } },
              { type: "forward", data: { id: "fwd-grandchild" } },
              { type: "forward", data: { id: "fwd-root" } } // cycle back to root!
            ]
          }
        ],
        "fwd-grandchild": [
          {
            time: 1717000010,
            message_id: "g1",
            sender: { user_id: 4001, nickname: "Eve" },
            content: [
              { type: "text", data: { text: "第三层内容" } },
              { type: "forward", data: { id: "fwd-too-deep" } }
            ]
          }
        ],
        "fwd-too-deep": [
          {
            time: 1717000005,
            message_id: "d1",
            sender: { user_id: 5001, nickname: "ShouldNotAppear" },
            content: [{ type: "text", data: { text: "超深层内容" } }]
          }
        ]
      };

      if (id === "fwd-broken") {
        ws.send(
          JSON.stringify({
            status: "failed",
            retcode: 102,
            wording: "forward resource expired",
            echo: req.echo
          })
        );
        return;
      }

      ws.send(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { messages: fixtures[id] ?? [] },
          echo: req.echo
        })
      );
    });

    const channel = new NapCatChannel({
      wsUrl: server.url,
      channelId: "qq-napcat"
    });
    cleanups.push(() => channel.stop());
    await channel.start(() => {});

    const messages = await channel.fetchForwardMessages("fwd-root", { maxDepth: 3 });

    // Both id and message_id sent on every get_forward_msg call
    expect(server.receivedActions.length).toBeGreaterThanOrEqual(4);
    for (const action of server.receivedActions) {
      expect(action.action).toBe("get_forward_msg");
      expect(action.params.id).toBe(action.params.message_id);
    }
    // Should NOT fetch fwd-too-deep because maxDepth=3 stops at depth 3 (0=root,1=child,2=grandchild)
    expect(
      server.receivedActions.some((a) => a.params.id === "fwd-too-deep")
    ).toBe(false);

    // Preserves tree/chronological order across levels: r1, r2 -> c1 -> g1, r3
    expect(messages.map((m) => [m.messageId, m.rawMetadata?.forwardDepth])).toEqual([
      ["r1", 0],
      ["r2", 0],
      ["c1", 1],
      ["g1", 2],
      ["r3", 0]
    ]);

    expect(messages[1].replyToMessageId).toBe("r1");
    expect(messages[1].rawMetadata?.forwardErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("fwd-broken")
      ])
    );
    expect(messages[2].rawMetadata?.forwardWarnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("fwd-root")
      ])
    );
    expect(messages[3].rawMetadata?.forwardWarnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("fwd-too-deep")
      ])
    );
  });
});

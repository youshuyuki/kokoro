import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { OpenAIModelGateway } from "../../src/adapters/openai/openai-model-gateway.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import { WorkspaceDatabase } from "../../src/workspace/database.js";
import {
  FakeChannelPort,
  FakeExternalToolsPort,
  VirtualClock
} from "../helpers/fakes.js";

interface CapturedHttpRequest {
  method: string;
  url: string;
  authorization?: string;
  body: Record<string, unknown>;
}

describe("OpenAI-compatible tiered ModelGateway contract", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startMockOpenAIServer(
    responder: (req: CapturedHttpRequest) => {
      status?: number;
      body: unknown;
    }
  ): Promise<{
    baseUrl: string;
    requests: CapturedHttpRequest[];
  }> {
    const requests: CapturedHttpRequest[] = [];
    const server = createServer(
      async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const captured: CapturedHttpRequest = {
          method: req.method ?? "GET",
          url: req.url ?? "/",
          authorization: req.headers.authorization,
          body: parsedBody
        };
        requests.push(captured);

        const result = responder(captured);
        res.statusCode = result.status ?? 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(result.body));
      }
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected HTTP server address");
    }

    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve()))
    );

    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      requests
    };
  }

  test("routes classifyIntent to independent router endpoint with json_object response_format and captures TokenUsage", async () => {
    const routerServer = await startMockOpenAIServer(() => ({
      body: {
        id: "chatcmpl-router-1",
        object: "chat.completion",
        model: "router-mini-2026",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: JSON.stringify({
                intent: "capture",
                confidence: 0.92,
                reason: "forwarded link with casual note"
              })
            }
          }
        ],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 24,
          total_tokens: 144
        }
      }
    }));

    const mainServer = await startMockOpenAIServer(() => ({
      status: 500,
      body: { error: "main endpoint should not be called by classifyIntent" }
    }));

    const gateway = new OpenAIModelGateway({
      router: {
        baseUrl: routerServer.baseUrl,
        apiKey: "router-secret-key",
        model: "router-mini"
      },
      main: {
        baseUrl: `${mainServer.baseUrl}/v1`,
        apiKey: "main-secret-key",
        model: "main-strong"
      }
    });

    const result = await gateway.classifyIntent({
      text: "看看这个 Rust 异步运行时文章",
      hasLinks: true,
      hasAttachments: false
    });

    expect(routerServer.requests).toHaveLength(1);
    expect(mainServer.requests).toHaveLength(0);
    expect(routerServer.requests[0].method).toBe("POST");
    expect(routerServer.requests[0].url).toBe("/v1/chat/completions");
    expect(routerServer.requests[0].authorization).toBe("Bearer router-secret-key");
    expect(routerServer.requests[0].body.model).toBe("router-mini");
    expect(routerServer.requests[0].body.response_format).toEqual({
      type: "json_object"
    });

    expect(result).toEqual({
      data: {
        intent: "capture",
        confidence: 0.92,
        reason: "forwarded link with casual note"
      },
      usage: {
        inputTokens: 120,
        outputTokens: 24,
        totalTokens: 144,
        model: "router-mini-2026"
      }
    });
  });

  test("routes digestCapture and replyDirective to independent main endpoint, handles multimodal images and errors, and records TokenUsage via runtime", async () => {
    const routerServer = await startMockOpenAIServer(() => ({
      body: {
        model: "router-fast-v1",
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                intent: "capture",
                confidence: 0.95,
                reason: "note with image"
              })
            }
          }
        ],
        usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 }
      }
    }));

    let failMain = false;
    const mainServer = await startMockOpenAIServer((req) => {
      if (failMain) {
        return { status: 429, body: { error: "rate limit" } };
      }
      const messages = req.body.messages as Array<{ role: string; content: unknown }>;
      const userContent = messages[1]?.content;
      const isReply =
        typeof userContent === "string" && userContent.includes("recentDigestEntries");

      if (isReply) {
        return {
          body: {
            model: "main-reasoner-v1",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({ replyText: "已为你总结要点" })
                }
              }
            ],
            usage: { prompt_tokens: 80, completion_tokens: 18, total_tokens: 98 }
          }
        };
      }

      return {
        body: {
          model: "main-reasoner-v1",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  title: "架构截图笔记",
                  summary: "展示端口适配器分层图",
                  keyPoints: ["ports", "adapters"],
                  tags: ["architecture"],
                  worthWatching: "值得精读"
                })
              }
            }
          ],
          usage: { prompt_tokens: 310, completion_tokens: 55, total_tokens: 365 }
        }
      };
    });

    const gateway = new OpenAIModelGateway({
      router: {
        baseUrl: routerServer.baseUrl,
        apiKey: "router-key",
        model: "router-fast"
      },
      main: {
        baseUrl: `${mainServer.baseUrl}/v1`,
        apiKey: "main-key",
        model: "main-reasoner"
      }
    });

    // Multimodal digestCapture directly
    const digestRes = await gateway.digestCapture({
      captureId: "cap_img_1",
      rawText: "看看这张架构图",
      annotations: ["看看这张架构图"],
      links: [],
      sourceItems: [
        {
          messageId: "m-img",
          timestampMs: 1718000000000,
          text: "看看这张架构图",
          attachments: [
            { kind: "image", url: "https://example.com/arch.png" }
          ]
        }
      ]
    });

    expect(routerServer.requests).toHaveLength(0);
    expect(mainServer.requests).toHaveLength(1);
    expect(mainServer.requests[0].url).toBe("/v1/chat/completions");
    expect(mainServer.requests[0].authorization).toBe("Bearer main-key");
    const sentMessages = mainServer.requests[0].body.messages as Array<{
      content: Array<{ type: string; image_url?: { url: string } }>;
    }>;
    expect(sentMessages[1].content[1]).toEqual({
      type: "image_url",
      image_url: { url: "https://example.com/arch.png", detail: "auto" }
    });
    expect(digestRes).toEqual({
      data: {
        title: "架构截图笔记",
        summary: "展示端口适配器分层图",
        keyPoints: ["ports", "adapters"],
        tags: ["architecture"],
        worthWatching: "值得精读"
      },
      usage: {
        inputTokens: 310,
        outputTokens: 55,
        totalTokens: 365,
        model: "main-reasoner-v1"
      }
    });

    // replyDirective -> main endpoint
    const replyRes = await gateway.replyDirective({
      text: "? 总结下",
      channelId: "qq-napcat",
      conversationId: "private:987654321"
    });
    expect(replyRes).toEqual({
      data: { replyText: "已为你总结要点" },
      usage: {
        inputTokens: 80,
        outputTokens: 18,
        totalTokens: 98,
        model: "main-reasoner-v1"
      }
    });

    // HTTP error throws clearly
    failMain = true;
    await expect(
      gateway.replyDirective({
        text: "? fail",
        channelId: "qq-napcat",
        conversationId: "private:987654321"
      })
    ).rejects.toThrow(/429/);
    failMain = false;

    // Runtime integration records TokenUsage into WorkspaceDatabase
    const dataDir = mkdtempSync(path.join(tmpdir(), "kokoro-openai-rt-"));
    cleanups.push(async () => rmSync(dataDir, { recursive: true, force: true }));
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const runtime = createKokoroRuntime(
      {
        channel,
        modelGateway: gateway,
        externalTools: new FakeExternalToolsPort(),
        clock
      },
      { ownerIds: ["owner-1"], dataDir, debounceMs: 10_000 }
    );
    cleanups.push(() => runtime.stop());

    await runtime.start();
    await channel.emitInbound({
      messageId: "rt-msg-1",
      text: "记一个云端网关用法"
    });
    await clock.advanceByAsync(10_000);
    await runtime.whenIdle();
    await runtime.stop();

    const db = new WorkspaceDatabase(path.join(dataDir, "kokoro.db"));
    cleanups.push(async () => db.close());
    const usageRecords = db.listUsageRecords();
    expect(usageRecords.map((r) => [r.operation, r.model, r.inputTokens, r.outputTokens, r.totalTokens])).toEqual([
      ["classifyIntent", "router-fast-v1", 40, 12, 52],
      ["digestCapture", "main-reasoner-v1", 310, 55, 365]
    ]);
  });

  test("supports OpenAI tools/tool_calls for planResearchStep and structured JSON synthesis for synthesizeResearch on main tier", async () => {
    const routerServer = await startMockOpenAIServer(() => ({
      status: 500,
      body: { error: "router should not be called by research methods" }
    }));

    let mainCallCount = 0;
    const mainServer = await startMockOpenAIServer((req) => {
      mainCallCount += 1;
      if (mainCallCount === 1) {
        return {
          body: {
            id: "chatcmpl-res-1",
            model: "main-research-2026",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_ws_1",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({ query: "SQLite WAL concurrent writes" })
                      }
                    }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 180, completion_tokens: 25, total_tokens: 205 }
          }
        };
      }

      if (mainCallCount === 2) {
        return {
          body: {
            id: "chatcmpl-res-2",
            model: "main-research-2026",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "SQLite WAL 支持多读者单写者并发，配合 busy_timeout 可保持稳定。"
                }
              }
            ],
            usage: { prompt_tokens: 260, completion_tokens: 40, total_tokens: 300 }
          }
        };
      }

      return {
        body: {
          id: "chatcmpl-res-3",
          model: "main-research-2026",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({
                  title: "SQLite WAL 并发稳定性调研",
                  summary: "WAL 模式下多读者与单写者可无阻塞并发，需配置 busy_timeout 避免写锁瞬时冲突。",
                  keyFindings: ["多读者不阻塞写者", "需设置 PRAGMA busy_timeout"],
                  gaps: ["未实测跨网络 NFS 挂载表现"],
                  sources: [{ title: "SQLite WAL Docs", url: "https://sqlite.org/wal.html" }],
                  highSignal: false,
                  requiresOwnerDecision: false
                })
              }
            }
          ],
          usage: { prompt_tokens: 220, completion_tokens: 80, total_tokens: 300 }
        }
      };
    });

    const gateway = new OpenAIModelGateway({
      router: {
        baseUrl: routerServer.baseUrl,
        apiKey: "router-key",
        model: "router-mini"
      },
      main: {
        baseUrl: `${mainServer.baseUrl}/v1`,
        apiKey: "main-key",
        model: "main-strong"
      }
    });

    const step1 = await gateway.planResearchStep({
      taskId: "task_r1",
      query: "调研 SQLite WAL 并发稳定性",
      stepIndex: 0,
      maxSteps: 22,
      observations: [],
      history: []
    });

    expect(routerServer.requests).toHaveLength(0);
    expect(mainServer.requests).toHaveLength(1);
    expect(mainServer.requests[0].body.tool_choice).toBe("auto");
    const tools = mainServer.requests[0].body.tools as Array<{
      type: string;
      function: { name: string };
    }>;
    expect(tools.map((t) => t.function.name)).toEqual(["web_search", "fetch_web_page"]);
    expect(step1).toEqual({
      data: {
        action: "tool_calls",
        toolCalls: [
          {
            id: "call_ws_1",
            toolName: "web_search",
            args: { query: "SQLite WAL concurrent writes" }
          }
        ]
      },
      usage: {
        inputTokens: 180,
        outputTokens: 25,
        totalTokens: 205,
        model: "main-research-2026"
      }
    });

    const step2 = await gateway.planResearchStep({
      taskId: "task_r1",
      query: "调研 SQLite WAL 并发稳定性",
      stepIndex: 1,
      maxSteps: 22,
      observations: [
        {
          stepIndex: 0,
          toolCallId: "call_ws_1",
          toolName: "web_search",
          args: { query: "SQLite WAL concurrent writes" },
          status: "ok",
          outputSummary: "Found SQLite WAL Docs",
          content: JSON.stringify([{ title: "SQLite WAL Docs", url: "https://sqlite.org/wal.html", snippet: "Readers do not block writers." }])
        }
      ],
      history: [
        {
          stepIndex: 0,
          toolCalls: step1.data.toolCalls!,
          results: [
            {
              toolCallId: "call_ws_1",
              toolName: "web_search",
              status: "ok",
              content: JSON.stringify([{ title: "SQLite WAL Docs", url: "https://sqlite.org/wal.html", snippet: "Readers do not block writers." }])
            }
          ]
        }
      ]
    });

    expect(mainServer.requests).toHaveLength(2);
    const step2Messages = mainServer.requests[1].body.messages as Array<Record<string, unknown>>;
    const assistantMsg = step2Messages.find((m) => m.role === "assistant");
    const toolMsg = step2Messages.find((m) => m.role === "tool");
    expect(assistantMsg?.tool_calls).toEqual([
      {
        id: "call_ws_1",
        type: "function",
        function: {
          name: "web_search",
          arguments: JSON.stringify({ query: "SQLite WAL concurrent writes" })
        }
      }
    ]);
    expect(toolMsg).toMatchObject({
      role: "tool",
      tool_call_id: "call_ws_1"
    });
    expect(step2.data).toMatchObject({
      action: "finish",
      summary: "SQLite WAL 支持多读者单写者并发，配合 busy_timeout 可保持稳定。"
    });

    const synth = await gateway.synthesizeResearch({
      taskId: "task_r1",
      query: "调研 SQLite WAL 并发稳定性",
      terminationReason: "max_steps",
      isPartial: true,
      stepsExecuted: 2,
      maxSteps: 2,
      observations: [
        {
          stepIndex: 0,
          toolCallId: "call_ws_1",
          toolName: "web_search",
          args: { query: "SQLite WAL concurrent writes" },
          status: "ok",
          outputSummary: "Found SQLite WAL Docs",
          content: "Readers do not block writers."
        }
      ]
    });

    expect(mainServer.requests).toHaveLength(3);
    expect(mainServer.requests[2].body.response_format).toEqual({ type: "json_object" });
    expect(synth).toEqual({
      data: {
        title: "SQLite WAL 并发稳定性调研",
        summary: "WAL 模式下多读者与单写者可无阻塞并发，需配置 busy_timeout 避免写锁瞬时冲突。",
        keyFindings: ["多读者不阻塞写者", "需设置 PRAGMA busy_timeout"],
        gaps: ["未实测跨网络 NFS 挂载表现"],
        sources: [{ title: "SQLite WAL Docs", url: "https://sqlite.org/wal.html" }],
        highSignal: false,
        requiresOwnerDecision: false
      },
      usage: {
        inputTokens: 220,
        outputTokens: 80,
        totalTokens: 300,
        model: "main-research-2026"
      }
    });
  });

  test("routes analyzeImage to main tier with Owner annotations and image_url parts, parses visual details, records TokenUsage, and throws on VLM failure", async () => {
    const routerServer = await startMockOpenAIServer(() => ({
      status: 500,
      body: { error: "router should not receive vision calls" }
    }));

    let failVlm = false;
    const mainServer = await startMockOpenAIServer(() => {
      if (failVlm) {
        return {
          status: 503,
          body: { error: "vision backend unavailable" }
        };
      }
      return {
        body: {
          model: "main-vision-2026",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  title: "SQLite FTS5 trigram 参数截图",
                  description: "展示终端里的 SQLite FTS5 trigram 建表命令和查询耗时对比图。",
                  extractedText: "CREATE VIRTUAL TABLE captures_fts USING fts5(tokenize='trigram');",
                  keyPoints: ["使用 trigram 分词器支持中文子串", "查询耗时从 120ms 降至 8ms"],
                  tags: ["sqlite", "fts5"]
                })
              }
            }
          ],
          usage: {
            prompt_tokens: 640,
            completion_tokens: 95,
            total_tokens: 735
          }
        }
      };
    });

    const gateway = new OpenAIModelGateway({
      router: {
        baseUrl: routerServer.baseUrl,
        apiKey: "router-key",
        model: "router-fast"
      },
      main: {
        baseUrl: `${mainServer.baseUrl}/v1`,
        apiKey: "main-vision-key",
        model: "main-vision"
      }
    });

    const result = await gateway.analyzeImage({
      captureId: "cap_vis_1",
      images: [
        { url: "https://gchat.qpic.cn/gchatpic_new/screenshot-1.png", detail: "high" },
        { url: "data:image/png;base64,iVBORw0KGgo=", detail: "auto" }
      ],
      annotations: ["重点看图里的 trigram 建表参数和性能对比"]
    });

    expect(routerServer.requests).toHaveLength(0);
    expect(mainServer.requests).toHaveLength(1);
    expect(mainServer.requests[0].method).toBe("POST");
    expect(mainServer.requests[0].url).toBe("/v1/chat/completions");
    expect(mainServer.requests[0].authorization).toBe("Bearer main-vision-key");
    expect(mainServer.requests[0].body.response_format).toEqual({ type: "json_object" });

    const sentMessages = mainServer.requests[0].body.messages as Array<{
      role: string;
      content: string | Array<{ type: string; text?: string; image_url?: { url: string; detail?: string } }>;
    }>;
    const userParts = sentMessages[1].content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string; detail?: string };
    }>;
    expect(userParts[0].type).toBe("text");
    expect(userParts[0].text).toContain("重点看图里的 trigram 建表参数和性能对比");
    expect(userParts[1]).toEqual({
      type: "image_url",
      image_url: {
        url: "https://gchat.qpic.cn/gchatpic_new/screenshot-1.png",
        detail: "high"
      }
    });
    expect(userParts[2]).toEqual({
      type: "image_url",
      image_url: {
        url: "data:image/png;base64,iVBORw0KGgo=",
        detail: "auto"
      }
    });

    expect(result).toEqual({
      data: {
        title: "SQLite FTS5 trigram 参数截图",
        description: "展示终端里的 SQLite FTS5 trigram 建表命令和查询耗时对比图。",
        extractedText: "CREATE VIRTUAL TABLE captures_fts USING fts5(tokenize='trigram');",
        keyPoints: ["使用 trigram 分词器支持中文子串", "查询耗时从 120ms 降至 8ms"],
        tags: ["sqlite", "fts5"]
      },
      usage: {
        inputTokens: 640,
        outputTokens: 95,
        totalTokens: 735,
        model: "main-vision-2026"
      }
    });

    failVlm = true;
    await expect(
      gateway.analyzeImage({
        captureId: "cap_vis_fail",
        images: [{ url: "https://example.com/broken.png" }],
        annotations: ["截图"]
      })
    ).rejects.toThrow(/503/);
  });
});

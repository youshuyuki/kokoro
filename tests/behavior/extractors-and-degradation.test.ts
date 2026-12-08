import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { createDefaultExternalTools } from "../../src/adapters/web/http-web-fetcher.js";
import type { KokoroRuntime } from "../../src/domain/types.js";
import type { ContentExtractor } from "../../src/extractors/registry.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import { WorkspaceDatabase } from "../../src/workspace/database.js";
import {
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  VirtualClock
} from "../helpers/fakes.js";

function listCaptureMarkdownFiles(dir: string): string[] {
  const capturesDir = path.join(dir, "captures");
  try {
    return readdirSync(capturesDir, { recursive: true })
      .map((entry) => path.join(capturesDir, String(entry)))
      .filter((filePath) => filePath.endsWith(".md"));
  } catch {
    return [];
  }
}

describe("Kokoro pluggable extractors and zero-loss degradation", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-ext-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function registerRuntime(runtime: KokoroRuntime): KokoroRuntime {
    activeRuntimes.push(runtime);
    return runtime;
  }

  afterEach(async () => {
    for (const runtime of activeRuntimes.splice(0)) {
      await runtime.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registers pluggable custom extractors, migrates legacy SQLite columns idempotently, indexes extracted content for search, and forwards it to ModelGateway & MarkdownArchive", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");

    // Seed a pre-Ticket-#5 v2 database without extraction_method / extracted_content / extraction_error
    const legacyDb = new DatabaseSync(sqlitePath);
    legacyDb.exec(`
      CREATE TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE captures (
        id TEXT PRIMARY KEY,
        created_seq INTEGER NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        digestion_status TEXT NOT NULL,
        extraction_quality TEXT NOT NULL,
        title TEXT,
        summary TEXT,
        key_points_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        worth_watching TEXT,
        related_captures_json TEXT NOT NULL DEFAULT '[]',
        original_links_json TEXT NOT NULL,
        raw_annotations_json TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        source_items_json TEXT NOT NULL,
        markdown_path TEXT,
        digest_seq INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        digested_at_ms INTEGER
      );
      INSERT INTO captures (
        id, created_seq, channel_id, conversation_id, owner_id,
        digestion_status, extraction_quality, title, summary,
        key_points_json, tags_json, worth_watching, related_captures_json,
        original_links_json, raw_annotations_json, raw_text, source_items_json,
        markdown_path, digest_seq, created_at_ms, updated_at_ms, digested_at_ms
      ) VALUES (
        'cap_legacy_1', 1, 'qq-personal', 'private:owner-1', 'owner-1',
        'completed', 'full', '旧版历史收藏', '旧版摘要内容',
        '["旧要点"]', '["legacy"]', NULL, '[]',
        '[]', '["旧批注"]', '旧版原始文本', '[]',
        NULL, 1, 1717000000000, 1717000000000, 1717000000000
      );
      INSERT INTO workspace_meta (key, value) VALUES ('digest_bookmark_seq', '1');
      CREATE VIRTUAL TABLE captures_fts USING fts5(
        capture_id UNINDEXED,
        title,
        summary,
        key_points,
        raw_annotations,
        raw_text,
        tags,
        tokenize='trigram'
      );
    `);
    legacyDb.close();

    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const cliPdfExtractor: ContentExtractor = {
      id: "cli-paper-extractor",
      kind: "cli",
      canExtract: (ctx) => ctx.links.some((l) => l.url.includes("custom.local/paper")),
      extract: async (ctx) => {
        const target = ctx.links.find((l) => l.url.includes("custom.local/paper"))!;
        return {
          method: "cli:paper-extract",
          extractedText: "全文核心结论：表面码在 量子纠错码 阈值实验中显著降低了逻辑比特错误率。",
          extractedPages: [
            {
              url: target.url,
              title: "Surface Code Threshold Paper",
              textContent: "全文核心结论：表面码在 量子纠错码 阈值实验中显著降低了逻辑比特错误率。",
              extractionStatus: "full"
            }
          ],
          handledUrls: [target.url],
          quality: "full"
        };
      }
    };

    modelGateway.onDigestCapture = async (input) => ({
      title: input.extractedPages?.[0]?.title ?? "论文笔记",
      summary: "论文摘要已结合实验数据整理完毕",
      keyPoints: ["表面码阈值显著降低"],
      tags: ["paper"]
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          customExtractors: [cliPdfExtractor]
        }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "custom-1",
      text: "https://custom.local/paper/42 重点看实验结论"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Verify ModelGateway received extractedPages & extractedContent
    expect(modelGateway.digestCalls).toHaveLength(1);
    expect(modelGateway.digestCalls[0].extractionMethod).toBe("cli:paper-extract");
    expect(modelGateway.digestCalls[0].extractedContent).toContain("量子纠错码");
    expect(modelGateway.digestCalls[0].extractedPages?.[0]).toMatchObject({
      url: "https://custom.local/paper/42",
      title: "Surface Code Threshold Paper",
      extractionStatus: "full"
    });
    // Ensure lower-priority web fetcher did not redundantly run on claimed URL
    expect(externalTools.fetchedUrls).toHaveLength(0);

    // Verify searchable via KnowledgeIndex/FTS5 on term present ONLY in extractedContent
    await channel.emitInbound({
      messageId: "custom-ask",
      text: "? 之前关于 量子纠错码 的内容"
    });
    await runtime.whenIdle();
    expect(modelGateway.replyCalls).toHaveLength(1);
    expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
      "Surface Code Threshold Paper"
    );

    // Verify Markdown Archive contains extraction metadata & extracted content
    const mdFiles = listCaptureMarkdownFiles(dataDir);
    expect(mdFiles).toHaveLength(1);
    const mdContent = readFileSync(mdFiles[0], "utf8");
    expect(mdContent).toContain("extraction_method: cli:paper-extract");
    expect(mdContent).toContain("量子纠错码");

    await runtime.stop();

    // Verify SQLite columns & legacy row preserved after idempotent migration
    const verifyDb = new WorkspaceDatabase(sqlitePath);
    const legacyRecord = verifyDb.getCaptureById("cap_legacy_1");
    expect(legacyRecord?.title).toBe("旧版历史收藏");
    const completed = verifyDb
      .listCompletedCaptures(10)
      .find((c) => c.title === "Surface Code Threshold Paper");
    expect(completed?.extractionMethod).toBe("cli:paper-extract");
    expect(completed?.extractedContent).toContain("量子纠错码");
    expect(completed?.extractionError).toBeUndefined();
    verifyDb.close();
  });

  test("recursively flattens nested QQ merged-forward records with speakers, chronology, reply context, and links, making dialogue searchable and tolerating single-node failure", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    channel.setForwardMessages("fwd-top", [
      {
        messageId: "f-m2",
        senderId: "2002",
        senderNickname: "Bob",
        timestampMs: 1718000200000,
        replyToMessageId: "f-m1",
        text: "Tokio 的 work-stealing 调度器看这个嵌套记录",
        segments: [
          { type: "reply", messageId: "f-m1" },
          { type: "text", text: "Tokio 的 work-stealing 调度器看这个嵌套记录" },
          { type: "forward", id: "fwd-nested" }
        ]
      },
      {
        messageId: "f-m1",
        senderId: "2001",
        senderNickname: "Alice",
        timestampMs: 1718000100000,
        text: "异步运行时在多核下的队列窃取开销大吗？"
      },
      {
        messageId: "f-m3",
        senderId: "2003",
        senderNickname: "Carol",
        timestampMs: 1718000300000,
        text: "总结可以参考 https://example.com/tokio-scheduler"
      }
    ]);

    channel.setForwardMessages("fwd-nested", [
      {
        messageId: "f-n1",
        senderId: "3001",
        senderNickname: "Dave",
        timestampMs: 1718000050000,
        text: "跨线程任务迁移要警惕缓存行伪共享"
      }
    ]);

    modelGateway.onDigestCapture = async (input) => ({
      title: "群聊精华：Tokio 调度器与缓存局部性",
      summary: `对话摘要：${input.extractedContent?.includes("work-stealing") ? "讨论了 work-stealing 与缓存行伪共享" : "未提取对话"}`,
      keyPoints: ["Bob 分享 work-stealing 调度细节", "Dave 提醒警惕缓存行伪共享"],
      tags: ["rust", "tokio"]
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "in-fwd-1",
      text: "",
      segments: [{ type: "forward", id: "fwd-top" }],
      attachments: [{ kind: "forward", metadata: { forwardId: "fwd-top" } }]
    });
    await channel.emitInbound({
      messageId: "in-fwd-note",
      text: "群友讨论的 Tokio 调度器细节不错"
    });

    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Completely silent on Channel during capture
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // Check extracted transcript forwarded to digestCapture
    expect(modelGateway.digestCalls).toHaveLength(1);
    const transcript = modelGateway.digestCalls[0].extractedContent ?? "";
    expect(modelGateway.digestCalls[0].extractionMethod).toBe("qq_forward");
    expect(transcript).toContain("Alice (2001)");
    expect(transcript).toContain("Bob (2002)");
    expect(transcript).toContain("Carol (2003)");
    expect(transcript).toContain("  ["); // indented nested child
    expect(transcript).toContain("Dave (3001)");
    expect(transcript).toContain("https://example.com/tokio-scheduler");
    // Chronological order: Alice (f-m1) appears before Bob (f-m2), nested Dave after Bob, Carol after Dave
    expect(transcript.indexOf("Alice (2001)")).toBeLessThan(transcript.indexOf("Bob (2002)"));
    expect(transcript.indexOf("Bob (2002)")).toBeLessThan(transcript.indexOf("Dave (3001)"));
    expect(transcript.indexOf("Dave (3001)")).toBeLessThan(transcript.indexOf("Carol (2003)"));
    expect(transcript).toContain("回复");

    // Inner dialogue detail ("伪共享") is searchable via Directive
    await channel.emitInbound({
      messageId: "ask-fwd",
      text: "? 群聊里谁提到了 伪共享"
    });
    await runtime.whenIdle();
    expect(modelGateway.replyCalls).toHaveLength(1);
    expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
      "Tokio 调度器"
    );

    // Pull Digest
    await channel.emitInbound({
      messageId: "pull-fwd",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentForwardDigests[0].payload.entries[0]).toMatchObject({
      summary: "对话摘要：讨论了 work-stealing 与缓存行伪共享",
      rawAnnotations: ["群友讨论的 Tokio 调度器细节不错"],
      extractionQuality: "full"
    });

    await runtime.stop();
  });

  test("analyzes forwarded screenshots and images with same-batch Owner annotations via VLM, records TokenUsage, and makes visual details searchable", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onAnalyzeImage = async (input) => {
      expect(input.images).toHaveLength(1);
      expect(input.images?.[0]?.url).toBe("https://gchat.qpic.cn/gchatpic_new/error-trace.png");
      expect(input.annotations).toContain("排查下这个报错截图里的连接池问题");
      return {
        title: "数据库连接池 ECONNRESET 报错截图",
        description: "终端日志显示高并发下上游连接超时触发 ECONNRESET，当前配置 maxPoolSize=10。",
        extractedText: "Error: ECONNRESET at socketOnEnd | maxPoolSize=10",
        keyPoints: ["触发 ECONNRESET", "连接池 maxPoolSize=10 偏小"],
        tags: ["database", "debugging"]
      };
    };

    modelGateway.onDigestCapture = async (input) => ({
      title: "数据库连接池 ECONNRESET 报错截图",
      summary: `视觉排查结论：${input.extractedContent?.includes("ECONNRESET") ? "maxPoolSize=10 过小导致 ECONNRESET" : "未分析图片"}`,
      keyPoints: ["调大连接池并检查空闲超时"],
      tags: ["database", "debugging"]
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "img-1",
      text: "",
      segments: [
        {
          type: "image",
          url: "https://gchat.qpic.cn/gchatpic_new/error-trace.png",
          file: "error-trace.png"
        }
      ],
      attachments: [
        {
          kind: "image",
          url: "https://gchat.qpic.cn/gchatpic_new/error-trace.png",
          title: "error-trace.png"
        }
      ]
    });
    await channel.emitInbound({
      messageId: "img-note",
      text: "排查下这个报错截图里的连接池问题"
    });

    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);
    expect(externalTools.fetchedUrls).toHaveLength(0);
    expect(modelGateway.analyzeImageCalls).toHaveLength(1);
    expect(modelGateway.digestCalls).toHaveLength(1);
    expect(modelGateway.digestCalls[0].extractionMethod).toBe("vision_image");
    expect(modelGateway.digestCalls[0].extractedContent).toContain("ECONNRESET");
    expect(modelGateway.digestCalls[0].extractedContent).toContain("maxPoolSize=10");

    // Visual snippet from image OCR/description must be searchable via Directive
    await channel.emitInbound({
      messageId: "ask-img",
      text: "? 之前截图里的 ECONNRESET 报错怎么回事"
    });
    await runtime.whenIdle();
    expect(modelGateway.replyCalls).toHaveLength(1);
    expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
      "数据库连接池 ECONNRESET 报错截图"
    );

    // Pull Digest
    await channel.emitInbound({
      messageId: "pull-img",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentForwardDigests[0].payload.entries[0]).toMatchObject({
      title: "数据库连接池 ECONNRESET 报错截图",
      summary: "视觉排查结论：maxPoolSize=10 过小导致 ECONNRESET",
      rawAnnotations: ["排查下这个报错截图里的连接池问题"],
      extractionQuality: "full"
    });

    await runtime.stop();

    const db = new WorkspaceDatabase(sqlitePath);
    const usageOps = db.listUsageRecords().map((r) => r.operation);
    expect(usageOps).toContain("analyzeImage");
    db.close();
  });

  test("extracts generic web articles via WebPageExtractor + HttpWebFetcher and yields cleanly to higher-priority video extractors", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/sqlite-guide") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<html>
          <head>
            <title>单机 SQLite WAL 与索引调优</title>
            <meta name="description" content="适合低配 VPS 的嵌入式持久化最佳实践。" />
            <meta property="og:image" content="https://cdn.example.com/sqlite-wal.png" />
          </head>
          <body>
            <article>
              <p>开启 WAL 模式并设置 busy_timeout=5000 可以避免写入锁冲突。</p>
              <p>正文关键词：嵌入式零运维架构。</p>
            </article>
          </body>
        </html>`);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected server address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const httpTools = createDefaultExternalTools({ timeoutMs: 2000 });
      const fetchedUrls: string[] = [];
      const trackedExternalTools = {
        fetchWebPage: async (url: string) => {
          fetchedUrls.push(url);
          return httpTools.fetchWebPage!(url);
        }
      };

      const bilibiliStubExtractor: ContentExtractor = {
        id: "bilibili-video-stub",
        kind: "builtin",
        priority: 100,
        canExtract: (ctx) =>
          ctx.links.some((l) => /bilibili\.com\/video\//i.test(l.url)),
        extract: async (ctx) => {
          const bvLink = ctx.links.find((l) => /bilibili\.com\/video\//i.test(l.url))!;
          return {
            method: "bilibili_video",
            extractedText: "B站视频字幕：讲解异步状态机与背压设计。",
            handledUrls: [bvLink.url],
            quality: "full"
          };
        }
      };

      modelGateway.onDigestCapture = async (input) => ({
        title: input.extractedPages?.[0]?.title ?? "网页/混合内容摘要",
        summary: `已消化(${input.extractionMethod})：${input.extractedContent?.slice(0, 60) ?? ""}`,
        keyPoints: ["要点提取成功"],
        tags: ["web"]
      });

      const runtime = registerRuntime(
        createKokoroRuntime(
          { channel, modelGateway, externalTools: trackedExternalTools, clock },
          {
            ownerIds: ["owner-1"],
            dataDir,
            debounceMs: 30_000,
            customExtractors: [bilibiliStubExtractor]
          }
        )
      );

      await runtime.start();

      // 1. Generic web article capture
      await channel.emitInbound({
        messageId: "web-only-1",
        text: `${baseUrl}/sqlite-guide 参考这个本地持久化调优`
      });
      await clock.advanceByAsync(30_000);
      await runtime.whenIdle();

      expect(modelGateway.digestCalls).toHaveLength(1);
      expect(modelGateway.digestCalls[0].extractionMethod).toBe("web_page");
      expect(modelGateway.digestCalls[0].extractedPages?.[0]).toMatchObject({
        url: `${baseUrl}/sqlite-guide`,
        title: "单机 SQLite WAL 与索引调优",
        summary: "适合低配 VPS 的嵌入式持久化最佳实践。",
        coverImageUrl: "https://cdn.example.com/sqlite-wal.png",
        extractionStatus: "full"
      });
      expect(modelGateway.digestCalls[0].extractedContent).toContain("嵌入式零运维架构");

      // Searchable by term only in fetched HTML body
      await channel.emitInbound({
        messageId: "ask-web",
        text: "? 之前那篇 嵌入式零运维架构 的文章"
      });
      await runtime.whenIdle();
      expect(modelGateway.replyCalls).toHaveLength(1);
      expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
        "单机 SQLite WAL 与索引调优"
      );

      // 2. Mixed capture with Bilibili URL + normal article URL -> WebPageExtractor yields Bilibili URL!
      fetchedUrls.length = 0;
      await clock.advanceByAsync(60_000);
      await channel.emitInbound({
        messageId: "mixed-1",
        text: `https://www.bilibili.com/video/BV1xx411c7mD 和 ${baseUrl}/sqlite-guide 放一起看`
      });
      await clock.advanceByAsync(30_000);
      await runtime.whenIdle();

      expect(fetchedUrls).toEqual([`${baseUrl}/sqlite-guide`]);
      expect(modelGateway.digestCalls).toHaveLength(2);
      expect(modelGateway.digestCalls[1].extractionMethod).toBe("bilibili_video + web_page");
      expect(modelGateway.digestCalls[1].extractedContent).toContain("B站视频字幕");
      expect(modelGateway.digestCalls[1].extractedContent).toContain("嵌入式零运维架构");

      await runtime.stop();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("degrades gracefully with zero loss across web 403/timeout share cards, partial/broken forwards, VLM errors, and failing custom extractors", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onFetchWebPage = async (url) => {
      if (url.includes("anti-crawl")) {
        return {
          url,
          extractionStatus: "limited",
          errorReason: "HTTP 403 Forbidden"
        };
      }
      if (url.includes("timeout-site")) {
        throw new Error("Request timed out after 10000ms");
      }
      return undefined;
    };

    channel.setForwardMessages("fwd-partial", [
      {
        messageId: "pm1",
        senderId: "1001",
        senderNickname: "Alice",
        timestampMs: 1718000100000,
        text: "外层完整消息：保留微内核边界",
        segments: [
          { type: "text", text: "外层完整消息：保留微内核边界" },
          { type: "forward", id: "fwd-broken-child" }
        ]
      }
    ]);
    channel.setForwardError("fwd-broken-child", new Error("nested node expired"));
    channel.setForwardError("fwd-total-fail", new Error("top-level forward expired"));

    modelGateway.onAnalyzeImage = async () => {
      throw new Error("VLM rate limit 429");
    };

    const throwingCustomExtractor: ContentExtractor = {
      id: "broken-custom-cli",
      kind: "cli",
      canExtract: (ctx) => ctx.links.some((l) => l.url.includes("broken-cli.local")),
      extract: async () => {
        throw new Error("external CLI crashed");
      }
    };

    // Simulate digestCapture failing ONLY for the anti-crawl share card to verify double-failure share card preservation
    const originalDigest = modelGateway.digestCapture.bind(modelGateway);
    modelGateway.digestCapture = async (input) => {
      if (input.links.some((l) => l.url.includes("anti-crawl"))) {
        modelGateway.digestCalls.push(input);
        throw new Error("digest timeout");
      }
      return originalDigest(input);
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          customExtractors: [throwingCustomExtractor]
        }
      )
    );

    await runtime.start();

    // 1. QQ share card hitting 403 anti-crawl + model failure -> must preserve link, share card title/cover/summary, and Owner annotation
    await channel.emitInbound({
      messageId: "deg-share-1",
      text: "",
      segments: [
        {
          type: "share",
          url: "https://anti-crawl.example.com/article",
          title: "反爬专栏：单机架构演进",
          summary: "卡片摘要：先单机 SQLite 后拆服务",
          imageUrl: "https://cdn.example.com/share-cover.png"
        }
      ],
      attachments: [
        {
          kind: "share",
          url: "https://anti-crawl.example.com/article",
          title: "反爬专栏：单机架构演进",
          metadata: {
            summary: "卡片摘要：先单机 SQLite 后拆服务",
            imageUrl: "https://cdn.example.com/share-cover.png",
            app: "com.tencent.structmsg"
          }
        }
      ]
    });
    await channel.emitInbound({
      messageId: "deg-share-note",
      text: "先存着，周末找原文看"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 2. Partial nested forward failure (parent node intact, child node failed)
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "deg-fwd-partial",
      text: "部分节点失效的群聊记录",
      segments: [
        { type: "text", text: "部分节点失效的群聊记录" },
        { type: "forward", id: "fwd-partial" }
      ],
      attachments: [{ kind: "forward", metadata: { forwardId: "fwd-partial" } }]
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 3. Total forward failure
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "deg-fwd-total",
      text: "整条合并转发失效也要留档",
      segments: [
        { type: "text", text: "整条合并转发失效也要留档" },
        { type: "forward", id: "fwd-total-fail" }
      ],
      attachments: [{ kind: "forward", metadata: { forwardId: "fwd-total-fail" } }]
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 4. VLM failure on screenshot
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "deg-img-fail",
      text: "这张图是压测数据截图",
      segments: [
        { type: "text", text: "这张图是压测数据截图" },
        { type: "image", url: "https://gchat.qpic.cn/gchatpic_new/bench.png" }
      ],
      attachments: [
        {
          kind: "image",
          url: "https://gchat.qpic.cn/gchatpic_new/bench.png",
          title: "bench.png"
        }
      ]
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 5. Throwing custom extractor + web timeout
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "deg-cli-fail",
      text: "https://broken-cli.local/doc 自定义提取器异常降级验证"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Zero Channel noise before pulling Digest
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // Searchable via KnowledgeIndex even when degraded!
    await channel.emitInbound({
      messageId: "deg-ask",
      text: "? 之前那个 先单机 SQLite 后拆服务 的卡片"
    });
    await runtime.whenIdle();
    expect(modelGateway.replyCalls).toHaveLength(1);
    expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
      "反爬专栏：单机架构演进"
    );

    // Pull Digest -> all 5 degraded captures appear with limited status, preserved links & annotations
    await channel.emitInbound({
      messageId: "deg-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries).toHaveLength(5);

    expect(digest.entries[0]).toMatchObject({
      title: "反爬专栏：单机架构演进",
      originalLinks: ["https://anti-crawl.example.com/article"],
      rawAnnotations: ["先存着，周末找原文看"],
      extractionQuality: "limited"
    });
    expect(digest.entries[0].summary).toContain("卡片摘要：先单机 SQLite 后拆服务");
    expect(digest.entries[0].summary).toContain("先存着，周末找原文看");
    expect(digest.entries[0].extractionError).toContain("403");

    expect(digest.entries[1]).toMatchObject({
      rawAnnotations: ["部分节点失效的群聊记录"],
      extractionQuality: "limited"
    });
    expect(digest.entries[1].extractionError).toContain("nested node expired");

    expect(digest.entries[2]).toMatchObject({
      rawAnnotations: ["整条合并转发失效也要留档"],
      extractionQuality: "limited"
    });
    expect(digest.entries[2].extractionError).toContain("top-level forward expired");

    expect(digest.entries[3]).toMatchObject({
      rawAnnotations: ["这张图是压测数据截图"],
      extractionQuality: "limited"
    });
    expect(digest.entries[3].extractionError).toContain("VLM rate limit 429");

    expect(digest.entries[4]).toMatchObject({
      originalLinks: ["https://broken-cli.local/doc"],
      rawAnnotations: ["https://broken-cli.local/doc 自定义提取器异常降级验证"],
      extractionQuality: "limited"
    });
    expect(digest.entries[4].extractionError).toContain("external CLI crashed");

    expect(digest.renderedText).toContain("提取受限");
    expect(digest.renderedText).toContain("https://anti-crawl.example.com/article");

    // Verify Markdown Archive preserved cover image, card summary, and extraction error
    const mdContents = listCaptureMarkdownFiles(dataDir).map((f) =>
      readFileSync(f, "utf8")
    );
    expect(
      mdContents.some(
        (md) =>
          md.includes("https://cdn.example.com/share-cover.png") &&
          md.includes("卡片摘要：先单机 SQLite 后拆服务") &&
          md.includes("extraction_error:") &&
          md.includes("先存着，周末找原文看")
      )
    ).toBe(true);
    expect(
      mdContents.some(
        (md) =>
          md.includes("https://gchat.qpic.cn/gchatpic_new/bench.png") &&
          md.includes("VLM rate limit 429")
      )
    ).toBe(true);

    await runtime.stop();
  });
});

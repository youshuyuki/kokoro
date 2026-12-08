import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import {
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  VirtualClock
} from "../helpers/fakes.js";

describe("Kokoro Directive Q&A and #N follow-up behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-dir-test-"));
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

  test("resolves #N follow-up Directives against persisted Digest snapshot across restarts and empty-notice pulls with full details", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel1 = new FakeChannelPort(clock);
    const modelGateway1 = new FakeModelGateway();
    const externalTools1 = new FakeExternalToolsPort();

    externalTools1.onFetchWebPage = async (url) => {
      if (url.includes("sqlite-wal")) {
        return {
          url,
          title: "SQLite WAL 深入指南",
          textContent: "全文细节：WAL 模式通过将修改写入独立日志文件避免读写互相阻塞，checkpoint 负责定期回写主库。",
          extractionStatus: "full"
        };
      }
      return undefined;
    };

    modelGateway1.onDigestCapture = async (input) => {
      if (input.rawText.includes("sqlite-wal")) {
        return {
          title: "SQLite WAL 深入指南",
          summary: "WAL 模式实现读写并发不阻塞。",
          keyPoints: ["写前日志追加写入", "读者与写者互不阻塞", "checkpoint 合并回主文件"],
          tags: ["sqlite", "wal"]
        };
      }
      return {
        title: "OneBot 11 断线补拉策略",
        summary: "重连后调用 get_friend_msg_history 并按 message_id 去重。",
        keyPoints: ["私有消息白名单", "message_id 幂等去重"],
        tags: ["onebot", "kokoro"]
      };
    };

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        {
          channel: channel1,
          modelGateway: modelGateway1,
          externalTools: externalTools1,
          clock
        },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime1.start();

    // Capture #1
    await channel1.emitInbound({
      messageId: "cap-1",
      text: "https://example.com/onebot-reconnect 重点看断线补拉和去重边界"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    // Capture #2
    await clock.advanceByAsync(60_000);
    await channel1.emitInbound({
      messageId: "cap-2",
      text: "https://example.com/sqlite-wal 这篇把 checkpoint 讲得很透彻，Kokoro 持久化可参考"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    // Pull Digest -> creates #1 and #2 snapshot
    await channel1.emitInbound({
      messageId: "pull-1",
      text: "看看"
    });
    await runtime1.whenIdle();

    expect(channel1.sentForwardDigests).toHaveLength(1);
    expect(channel1.sentForwardDigests[0].payload.entries).toHaveLength(2);

    // Pull empty notice afterwards -> #1/#2 snapshot must still remain usable!
    await channel1.emitInbound({
      messageId: "pull-empty",
      text: "今天攒了啥"
    });
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(1);

    await runtime1.stop();

    // Restart runtime on same dataDir
    const channel2 = new FakeChannelPort(clock);
    const modelGateway2 = new FakeModelGateway();
    modelGateway2.onReplyDirective = async (input) => ({
      replyText: `展开说明(${input.recentDigestEntries?.length ?? 0}条上下文)：${input.text}`
    });

    const runtime2 = registerRuntime(
      createKokoroRuntime(
        {
          channel: channel2,
          modelGateway: modelGateway2,
          externalTools: new FakeExternalToolsPort(),
          clock
        },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime2.start();

    // Immediate #N follow-up without advancing debounce clock
    await channel2.emitInbound({
      messageId: "follow-2",
      text: "展开讲讲 #2"
    });
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(1);
    const reply = channel2.sentTexts[0].text;
    expect(reply).toContain("SQLite WAL 深入指南");
    expect(reply).toContain("https://example.com/sqlite-wal");
    expect(reply).toContain("checkpoint 讲得很透彻");
    expect(reply).toContain("写前日志追加写入");
    expect(reply).toContain("checkpoint 负责定期回写主库");

    // Verify replyDirective token usage was recorded in SQLite
    const sqlite = new DatabaseSync(path.join(dataDir, "kokoro.db"), { readOnly: true });
    const usageRows = sqlite
      .prepare("SELECT operation, total_tokens FROM usage_records WHERE operation = 'replyDirective'")
      .all() as Array<{ operation: string; total_tokens: number }>;
    sqlite.close();
    expect(usageRows.length).toBeGreaterThanOrEqual(1);
    expect(usageRows[0].total_tokens).toBeGreaterThan(0);

    // Also test "#1 详细说说" syntax
    await channel2.emitInbound({
      messageId: "follow-1",
      text: "#1 详细说说"
    });
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(2);
    expect(channel2.sentTexts[1].text).toContain("OneBot 11 断线补拉策略");
    expect(channel2.sentTexts[1].text).toContain("https://example.com/onebot-reconnect");
    expect(channel2.sentTexts[1].text).toContain("重点看断线补拉和去重边界");

    await runtime2.stop();
  });

  test("returns clear hints when no Digest snapshot exists yet or #N is out of range, and respects quiet override on #N text", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // 1. No Digest pulled yet
    await channel.emitInbound({
      messageId: "no-dig-1",
      text: "展开讲讲 #1"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("还没有");
    expect(channel.sentTexts[0].text).toContain("看看");
    expect(modelGateway.replyCalls).toHaveLength(0);

    // 2. Empty Digest pull still has no #N snapshot
    await channel.emitInbound({
      messageId: "empty-pull",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(2);

    await channel.emitInbound({
      messageId: "no-dig-2",
      text: "核实一下 #1"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(3);
    expect(channel.sentTexts[2].text).toContain("还没有");

    // 3. Quiet override prevents #N text from triggering immediate directive
    await channel.emitInbound({
      messageId: "quiet-hash",
      text: "先记着别回：展开讲讲 #2 这个表达方式"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(3);

    // 4. Add a second capture, pull Digest -> 2 items (#1, #2)
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "cap-two",
      text: "第二条笔记：本地 SQLite FTS5 查询"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "pull-real",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentForwardDigests[0].payload.entries).toHaveLength(2);

    // 5. Out-of-range #5 and #0
    await channel.emitInbound({
      messageId: "oor-5",
      text: "展开讲讲 #5"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(4);
    expect(channel.sentTexts[3].text).toContain("#5");
    expect(channel.sentTexts[3].text).toContain("#1–#2");

    await channel.emitInbound({
      messageId: "oor-0",
      text: "#0 详细说说"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(5);
    expect(channel.sentTexts[4].text).toContain("#0");
    expect(channel.sentTexts[4].text).toContain("#1–#2");
    expect(modelGateway.replyCalls).toHaveLength(0);

    await runtime.stop();
  });

  test("supports on-demand visual re-inspection directive (重新按画面看下 #1), updates SQLite and Markdown archive without re-queuing Digest, and degrades honestly on failure", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => {
      if (input.forceVisualInspection) {
        return {
          title: "Kokoro B站架构演示（画面复核版）",
          summary: `结合画面修正：视频第42秒白板代码展示采用 SQLite WAL + FTS5 trigram，而非最初语音误识别的内存数组。`,
          keyPoints: [
            "画面实锤：架构图明确使用 SQLite WAL 与 FTS5 trigram",
            "Attention Gate 与 DigestService 独立解耦"
          ],
          tags: ["bilibili", "sqlite", "architecture"]
        };
      }
      return {
        title: "Kokoro B站架构演示（初版语音摘要）",
        summary: "初版语音摘要认为作者可能使用纯内存队列存储。",
        keyPoints: ["口播提到轻量存储"],
        tags: ["bilibili", "architecture"]
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "bili-1",
      text: "https://www.bilibili.com/video/BV1xx411c7mD 总感觉他视频里贴的架构图写得更细，先收着"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "bili-pull",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentForwardDigests[0].payload.entries[0].summary).toContain("纯内存队列");

    // Case A: Visual extraction tool NOT attached yet -> must NOT fabricate visual facts!
    await channel.emitInbound({
      messageId: "vision-unavail",
      text: "重新按画面看下 #1"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toMatch(/未接入|不可用|无法/);
    expect(channel.sentTexts[0].text).not.toContain("SQLite WAL");
    expect(modelGateway.digestCalls).toHaveLength(1);

    // Case B: Tool attached, but throws error -> graceful error without fabrication
    externalTools.onExtractBilibiliKeyframes = async () => {
      throw new Error("yt-dlp keyframe timeout");
    };
    await channel.emitInbound({
      messageId: "vision-fail",
      text: "按画面重新核实 #1"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("yt-dlp keyframe timeout");
    expect(channel.sentTexts[1].text).not.toContain("SQLite WAL");
    expect(modelGateway.digestCalls).toHaveLength(1);

    // Case C: Tool & VLM succeed -> re-digests with forceVisualInspection: true, updates SQLite + Markdown, replies with refreshed conclusion
    externalTools.onExtractBilibiliKeyframes = async (url) => ({
      url,
      extractionStatus: "full",
      frames: [
        {
          timestampSeconds: 42,
          url: "https://cdn.example.com/frame-42.jpg"
        },
        {
          timestampSeconds: 95,
          url: "https://cdn.example.com/frame-95.jpg"
        }
      ]
    });
    modelGateway.onAnalyzeImage = async (input) => ({
      description:
        input.timestampSeconds === 42
          ? "画面展示 SQLite WAL + FTS5 trigram 存储层架构图"
          : "画面展示 Attention Gate 独立门控流程图",
      extractedText: input.timestampSeconds === 42 ? "SQLite WAL + FTS5" : "Attention Gate"
    });

    await channel.emitInbound({
      messageId: "vision-ok",
      text: "重新按画面看下 #1"
    });
    await runtime.whenIdle();

    expect(externalTools.extractedKeyframeRequests.length).toBeGreaterThanOrEqual(2);
    expect(modelGateway.analyzeImageCalls).toHaveLength(2);
    expect(modelGateway.digestCalls).toHaveLength(2);
    expect(modelGateway.digestCalls[1].forceVisualInspection).toBe(true);
    expect(modelGateway.digestCalls[1].visualFindings?.join("\n")).toContain("SQLite WAL");

    expect(channel.sentTexts).toHaveLength(3);
    expect(channel.sentTexts[2].text).toContain("结合画面修正");
    expect(channel.sentTexts[2].text).toContain("SQLite WAL + FTS5 trigram");

    // Verify Markdown archive updated with refreshed visual conclusion
    const capturesDir = path.join(dataDir, "captures");
    const mdFiles = readdirSync(capturesDir, { recursive: true })
      .map((f) => path.join(capturesDir, String(f)))
      .filter((f) => f.endsWith(".md"));
    expect(mdFiles).toHaveLength(1);
    const updatedMd = readFileSync(mdFiles[0], "utf8");
    expect(updatedMd).toContain("结合画面修正");
    expect(updatedMd).toContain("画面核实发现");
    expect(updatedMd).toContain("SQLite WAL + FTS5 trigram");

    // Verify pulling Digest again does NOT re-emit #1 as a new unread capture
    await channel.emitInbound({
      messageId: "bili-pull-after",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentTexts).toHaveLength(4);
    expect(channel.sentTexts[3].text).toContain("没有");

    await runtime.stop();
  });

  test("answers natural-language Knowledge Archive Q&A Directives with links and annotations, and replies honestly when no match exists", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => {
      if (input.rawText.includes("BV1rustAsync")) {
        return {
          title: "Rust Tokio 异步调度器源码拆解",
          summary: "深入分析 Tokio 多线程工作窃取队列与任务唤醒机制。",
          keyPoints: ["本地队列优先执行", "任务窃取平衡跨核负载"],
          tags: ["rust", "tokio", "async"]
        };
      }
      return {
        title: "Docker Compose 单目录平移 VPS 实战",
        summary: "将 SQLite 与 Markdown 数据目录整包迁移到低配 Linux VPS。",
        keyPoints: ["单卷挂载 data 目录", "零停机备份 WAL"],
        tags: ["docker", "vps"]
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // Capture 1: Bilibili video with annotation (notice text includes "视频")
    await channel.emitInbound({
      messageId: "qa-cap-1",
      text: "https://www.bilibili.com/video/BV1rustAsync 这个视频把 Tokio 工作窃取调度讲得很直观"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 2: Article about Docker Compose
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "qa-cap-2",
      text: "https://example.com/docker-compose-guide 收藏：搬家到 Linux VPS 直接复制 data 目录即可"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);

    // 1. Natural-language recall question without ? prefix
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "qa-ask-1",
      text: "我上周转的那个关于 Rust 异步调度的视频说了啥？"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(1);
    const reply1 = channel.sentTexts[0].text;
    expect(reply1).toContain("Rust Tokio 异步调度器源码拆解");
    expect(reply1).toContain("https://www.bilibili.com/video/BV1rustAsync");
    expect(reply1).toContain("这个视频把 Tokio 工作窃取调度讲得很直观");

    // Verify rich archiveHints passed to ModelGateway.replyDirective
    expect(modelGateway.replyCalls).toHaveLength(1);
    const hints1 = modelGateway.replyCalls[0].archiveHints?.join("\n") ?? "";
    expect(hints1).toContain("https://www.bilibili.com/video/BV1rustAsync");
    expect(hints1).toContain("本地队列优先执行");
    expect(hints1).toContain("这个视频把 Tokio 工作窃取调度讲得很直观");
    expect(hints1).toContain("2026-12-08");

    // 2. Natural-language recall question for second capture
    await channel.emitInbound({
      messageId: "qa-ask-2",
      text: "我之前收藏的关于 Docker Compose 迁移的资料讲了什么"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("Docker Compose 单目录平移 VPS 实战");
    expect(channel.sentTexts[1].text).toContain("https://example.com/docker-compose-guide");
    expect(channel.sentTexts[1].text).toContain("搬家到 Linux VPS 直接复制 data 目录即可");

    // 3. Query nonexistent topic -> must respond honestly with 未找到 and NOT pull unrelated "视频" capture!
    await channel.emitInbound({
      messageId: "qa-ask-miss",
      text: "我上周转的那个关于 量子计算冷启动 的视频说了啥？"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(3);
    const missReply = channel.sentTexts[2].text;
    expect(missReply).toMatch(/未找到|没有找到/);
    expect(missReply).not.toContain("Tokio");
    expect(missReply).not.toContain("Docker");

    // 4. Quiet override forces silent capture even on recall phrasing
    await channel.emitInbound({
      messageId: "qa-quiet",
      text: "先记着别回：我上周转的那个关于 Rust 的视频说了啥？"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(3);

    await runtime.stop();
  });

  test("delivers synchronous Directive replies during quiet hours with zero autonomous quota without consuming daily interrupt budget, and surfaces persisted transcript metadata", async () => {
    const dataDir = createTempDataDir();
    // Set clock to 02:30 local time (inside default 23:00-08:30 quiet hours)
    const clock = new VirtualClock(new Date(2026, 11, 8, 2, 30, 0).getTime());
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onExtractBilibiliKeyframes = async (url) => ({
      url,
      extractionStatus: "full",
      frames: [{ timestampSeconds: 15, url: "https://cdn.example.com/q-15.jpg" }]
    });
    modelGateway.onAnalyzeImage = async () => ({
      description: "画面展示免打扰门控流程图"
    });
    modelGateway.onDigestCapture = async (input) => {
      if (input.forceVisualInspection) {
        return {
          title: "Attention Gate 与同步问答隔离",
          summary: "画面核实确认：同步 Directive 绕过门控直接回复。",
          keyPoints: ["同步 Directive 不受免打扰与每日配额限制"],
          tags: ["attention-gate", "directive"]
        };
      }
      return {
        title: "Attention Gate 与同步问答隔离",
        summary: "同步问答直接返回 Channel。",
        keyPoints: ["同步 Directive 免配额"],
        tags: ["attention-gate", "directive"],
        extractMetadata: {
          sourceKind: "bilibili_video",
          transcript: "完整字幕原话：同步 Directive 是主人主动发起的即时对话，不能被静默吞没。",
          chapters: [
            { title: "门控边界设计", startTime: "00:15", summary: "区分主动推送与即时追问" }
          ]
        }
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // Exhaust / zero out daily autonomous interrupt budget via Profile directive during quiet hours
    await channel.emitInbound({
      messageId: "qh-budget-0",
      text: "把每日自主打扰上限改成 0 次/日"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("0 次/日");

    // Ingest video capture & pull Digest
    await channel.emitInbound({
      messageId: "qh-cap-1",
      text: "https://www.bilibili.com/video/BV1gateCheck 门控边界视频"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "qh-pull",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);

    // 1. #N follow-up during quiet hours with 0 autonomous budget -> succeeds & returns transcript/chapters
    await channel.emitInbound({
      messageId: "qh-expand",
      text: "展开讲讲 #1"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("同步 Directive 是主人主动发起的即时对话");
    expect(channel.sentTexts[1].text).toContain("门控边界设计");

    // 2. Visual re-inspection during quiet hours -> succeeds immediately
    await channel.emitInbound({
      messageId: "qh-vision",
      text: "重新按画面看下 #1"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(3);
    expect(channel.sentTexts[2].text).toContain("画面核实确认：同步 Directive 绕过门控直接回复");

    // 3. Freeform Knowledge Archive Q&A during quiet hours -> succeeds immediately
    await channel.emitInbound({
      messageId: "qh-qa",
      text: "我之前收藏的关于 Attention Gate 的视频说了啥？"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(4);
    expect(channel.sentTexts[3].text).toContain("https://www.bilibili.com/video/BV1gateCheck");

    // Verify PROFILE.md dailyInterruptBudget remains untouched at 0
    const profileContent = readFileSync(path.join(dataDir, "PROFILE.md"), "utf8");
    expect(profileContent).toContain("- 0 次/日");

    await runtime.stop();
  });

  test("assigns continuous #N indices to deferred background Task items in Digest, includes them in forward messages, and supports #N follow-up & research across restarts", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const modelGateway1 = new FakeModelGateway();
    const externalTools1 = new FakeExternalToolsPort();

    externalTools1.onWebSearch = async (query) => [
      {
        title: "SQLite WAL Docs",
        url: "https://sqlite.org/wal.html",
        snippet: `Search hit for ${query}`
      }
    ];
    externalTools1.onFetchWebPage = async (url) => ({
      url,
      title: "SQLite WAL Docs",
      textContent: "WAL allows concurrent readers with one writer and requires local POSIX/Windows locks.",
      extractionStatus: "full"
    });

    modelGateway1.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            { id: "tc-1", toolName: "web_search", args: { query: input.query } }
          ]
        };
      }
      if (input.stepIndex === 1) {
        return {
          action: "tool_calls",
          toolCalls: [
            { id: "tc-2", toolName: "fetch_web_page", args: { url: "https://sqlite.org/wal.html" } }
          ]
        };
      }
      return {
        action: "finish",
        summary: "SQLite WAL 支持多读者单写者并发。",
        keyFindings: ["单机本地磁盘安全", "禁止跨无锁 NFS 共享"],
        sources: [{ title: "SQLite WAL Docs", url: "https://sqlite.org/wal.html" }],
        highSignal: false
      };
    };

    modelGateway1.onSynthesizeResearch = async (input) => ({
      title: input.query.includes("补充核实") ? "WAL 锁限制深度补充" : "SQLite WAL 多进程锁表现调研",
      summary: input.query.includes("补充核实")
        ? "补充核实确认：WAL 需要 shm 共享内存索引，不可放在网络文件系统。"
        : "SQLite WAL 在单机本地盘下表现稳健，多读者不会阻塞单写者。",
      keyFindings: ["本地盘支持多读单写", "需设置 busy_timeout 防止瞬时锁冲突"],
      gaps: [],
      sources: [{ title: "SQLite WAL Docs", url: "https://sqlite.org/wal.html" }],
      highSignal: false,
      requiresOwnerDecision: false
    });

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway: modelGateway1, externalTools: externalTools1, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000, timezoneOffsetMinutes: 480 }
      )
    );

    await runtime1.start();

    // 1. Create Capture #1
    await channel1.emitInbound({
      messageId: "cap-mix-1",
      text: "https://example.com/kokoro-arch Kokoro 静默消化笔记"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    // 2. Run a low-signal background research task -> deferred silently to Digest
    await channel1.emitInbound({
      messageId: "res-mix-1",
      text: "调研下 SQLite WAL 多进程锁表现"
    });
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(1); // immediate start ack only

    // 3. Pull Digest -> #1 Capture + #2 Deferred Research Task
    await channel1.emitInbound({
      messageId: "pull-mix-1",
      text: "看看"
    });
    await runtime1.whenIdle();

    expect(channel1.sentForwardDigests).toHaveLength(1);
    const digestPayload = channel1.sentForwardDigests[0].payload;
    expect(digestPayload.entries).toHaveLength(1);
    expect(digestPayload.entries[0].index).toBe(1);
    expect(digestPayload.deferredNotifications).toHaveLength(1);
    expect(digestPayload.deferredNotifications?.[0]).toMatchObject({
      index: 2,
      sourceType: "research_result",
      title: "SQLite WAL 多进程锁表现调研"
    });
    expect(digestPayload.renderedText).toContain("#1");
    expect(digestPayload.renderedText).toContain("#2");
    expect(digestPayload.renderedText).toContain("SQLite WAL 多进程锁表现调研");

    await runtime1.stop();

    // 4. Restart runtime and follow up on #2 (deferred Task!)
    const channel2 = new FakeChannelPort(clock);
    const modelGateway2 = new FakeModelGateway();
    modelGateway2.onReplyDirective = async (input) => ({
      replyText: `后台任务展开：${input.text}`
    });
    modelGateway2.onPlanResearchStep = modelGateway1.onPlanResearchStep;
    modelGateway2.onSynthesizeResearch = modelGateway1.onSynthesizeResearch;

    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway: modelGateway2, externalTools: externalTools1, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000, timezoneOffsetMinutes: 480 }
      )
    );
    await runtime2.start();

    await channel2.emitInbound({
      messageId: "follow-deferred-2",
      text: "展开讲讲 #2"
    });
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(1);
    const followupReply = channel2.sentTexts[0].text;
    expect(followupReply).toContain("#2");
    expect(followupReply).toContain("SQLite WAL 多进程锁表现调研");
    expect(followupReply).toContain("busy_timeout");
    expect(followupReply).toContain("https://sqlite.org/wal.html");

    // 5. Follow up on #2 with "核实下 #2" -> spawns seeded deep research task
    await channel2.emitInbound({
      messageId: "research-deferred-2",
      text: "核实下 #2 补充核实 NFS 限制"
    });
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(2);
    expect(channel2.sentTexts[1].text).toContain("已启动后台深度调研");
    const tasks = runtime2.listTasks({ kind: "deep_research", status: "completed" });
    expect(tasks.length).toBeGreaterThanOrEqual(2);

    await runtime2.stop();
  });
});

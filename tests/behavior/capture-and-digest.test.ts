import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import {
  createDeferred,
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  VirtualClock
} from "../helpers/fakes.js";

function listMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listMarkdownFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".md") &&
      entry.name !== "PROFILE.md"
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("Kokoro Capture and Digest behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-test-"));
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

  test("ignores non-Owner private messages and non-private messages with zero Channel replies and zero Workspace writes", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 45_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      senderId: "stranger-999",
      conversationType: "private",
      text: "? 你好，帮我查点东西",
      rawMetadata: { sourceApp: "qq", nickname: "陌生人" }
    });

    await channel.emitInbound({
      senderId: "owner-1",
      conversationType: "group",
      conversationId: "group:888",
      text: "看看"
    });

    await clock.advanceByAsync(60_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);
    expect(modelGateway.classifyCalls).toHaveLength(0);
    expect(modelGateway.digestCalls).toHaveLength(0);
    expect(modelGateway.replyCalls).toHaveLength(0);
    expect(listMarkdownFiles(dataDir)).toHaveLength(0);

    await runtime.stop();
  });

  test("silently accepts allowlisted Owner private capture into Workspace after debounce with zero Channel replies", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 45_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      senderId: "owner-1",
      conversationType: "private",
      text: "随手记一个核心架构灵感：注意门控和执行解耦",
      rawMetadata: { platform: "qq-onebot11" }
    });

    // Not flushed yet before 45s window expires
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();
    expect(listMarkdownFiles(dataDir)).toHaveLength(0);

    // Flushes at 45s quietly
    await clock.advanceByAsync(15_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);
    const mdFiles = listMarkdownFiles(dataDir);
    expect(mdFiles).toHaveLength(1);
    const content = readFileSync(mdFiles[0], "utf8");
    expect(content).toContain("随手记一个核心架构灵感：注意门控和执行解耦");

    await runtime.stop();
  });

  test("groups burst messages within configurable 30-90s debounce window into one Capture and splits outside window", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 60_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "m1",
      text: "https://example.com/ts-core"
    });
    await clock.advanceByAsync(25_000);

    await channel.emitInbound({
      messageId: "m2",
      text: "这个架构拆分讲得很透彻，周末复现一下"
    });
    await clock.advanceByAsync(25_000);

    await channel.emitInbound({
      messageId: "m3",
      text: "重点看端口解耦部分"
    });

    // Debounce timer reset at t=50s; at t=109s (59s after m3) it must still wait
    await clock.advanceByAsync(59_000);
    await runtime.whenIdle();
    expect(listMarkdownFiles(dataDir)).toHaveLength(0);

    // At t=110s (60s after m3) all three merge into one Capture
    await clock.advanceByAsync(1_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);
    const filesAfterFirst = listMarkdownFiles(dataDir);
    expect(filesAfterFirst).toHaveLength(1);
    const firstMd = readFileSync(filesAfterFirst[0], "utf8");
    expect(firstMd).toContain("https://example.com/ts-core");
    expect(firstMd).toContain("这个架构拆分讲得很透彻，周末复现一下");
    expect(firstMd).toContain("重点看端口解耦部分");

    // Message sent well after window becomes a separate Capture
    await clock.advanceByAsync(90_000);
    await channel.emitInbound({
      messageId: "m4",
      text: "另一个独立想法：本地检索用 FTS5 就够轻"
    });
    await clock.advanceByAsync(60_000);
    await runtime.whenIdle();

    expect(listMarkdownFiles(dataDir)).toHaveLength(2);
    expect(channel.sentTexts).toHaveLength(0);

    await runtime.stop();
  });

  test("merges quote-reply follow-up into the referenced Capture even after debounce window flushed", async () => {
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

    await channel.emitInbound({
      messageId: "orig-1",
      text: "https://example.com/attention-gate"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(listMarkdownFiles(dataDir)).toHaveLength(1);

    // 2 minutes later, Owner quote-replies to orig-1 with a personal thought
    await clock.advanceByAsync(120_000);
    await channel.emitInbound({
      messageId: "reply-1",
      replyToMessageId: "orig-1",
      text: "补一个批注：第 12 分钟的防打扰配额设计很实用"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Must remain ONE Capture in Workspace, quietly updated with the new annotation
    const mdFiles = listMarkdownFiles(dataDir);
    expect(mdFiles).toHaveLength(1);
    const content = readFileSync(mdFiles[0], "utf8");
    expect(content).toContain("https://example.com/attention-gate");
    expect(content).toContain("补一个批注：第 12 分钟的防打扰配额设计很实用");
    expect(channel.sentTexts).toHaveLength(0);

    await runtime.stop();
  });

  test("biases intent routing toward quiet Capture while honoring ? / immediate Directive and explicit quiet overrides", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onClassifyIntent = async (input) => {
      if (input.text.includes("高置信指令")) {
        return { intent: "directive", confidence: 0.95, reason: "explicit request" };
      }
      if (input.text.includes("模糊猜测")) {
        return { intent: "directive", confidence: 0.62, reason: "ambiguous question" };
      }
      if (input.text.includes("先记着别回")) {
        return { intent: "directive", confidence: 0.99, reason: "should be overridden" };
      }
      return { intent: "capture", confidence: 0.9, reason: "note" };
    };

    modelGateway.onReplyDirective = async (input) => ({
      replyText: `答复:${input.text}`
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 45_000 }
      )
    );

    await runtime.start();

    // 1. Leading ? triggers immediate Directive reply without waiting 45s
    await channel.emitInbound({
      messageId: "dir-q",
      text: "? 这篇文章的核心观点是什么"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("答复:");

    // 2. Leading / triggers immediate Directive reply without waiting 45s
    await channel.emitInbound({
      messageId: "dir-slash",
      text: "/summarize 上周提到的想法"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(2);

    // 3. Duplicate messageId is ignored idempotently
    await channel.emitInbound({
      messageId: "dir-q",
      text: "? 这篇文章的核心观点是什么"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(2);

    // 4. Explicit quiet override forces silent Capture despite ? and model returning directive
    await channel.emitInbound({
      messageId: "cap-override",
      text: "先记着别回：这个细节值得研究吗？"
    });
    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(2);
    expect(listMarkdownFiles(dataDir)).toHaveLength(1);

    // 5. Low-confidence directive from model falls back to quiet Capture (quiet bias)
    await channel.emitInbound({
      messageId: "cap-ambiguous",
      text: "模糊猜测 这算不算好主意呢"
    });
    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(2);
    expect(listMarkdownFiles(dataDir)).toHaveLength(2);

    // 6. High-confidence directive without prefix replies after debounce
    await channel.emitInbound({
      messageId: "dir-high",
      text: "高置信指令 帮我梳理一下当前思路"
    });
    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(3);
    expect(channel.sentTexts[2].text).toContain("高置信指令");
    expect(listMarkdownFiles(dataDir)).toHaveLength(2);

    await runtime.stop();
  });

  test("delivers on-demand Digest via forward message with #1/#2 indices, falls back to text on forward failure, and advances bookmark", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => ({
      title: input.links.length > 0 ? "透明 Profile 与检索对比" : "FTS5 与 Markdown 同步",
      summary: `总结(${input.annotations[0] ?? input.rawText})`,
      keyPoints: ["要点A"],
      tags: ["kokoro"]
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // Capture 1
    await channel.emitInbound({
      messageId: "c1-a",
      text: "https://example.com/rag-notes"
    });
    await channel.emitInbound({
      messageId: "c1-b",
      text: "很有启发，注意与 Kokoro 的透明 Profile 对比"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 2 (separate window)
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "c2-a",
      text: "下午想到把 FTS5 索引和 Markdown 同步维护"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Totally silent until pulled
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // Pull Digest with "看看"
    await channel.emitInbound({
      messageId: "pull-1",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest1 = channel.sentForwardDigests[0].payload;
    expect(digest1.entries).toHaveLength(2);
    expect(digest1.entries[0]).toMatchObject({
      index: 1,
      originalLinks: ["https://example.com/rag-notes"],
      summary: "总结(很有启发，注意与 Kokoro 的透明 Profile 对比)",
      rawAnnotations: ["很有启发，注意与 Kokoro 的透明 Profile 对比"]
    });
    expect(digest1.entries[1]).toMatchObject({
      index: 2,
      originalLinks: [],
      summary: "总结(下午想到把 FTS5 索引和 Markdown 同步维护)",
      rawAnnotations: ["下午想到把 FTS5 索引和 Markdown 同步维护"]
    });
    expect(digest1.renderedText).toContain("#1");
    expect(digest1.renderedText).toContain("#2");
    expect(digest1.renderedText).toContain("https://example.com/rag-notes");

    // Immediate second pull with no new items gives friendly empty notice
    await channel.emitInbound({
      messageId: "pull-empty",
      text: "今天攒了啥"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("没有");

    // Capture 3 with forward failure -> graceful text fallback + bookmark still advances
    await channel.emitInbound({
      messageId: "c3-a",
      text: "https://example.com/fallback-check 第三条收藏笔记"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    channel.forwardDigestError = new Error("forward msg rate limited");
    await channel.emitInbound({
      messageId: "pull-2",
      text: "今天攒了啥"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("#1");
    expect(channel.sentTexts[1].text).toContain("https://example.com/fallback-check");
    expect(channel.sentTexts[1].text).toContain("第三条收藏笔记");

    // Next pull after fallback still reflects advanced bookmark
    channel.forwardDigestError = undefined;
    await channel.emitInbound({
      messageId: "pull-3",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentTexts).toHaveLength(3);
    expect(channel.sentTexts[2].text).toContain("没有");

    await runtime.stop();
  });

  test("lists in-progress captures in Digest footer, avoids advancing bookmark past incomplete captures, and degrades gracefully on extraction failure", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const slowCaptureDeferred = createDeferred<{
      title: string;
      summary: string;
      keyPoints: string[];
      tags: string[];
    }>();

    modelGateway.onDigestCapture = async (input) => {
      if (input.rawText.includes("long-podcast")) {
        return slowCaptureDeferred.promise;
      }
      return {
        title: "快速笔记与降级验证",
        summary: `已消化:${input.annotations[0] ?? input.rawText}`,
        keyPoints: ["要点1"],
        tags: ["test"]
      };
    };

    externalTools.onFetchWebPage = async (url) => {
      if (url.includes("blocked-site")) {
        throw new Error("403 Forbidden");
      }
      return undefined;
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // Capture A (created FIRST, stays in-progress via deferred promise)
    await channel.emitInbound({
      messageId: "slow-1",
      text: "https://example.com/long-podcast 长播客慢慢消化"
    });
    await clock.advanceByAsync(30_000);
    // Let Capture A start digestCapture without calling whenIdle()
    expect(modelGateway.digestCalls).toHaveLength(1);

    // Capture B (created SECOND, extraction throws on fetchWebPage, completes quickly!)
    await clock.advanceByAsync(45_000);
    await channel.emitInbound({
      messageId: "fast-1",
      text: "https://blocked-site.example/post 反爬页面也要零丢失保留批注"
    });
    await clock.advanceByAsync(30_000);

    // Pull Digest while Capture A is still in-progress and Capture B is completed
    await channel.emitInbound({
      messageId: "pull-while-busy",
      text: "看看"
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const firstDigest = channel.sentForwardDigests[0].payload;
    expect(firstDigest.entries).toHaveLength(1);
    expect(firstDigest.entries[0]).toMatchObject({
      index: 1,
      originalLinks: ["https://blocked-site.example/post"],
      extractionQuality: "limited",
      rawAnnotations: ["https://blocked-site.example/post 反爬页面也要零丢失保留批注"]
    });
    expect(firstDigest.inProgressItems).toHaveLength(1);
    expect(firstDigest.inProgressItems[0].preview).toContain("长播客慢慢消化");
    expect(firstDigest.renderedText).toContain("仍在处理中");
    expect(firstDigest.renderedText).toContain("长播客慢慢消化");

    // Pulling again before Capture A finishes should show no new completed items, still noting in-progress
    await channel.emitInbound({
      messageId: "pull-still-busy",
      text: "看看"
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("仍在处理中");
    expect(channel.sentTexts[0].text).toContain("长播客慢慢消化");

    // Now Capture A completes!
    slowCaptureDeferred.resolve({
      title: "长播客完整章节",
      summary: "长播客核心结论",
      keyPoints: ["章节1", "章节2"],
      tags: ["podcast"]
    });
    await runtime.whenIdle();

    // Next Digest pull MUST roll Capture A in as #1 and NOT repeat Capture B
    await channel.emitInbound({
      messageId: "pull-after-finish",
      text: "今天攒了啥"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(2);
    const secondDigest = channel.sentForwardDigests[1].payload;
    expect(secondDigest.entries).toHaveLength(1);
    expect(secondDigest.entries[0]).toMatchObject({
      index: 1,
      originalLinks: ["https://example.com/long-podcast"],
      summary: "长播客核心结论"
    });
    expect(secondDigest.inProgressItems).toHaveLength(0);

    await runtime.stop();
  });

  test("persists internal reading bookmark cursor across runtime restarts on same Workspace", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const externalTools = new FakeExternalToolsPort();

    // First runtime session: ingest 2 captures and pull Digest
    const channel1 = new FakeChannelPort(clock);
    const modelGateway1 = new FakeModelGateway();
    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway: modelGateway1, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime1.start();
    await channel1.emitInbound({ messageId: "r1-m1", text: "第一条重启前收藏" });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    await clock.advanceByAsync(60_000);
    await channel1.emitInbound({ messageId: "r1-m2", text: "第二条重启前收藏" });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    await channel1.emitInbound({ messageId: "r1-pull", text: "看看" });
    await runtime1.whenIdle();
    expect(channel1.sentForwardDigests).toHaveLength(1);
    expect(channel1.sentForwardDigests[0].payload.entries).toHaveLength(2);

    await runtime1.stop();

    // Second runtime session against the exact same dataDir
    const channel2 = new FakeChannelPort(clock);
    const modelGateway2 = new FakeModelGateway();
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway: modelGateway2, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime2.start();

    // Immediately pulling after restart must NOT re-emit r1-m1 / r1-m2
    await channel2.emitInbound({ messageId: "r2-pull-empty", text: "看看" });
    await runtime2.whenIdle();
    expect(channel2.sentForwardDigests).toHaveLength(0);
    expect(channel2.sentTexts).toHaveLength(1);
    expect(channel2.sentTexts[0].text).toContain("没有");

    // New capture after restart appears as #1 on next pull
    await channel2.emitInbound({
      messageId: "r2-m3",
      text: "https://example.com/after-restart 重启后新收的笔记"
    });
    await clock.advanceByAsync(30_000);
    await runtime2.whenIdle();

    await channel2.emitInbound({ messageId: "r2-pull-new", text: "今天攒了啥" });
    await runtime2.whenIdle();
    expect(channel2.sentForwardDigests).toHaveLength(1);
    const restartedDigest = channel2.sentForwardDigests[0].payload;
    expect(restartedDigest.entries).toHaveLength(1);
    expect(restartedDigest.entries[0]).toMatchObject({
      index: 1,
      originalLinks: ["https://example.com/after-restart"],
      rawAnnotations: ["https://example.com/after-restart 重启后新收的笔记"]
    });

    await runtime2.stop();
  });

  test("splits semantically distinct burst messages within the debounce window via optional groupBurstMessages while keeping replyToMessageId chains attached and falling back gracefully on error", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    let shouldThrowGrouping = false;
    modelGateway.onGroupBurstMessages = async () => {
      if (shouldThrowGrouping) {
        throw new Error("router timeout");
      }
      return {
        groups: [
          { messageIds: ["b1", "b2"], reason: "SQLite WAL topic" },
          // Even if model misplaces b4 (which quotes b1), replyToMessageId keeps b4 attached to b1!
          { messageIds: ["b3", "b4"], reason: "Rust async topic" }
        ]
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 45_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "b1",
      text: "https://example.com/sqlite-wal"
    });
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "b2",
      text: "WAL 并发参数整理一下"
    });
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "b3",
      text: "https://example.com/rust-async-drop"
    });
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "b4",
      replyToMessageId: "b1",
      text: "再补充一个 checkpoint 笔记"
    });

    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();

    expect(modelGateway.groupBurstCalls).toHaveLength(1);
    expect(runtime.getDailyTokenSpend().byOperation.groupBurstMessages?.totalTokens).toBe(30);
    expect(runtime.getDailyTokenSpend().byTier.router?.totalTokens).toBeGreaterThanOrEqual(30);

    const filesAfterSplit = listMarkdownFiles(dataDir);
    expect(filesAfterSplit).toHaveLength(2);
    const mdContents = filesAfterSplit.map((f) => readFileSync(f, "utf8"));
    const sqliteMd = mdContents.find((c) => c.includes("https://example.com/sqlite-wal"));
    const rustMd = mdContents.find((c) => c.includes("https://example.com/rust-async-drop"));
    expect(sqliteMd).toBeDefined();
    expect(rustMd).toBeDefined();
    expect(sqliteMd).toContain("WAL 并发参数整理一下");
    expect(sqliteMd).toContain("再补充一个 checkpoint 笔记");
    expect(sqliteMd).not.toContain("https://example.com/rust-async-drop");
    expect(rustMd).not.toContain("再补充一个 checkpoint 笔记");

    // Fallback gracefully when groupBurstMessages throws -> merges burst window as 1 Capture
    shouldThrowGrouping = true;
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "fb-1",
      text: "https://example.com/fallback-link"
    });
    await clock.advanceByAsync(5_000);
    await channel.emitInbound({
      messageId: "fb-2",
      text: "降级合并后的批注"
    });
    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();

    const filesAfterFallback = listMarkdownFiles(dataDir);
    expect(filesAfterFallback).toHaveLength(3);
    const mergedMd = filesAfterFallback
      .map((f) => readFileSync(f, "utf8"))
      .find((c) => c.includes("https://example.com/fallback-link"));
    expect(mergedMd).toContain("降级合并后的批注");

    await runtime.stop();
  });
});

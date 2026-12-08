import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import {
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  VirtualClock
} from "../helpers/fakes.js";

describe("Kokoro startup and reconnect offline catch-up behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-catchup-"));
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

  test("catches up offline private history on startup in chronological order and deduplicates by channelId + messageId", async () => {
    const dataDir = createTempDataDir();
    const startupNowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const clock = new VirtualClock(startupNowMs);
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    // Queue out-of-order offline messages sent 2 hours earlier (plus duplicate id)
    channel.setPrivateHistory("owner-1", [
      {
        messageId: "off-2",
        timestampMs: startupNowMs - 2 * 60 * 60 * 1000 + 20_000,
        text: "第二条补充批注：架构很清晰"
      },
      {
        messageId: "off-1",
        timestampMs: startupNowMs - 2 * 60 * 60 * 1000,
        text: "https://example.com/offline-1"
      },
      {
        messageId: "off-1",
        timestampMs: startupNowMs - 2 * 60 * 60 * 1000,
        text: "https://example.com/offline-1"
      }
    ]);

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 45_000 }
      )
    );

    await runtime.start();
    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();

    expect(channel.fetchHistoryCalls).toHaveLength(1);
    // Quiet phase must emit zero replies
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // Same messageId arriving live later must be deduplicated
    await channel.emitInbound({
      messageId: "off-1",
      timestampMs: startupNowMs + 50_000,
      text: "https://example.com/offline-1"
    });
    await clock.advanceByAsync(45_000);
    await runtime.whenIdle();

    // Pull Digest and verify chronological ordering & single deduplicated Capture
    await channel.emitInbound({
      messageId: "pull-startup",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const entries = channel.sentForwardDigests[0].payload.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      index: 1,
      originalLinks: ["https://example.com/offline-1"],
      rawAnnotations: ["第二条补充批注：架构很清晰"]
    });
  });

  test("reconnect triggers offline catch-up, splits historical messages across timestampMs gaps into separate Captures, and keeps cross-gap quote-replies linked", async () => {
    const dataDir = createTempDataDir();
    const baseMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const clock = new VirtualClock(baseMs);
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

    // Advance 4 hours to simulate PC sleep/disconnect; messages were sent at 13:00, 15:00, 15:30
    const fourHoursLater = baseMs + 4 * 60 * 60 * 1000;
    clock.setNow(fourHoursLater);

    channel.setPrivateHistory("owner-1", [
      {
        messageId: "rec-a1",
        timestampMs: baseMs + 60 * 60 * 1000, // 13:00:00
        text: "https://example.com/topic-a"
      },
      {
        messageId: "rec-a2",
        timestampMs: baseMs + 60 * 60 * 1000 + 20_000, // 13:00:20 (same burst)
        text: "Topic A 原始批注"
      },
      {
        messageId: "rec-b1",
        timestampMs: baseMs + 3 * 60 * 60 * 1000, // 15:00:00 (2h gap -> separate Capture!)
        text: "https://example.com/topic-b 单独第二条主题"
      },
      {
        messageId: "rec-a3-reply",
        timestampMs: baseMs + 3.5 * 60 * 60 * 1000, // 15:30:00 (quote-reply to rec-a1)
        replyToMessageId: "rec-a1",
        text: "补充 Topic A 的跨窗口引用批注"
      }
    ]);

    await channel.simulateReconnect();
    await runtime.whenIdle();

    // Also simulate a duplicate reconnect right after
    await channel.simulateReconnect();
    await runtime.whenIdle();

    expect(channel.fetchHistoryCalls).toHaveLength(3); // 1 on start + 2 on reconnects
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // Pull Digest and confirm TWO separate Captures (#1 Topic A with merged reply, #2 Topic B)
    await channel.emitInbound({
      messageId: "pull-after-reconnect",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const entries = channel.sentForwardDigests[0].payload.entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      index: 1,
      originalLinks: ["https://example.com/topic-a"],
      rawAnnotations: ["Topic A 原始批注", "补充 Topic A 的跨窗口引用批注"]
    });
    expect(entries[1]).toMatchObject({
      index: 2,
      originalLinks: ["https://example.com/topic-b"],
      rawAnnotations: ["https://example.com/topic-b 单独第二条主题"]
    });
  });

  test("sendForwardDigest failure falls back to text delivery and still advances bookmark after offline catch-up", async () => {
    const dataDir = createTempDataDir();
    const baseMs = Date.UTC(2026, 11, 8, 15, 0, 0);
    const clock = new VirtualClock(baseMs);
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    channel.setPrivateHistory("owner-1", [
      {
        messageId: "fb-1",
        timestampMs: baseMs - 60 * 60 * 1000,
        text: "https://example.com/fallback-offline 离线收藏测试降级"
      }
    ]);

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 45_000 }
      )
    );

    await runtime.start();
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    channel.forwardDigestError = new Error("forward rate limited");
    await channel.emitInbound({
      messageId: "pull-fallback-1",
      text: "今天攒了啥"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(0);
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("#1");
    expect(channel.sentTexts[0].text).toContain("https://example.com/fallback-offline");
    expect(channel.sentTexts[0].text).toContain("离线收藏测试降级");

    // Bookmark must have advanced despite forward failure
    channel.forwardDigestError = undefined;
    await channel.emitInbound({
      messageId: "pull-fallback-2",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(0);
    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("没有");
  });
});

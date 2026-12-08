import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("Kokoro AttentionGate and explicit reminders behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-ag-test-"));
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

  test("creates persisted natural-language explicit reminder that survives process restart and fires on schedule via VirtualClock", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // 2026-12-08 09:00:00 in UTC+8 (2026-12-08T01:00:00.000Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 1, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime1.start();

    // Natural-language reminder directive without ? prefix
    await channel1.emitInbound({
      messageId: "rem-1",
      text: "明天上午 9 点提醒我看那个视频"
    });
    await runtime1.whenIdle();

    // Synchronous confirmation reply with scheduled local time
    expect(channel1.sentTexts).toHaveLength(1);
    expect(channel1.sentTexts[0].text).toContain("2026-12-09 09:00");
    expect(channel1.sentTexts[0].text).toContain("看那个视频");

    // Quiet capture override must NOT create a reminder or reply
    await channel1.emitInbound({
      messageId: "rem-quiet",
      text: "先记着别回：10 分钟后提醒我买牛奶"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(1);

    // Simulate process restart before 2026-12-09 09:00 local
    await runtime1.stop();

    await clock.advanceByAsync(12 * 60 * 60 * 1000); // now 2026-12-08 21:00:30 local

    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime2.start();
    await runtime2.whenIdle();
    expect(channel2.sentTexts).toHaveLength(0);

    // Advance just before 09:00 on 2026-12-09 (11h 59m = 43140s from 21:00:30 -> 08:59:30)
    await clock.advanceByAsync(11 * 60 * 60 * 1000 + 59 * 60 * 1000);
    await runtime2.whenIdle();
    expect(channel2.sentTexts).toHaveLength(0);

    // Advance past 09:00 -> reminder fires
    await clock.advanceByAsync(60 * 1000);
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(1);
    expect(channel2.sentTexts[0].text).toContain("看那个视频");

    // Another restart must NOT fire the completed reminder again
    await runtime2.stop();
    const channel3 = new FakeChannelPort(clock);
    const runtime3 = registerRuntime(
      createKokoroRuntime(
        { channel: channel3, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );
    await runtime3.start();
    await runtime3.whenIdle();
    expect(channel3.sentTexts).toHaveLength(0);

    await runtime3.stop();
  });

  test("delivers explicit reminders inside quiet hours (23:30 and 02:00), recovers overdue reminders once on restart, and does not consume daily autonomous quota", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // 2026-12-08 09:00:00 in UTC+8 (2026-12-08T01:00:00.000Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 1, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime1.start();

    // Test "下午 3 点提醒我..." and "今晚 22:30 提醒我..."
    await channel1.emitInbound({
      messageId: "rem-pm",
      text: "下午 3 点提醒我开周会"
    });
    await channel1.emitInbound({
      messageId: "rem-evening",
      text: "今晚 22:30 提醒我整理笔记"
    });
    await runtime1.whenIdle();

    expect(channel1.sentTexts).toHaveLength(2);
    expect(channel1.sentTexts[0].text).toContain("2026-12-08 15:00");
    expect(channel1.sentTexts[1].text).toContain("2026-12-08 22:30");

    // Advance to 15:00 -> fires afternoon reminder
    await clock.advanceByAsync(6 * 60 * 60 * 1000);
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(3);
    expect(channel1.sentTexts[2].text).toContain("开周会");

    // Advance to 22:30 -> fires evening reminder
    await clock.advanceByAsync(7 * 60 * 60 * 1000 + 30 * 60 * 1000);
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(4);
    expect(channel1.sentTexts[3].text).toContain("整理笔记");

    // Advance to 23:25 (inside default 23:00-08:30 quiet hours) and schedule "10 分钟后" + "明天凌晨 02:00"
    await clock.advanceByAsync(55 * 60 * 1000);
    await channel1.emitInbound({
      messageId: "rem-10m",
      text: "10 分钟后提醒我吃药"
    });
    await channel1.emitInbound({
      messageId: "rem-2am",
      text: "明天凌晨 2 点提醒我重启脚本"
    });
    await runtime1.whenIdle();

    expect(channel1.sentTexts).toHaveLength(6);
    expect(channel1.sentTexts[4].text).toContain("2026-12-08 23:35");
    expect(channel1.sentTexts[5].text).toContain("2026-12-09 02:00");

    // Advance 10 minutes to 23:35 -> fires inside quiet hours!
    await clock.advanceByAsync(10 * 60 * 1000);
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(7);
    expect(channel1.sentTexts[6].text).toContain("吃药");

    // Stop before 02:00, advance past 02:00 (02:10 inside quiet hours), then restart
    await runtime1.stop();
    await clock.advanceByAsync(2 * 60 * 60 * 1000 + 35 * 60 * 1000); // 2026-12-09 02:10

    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime2.start();
    await runtime2.whenIdle();

    // Overdue reminder delivered promptly on startup even at 02:10 inside quiet hours
    expect(channel2.sentTexts).toHaveLength(1);
    expect(channel2.sentTexts[0].text).toContain("重启脚本");

    const logs = runtime2.listAttentionGateLogs();
    expect(logs.length).toBeGreaterThanOrEqual(4);
    const overdueLog = logs[0];
    expect(overdueLog).toMatchObject({
      sourceType: "explicit_reminder",
      decision: "allowed",
      quietHoursActive: true,
      dailyCount: 0,
      dailyBudget: 2,
      deliveredToDigest: false
    });

    // Restarting again must NOT re-deliver the overdue reminder
    await runtime2.stop();
    const channel3 = new FakeChannelPort(clock);
    const runtime3 = registerRuntime(
      createKokoroRuntime(
        { channel: channel3, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );
    await runtime3.start();
    await runtime3.whenIdle();
    expect(channel3.sentTexts).toHaveLength(0);

    await runtime3.stop();
  });

  test("caps autonomous high-signal notifications at 2/day while explicit reminders consume 0 quota, and defers excess to next Digest", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // 2026-12-08 10:00:00 in UTC+8 (outside quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime1.start();

    // Fire an explicit reminder first -> must NOT consume the 2/day autonomous quota
    await channel1.emitInbound({
      messageId: "rem-quota",
      text: "10 分钟后提醒我看构建日志"
    });
    await runtime1.whenIdle();
    await clock.advanceByAsync(10 * 60 * 1000);
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(2); // confirmation + reminder fire

    // 1st autonomous high-signal notification -> allowed (1/2)
    const d1 = await runtime1.submitTaskOutcome({
      sourceType: "research_result",
      taskId: "res-1",
      title: "MCP 工具链调研完成",
      summary: "发现官方 SDK 已发布重大兼容性修复。",
      messageText: "调研完成：MCP 官方 SDK 发布重大兼容性修复。",
      highSignal: true
    });
    expect(d1.deliveredNow).toBe(true);
    expect(d1.log).toMatchObject({
      decision: "allowed",
      dailyCount: 1,
      dailyBudget: 2,
      deliveredToDigest: false
    });
    expect(channel1.sentTexts).toHaveLength(3);
    expect(channel1.sentTexts[2].text).toContain("MCP 官方 SDK");

    // 2nd autonomous notification (task_blocked requiring Owner decision) -> allowed (2/2)
    const d2 = await runtime1.submitTaskOutcome({
      sourceType: "task_blocked",
      taskId: "res-2",
      title: "深度调研需要权限确认",
      summary: "目标仓库需要登录态才能读取私有 Issue。",
      messageText: "任务受阻：目标仓库需要你确认是否继续。",
      requiresOwnerDecision: true
    });
    expect(d2.deliveredNow).toBe(true);
    expect(d2.log).toMatchObject({
      decision: "allowed",
      dailyCount: 2,
      dailyBudget: 2
    });
    expect(channel1.sentTexts).toHaveLength(4);

    // Simulate restart on same day -> 2/2 quota must still hold!
    await runtime1.stop();
    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );
    await runtime2.start();

    // 3rd autonomous high-signal notification on same day -> suppressed & deferred to Digest
    const d3 = await runtime2.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "res-3",
      title: "Rust RFC 重大更新",
      summary: "你关注的 async drop RFC 进入 FCP 阶段。",
      messageText: "高信号提醒：async drop RFC 进入 FCP 阶段。",
      highSignal: true
    });
    expect(d3.deliveredNow).toBe(false);
    expect(d3.log).toMatchObject({
      decision: "suppressed",
      dailyCount: 2,
      dailyBudget: 2,
      deliveredToDigest: false
    });
    expect(d3.log.reason).toContain("daily_budget");
    expect(channel2.sentTexts).toHaveLength(0);

    // Pull Digest -> incorporates the suppressed notification and marks delivered
    await channel2.emitInbound({
      messageId: "pull-deferred-1",
      text: "看看"
    });
    await runtime2.whenIdle();

    expect(channel2.sentForwardDigests).toHaveLength(1);
    const digest1 = channel2.sentForwardDigests[0].payload;
    expect(digest1.deferredNotifications).toHaveLength(1);
    expect(digest1.deferredNotifications?.[0]).toMatchObject({
      sourceType: "high_signal_alert",
      taskId: "res-3",
      title: "Rust RFC 重大更新"
    });
    expect(digest1.renderedText).toContain("Rust RFC 重大更新");
    expect(digest1.renderedText).toContain("async drop RFC 进入 FCP 阶段");

    // Audit log now shows deliveredToDigest = true
    const logsAfterDigest = runtime2.listAttentionGateLogs();
    const suppressedLog = logsAfterDigest.find((l) => l.id === d3.log.id);
    expect(suppressedLog?.deliveredToDigest).toBe(true);

    // Second pull immediately after -> empty notice (deferred item not repeated)
    await channel2.emitInbound({
      messageId: "pull-deferred-2",
      text: "看看"
    });
    await runtime2.whenIdle();
    expect(channel2.sentForwardDigests).toHaveLength(1);
    expect(channel2.sentTexts).toHaveLength(1);
    expect(channel2.sentTexts[0].text).toContain("没有");

    await runtime2.stop();
  });

  test("enforces 23:00-08:30 wraparound quiet hours, applies live PROFILE.md edits immediately, and merges deferred results with Captures in Digest", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // 2026-12-08 22:59:00 in UTC+8 (2026-12-08T14:59:00.000Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 14, 59, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime.start();

    // Also ingest a normal Capture silently so later Digest verifies Capture + deferred Task integration
    await channel.emitInbound({
      messageId: "qh-cap-1",
      text: "https://example.com/quiet-capture 夜间架构思考笔记"
    });

    // At 22:59 (1 minute before quiet hours) -> high-signal autonomous notification is allowed
    const beforeQuiet = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "qh-1",
      title: "22:59 允许测试",
      summary: "22:59 尚未进入免打扰",
      messageText: "22:59 通知",
      highSignal: true
    });
    expect(beforeQuiet.deliveredNow).toBe(true);
    expect(beforeQuiet.log.quietHoursActive).toBe(false);

    // Advance 1 minute to 23:00 (exact start of quiet hours) -> suppressed & deferred
    await clock.advanceByAsync(60_000);
    await runtime.whenIdle(); // flushes qh-cap-1 silently after 30s+ (Wait: 60s > 30s!)

    const at2300 = await runtime.submitTaskOutcome({
      sourceType: "research_result",
      taskId: "qh-2",
      title: "23:00 调研结果",
      summary: "23:00 命中免打扰时段，静默入 Digest。",
      messageText: "23:00 调研完成",
      highSignal: true
    });
    expect(at2300.deliveredNow).toBe(false);
    expect(at2300.log).toMatchObject({
      decision: "suppressed",
      quietHoursActive: true,
      dailyCount: 1, // 22:59 was 1, 23:00 did NOT consume quota
      dailyBudget: 2
    });
    expect(at2300.log.reason).toContain("quiet_hours");

    // Advance 9 hours 29 minutes -> 2026-12-09 08:29 (still inside 23:00-08:30!)
    await clock.advanceByAsync(9 * 60 * 60 * 1000 + 29 * 60 * 1000);
    const at0829 = await runtime.submitTaskOutcome({
      sourceType: "task_blocked",
      taskId: "qh-3",
      title: "08:29 受阻提示",
      summary: "08:29 仍处于免打扰时段。",
      messageText: "08:29 任务受阻",
      requiresOwnerDecision: true
    });
    expect(at0829.deliveredNow).toBe(false);
    expect(at0829.log).toMatchObject({
      decision: "suppressed",
      quietHoursActive: true,
      dailyCount: 0 // new calendar day 2026-12-09
    });

    // Advance 1 minute -> 08:30 (quiet hours ended) -> allowed!
    await clock.advanceByAsync(60_000);
    const at0830 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "qh-4",
      title: "08:30 允许测试",
      summary: "08:30 免打扰结束。",
      messageText: "08:30 通知",
      highSignal: true
    });
    expect(at0830.deliveredNow).toBe(true);
    expect(at0830.log).toMatchObject({
      decision: "allowed",
      quietHoursActive: false,
      dailyCount: 1,
      dailyBudget: 2
    });

    // Live edit PROFILE.md directly on disk: widen quietHours to 08:00-12:00 and budget to 3
    const profilePath = path.join(dataDir, "PROFILE.md");
    const edited = readFileSync(profilePath, "utf8")
      .replace("23:00-08:30", "08:00-12:00")
      .replace("2 次/日", "3 次/日");
    writeFileSync(profilePath, edited, "utf8");

    // Immediately at 08:30, now falls inside 08:00-12:00 -> suppressed without restart!
    const afterFileEdit = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "qh-5",
      title: "热修改免打扰验证",
      summary: "直接编辑 PROFILE.md 后立即生效。",
      messageText: "08:30 热修改拦截",
      highSignal: true
    });
    expect(afterFileEdit.deliveredNow).toBe(false);
    expect(afterFileEdit.log).toMatchObject({
      decision: "suppressed",
      quietHoursActive: true,
      dailyBudget: 3
    });

    // Edit via conversation Directive to lift quiet hours (12:00-13:00) and confirm budget = 3 works
    await channel.emitInbound({
      messageId: "qh-edit-dir",
      text: "把免打扰时段改成 12:00-13:00"
    });
    await runtime.whenIdle();

    // Now at 08:30, outside 12:00-13:00, and dailyBudget = 3 allows 2nd & 3rd autonomous alerts!
    const afterDirEdit1 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "qh-6",
      messageText: "热修改放行 2/3",
      highSignal: true
    });
    const afterDirEdit2 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "qh-7",
      messageText: "热修改放行 3/3",
      highSignal: true
    });
    const afterDirEdit4 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "qh-8",
      title: "超额 4/3 验证",
      summary: "第 4 条超额并入 Digest。",
      messageText: "超额 4/3",
      highSignal: true
    });
    expect(afterDirEdit1.deliveredNow).toBe(true);
    expect(afterDirEdit1.log.dailyCount).toBe(2);
    expect(afterDirEdit2.deliveredNow).toBe(true);
    expect(afterDirEdit2.log.dailyCount).toBe(3);
    expect(afterDirEdit4.deliveredNow).toBe(false);
    expect(afterDirEdit4.log.reason).toContain("daily_budget");

    // Pull Digest -> contains BOTH the #1 Capture AND all 4 deferred notifications
    await channel.emitInbound({
      messageId: "qh-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries).toHaveLength(1);
    expect(digest.entries[0].originalLinks).toContain("https://example.com/quiet-capture");
    expect(digest.deferredNotifications).toHaveLength(4);
    expect(digest.renderedText).toContain("#1");
    expect(digest.renderedText).toContain("23:00 调研结果");
    expect(digest.renderedText).toContain("08:29 受阻提示");
    expect(digest.renderedText).toContain("热修改免打扰验证");
    expect(digest.renderedText).toContain("超额 4/3 验证");

    await runtime.stop();
  });

  test("resets daily autonomous interrupt quota to 0 upon crossing local midnight even before UTC midnight", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // 2026-12-08 22:00:00 in UTC+8 (2026-12-08T14:00:00.000Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 14, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime.start();

    // Narrow quiet hours to 02:00-06:00 so 23:59 and 00:01 are both outside quiet hours
    await channel.emitInbound({
      messageId: "mn-qh",
      text: "把免打扰时段改成 02:00-06:00"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(1);

    // Exhaust 2/2 quota on 2026-12-08
    const a1 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-1",
      messageText: "Day1 Alert 1",
      highSignal: true
    });
    const a2 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-2",
      messageText: "Day1 Alert 2",
      highSignal: true
    });
    const a3 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-3",
      title: "Day1 Excess",
      summary: "Day1 超额静默",
      messageText: "Day1 Alert 3",
      highSignal: true
    });
    expect(a1.deliveredNow).toBe(true);
    expect(a2.deliveredNow).toBe(true);
    expect(a3.deliveredNow).toBe(false);

    // Advance to 23:59:00 local (still 2026-12-08) -> still capped!
    await clock.advanceByAsync(1 * 60 * 60 * 1000 + 59 * 60 * 1000);
    const beforeMidnight = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-4",
      title: "23:59 Excess",
      summary: "跨零点前仍然受限",
      messageText: "Day1 Alert 4",
      highSignal: true
    });
    expect(beforeMidnight.deliveredNow).toBe(false);
    expect(beforeMidnight.log.dailyCount).toBe(2);

    // Advance 2 minutes across local midnight -> 2026-12-09 00:01:00 local (2026-12-08T16:01:00Z)
    await clock.advanceByAsync(2 * 60 * 1000);
    const afterMidnight1 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-5",
      messageText: "Day2 Alert 1",
      highSignal: true
    });
    const afterMidnight2 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-6",
      messageText: "Day2 Alert 2",
      highSignal: true
    });
    const afterMidnight3 = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "mn-7",
      title: "Day2 Excess",
      summary: "Day2 第 3 条超额",
      messageText: "Day2 Alert 3",
      highSignal: true
    });

    expect(afterMidnight1.deliveredNow).toBe(true);
    expect(afterMidnight1.log.dailyCount).toBe(1);
    expect(afterMidnight2.deliveredNow).toBe(true);
    expect(afterMidnight2.log.dailyCount).toBe(2);
    expect(afterMidnight3.deliveredNow).toBe(false);
    expect(afterMidnight3.log.dailyCount).toBe(2);

    await runtime.stop();
  });

  test("defers low-urgency autonomous results via fallback and ModelGateway.evaluateAttention, supports ModelGateway.parseReminder, and persists audit logs across restarts", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // 2026-12-08 11:00:00 in UTC+8 (outside quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 3, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const externalTools = new FakeExternalToolsPort();
    const baseGateway = new FakeModelGateway();

    const modelGateway = {
      classifyIntent: baseGateway.classifyIntent.bind(baseGateway),
      digestCapture: baseGateway.digestCapture.bind(baseGateway),
      replyDirective: baseGateway.replyDirective.bind(baseGateway),
      evaluateAttention: async (input: {
        sourceType: string;
        title?: string;
        messageText: string;
        highSignal?: boolean;
      }) => {
        if (input.messageText.includes("重大版本破坏性变更")) {
          return {
            data: {
              shouldNotify: true,
              urgency: "high" as const,
              reason: "直接影响在研项目依赖"
            },
            usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20, model: "fake-fast" }
          };
        }
        return {
          data: {
            shouldNotify: false,
            urgency: "low" as const,
            reason: "常规背景资料汇总，无需打断"
          },
          usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20, model: "fake-fast" }
        };
      },
      parseReminder: async (input: { text: string; nowMs: number }) => {
        if (input.text.includes("下周三上午 9 点")) {
          return {
            data: {
              isReminder: true,
              triggerAtMs: input.nowMs + 24 * 60 * 60 * 1000,
              reminderText: "提交架构评审报告"
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, model: "fake-fast" }
          };
        }
        return {
          data: { isReminder: false },
          usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8, model: "fake-fast" }
        };
      }
    };

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime1.start();

    // 1. Casual Capture mentioning "提醒" must remain silent Capture (no reminder, no reply)
    await channel1.emitInbound({
      messageId: "cap-mention",
      text: "https://example.com/security 这个视频提醒我们要防 SQL 注入"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(0);
    expect(runtime1.listTasks({ kind: "explicit_reminder" })).toHaveLength(0);

    // 2. Complex reminder parsed via optional ModelGateway.parseReminder
    await channel1.emitInbound({
      messageId: "rem-complex",
      text: "下周三上午 9 点提醒我提交架构评审报告"
    });
    await runtime1.whenIdle();
    expect(channel1.sentTexts).toHaveLength(1);
    expect(channel1.sentTexts[0].text).toContain("提交架构评审报告");
    expect(runtime1.listTasks({ kind: "explicit_reminder", status: "scheduled" })).toHaveLength(1);

    // 3. Low-urgency autonomous research result -> suppressed via evaluateAttention and deferred
    const lowDecision = await runtime1.submitTaskOutcome({
      sourceType: "research_result",
      taskId: "res-low",
      title: "普通开源周报",
      summary: "本周社区例行动态汇总。",
      messageText: "常规调研：本周社区例行动态汇总。"
    });
    expect(lowDecision.deliveredNow).toBe(false);
    expect(lowDecision.log).toMatchObject({
      sourceType: "research_result",
      taskId: "res-low",
      decision: "suppressed",
      quietHoursActive: false,
      dailyCount: 0,
      dailyBudget: 2,
      deliveredToDigest: false
    });
    expect(lowDecision.log.reason).toContain("常规背景资料汇总");

    // 4. High-urgency autonomous result -> allowed via evaluateAttention (1/2)
    const highDecision = await runtime1.submitTaskOutcome({
      sourceType: "research_result",
      taskId: "res-high",
      title: "依赖安全通告",
      summary: "检测到上游库重大版本破坏性变更。",
      messageText: "紧急提醒：检测到上游库重大版本破坏性变更！"
    });
    expect(highDecision.deliveredNow).toBe(true);
    expect(highDecision.log).toMatchObject({
      sourceType: "research_result",
      taskId: "res-high",
      decision: "allowed",
      quietHoursActive: false,
      dailyCount: 1,
      dailyBudget: 2,
      deliveredToDigest: false
    });
    expect(highDecision.log.reason).toContain("直接影响在研项目依赖");

    // Restart runtime and verify audit logs + fallback without evaluateAttention
    await runtime1.stop();

    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway: baseGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );
    await runtime2.start();

    // Without evaluateAttention, research_result with highSignal=false is quietly deferred
    const fallbackLow = await runtime2.submitTaskOutcome({
      sourceType: "research_result",
      taskId: "res-low-fallback",
      title: "无紧急度普通结论",
      summary: "默认静默汇入 Digest。",
      messageText: "普通结论",
      highSignal: false
    });
    expect(fallbackLow.deliveredNow).toBe(false);
    expect(fallbackLow.log.reason).toContain("low_urgency");

    // Forward digest fails -> text fallback still delivers & marks deferred items delivered!
    channel2.forwardDigestError = new Error("forward temporarily unavailable");
    await channel2.emitInbound({
      messageId: "pull-fallback",
      text: "看看"
    });
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(1);
    expect(channel2.sentTexts[0].text).toContain("普通开源周报");
    expect(channel2.sentTexts[0].text).toContain("无紧急度普通结论");

    // Verify all audit logs persisted in SQLite across restart with deliveredToDigest updated
    const persistedLogs = runtime2.listAttentionGateLogs();
    expect(persistedLogs).toHaveLength(3);
    const logLow1 = persistedLogs.find((l) => l.taskId === "res-low");
    const logHigh = persistedLogs.find((l) => l.taskId === "res-high");
    const logLow2 = persistedLogs.find((l) => l.taskId === "res-low-fallback");
    expect(logLow1).toMatchObject({ decision: "suppressed", deliveredToDigest: true });
    expect(logHigh).toMatchObject({ decision: "allowed", deliveredToDigest: false, dailyCount: 1 });
    expect(logLow2).toMatchObject({ decision: "suppressed", deliveredToDigest: true });

    await runtime2.stop();
  });

  test("parses Chinese weekdays, English relative times, and ISO dates for explicit reminders and uses configured defaultChannelId when no prior inbound exists", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    // Tuesday 2026-12-08 10:00:00 in UTC+8 (2026-12-08T02:00:00.000Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          defaultChannelId: "qq-napcat",
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime.start();

    // Before any inbound message, submitTaskOutcome uses configured defaultChannelId (no hardcoded qq-personal)
    await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      taskId: "default-target-check",
      messageText: "测试默认通道投递",
      highSignal: true
    });
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].target.channelId).toBe("qq-napcat");

    // 1. Chinese next weekday: 下周一上午9点 -> Monday 2026-12-14 09:00
    await channel.emitInbound({
      messageId: "rem-next-mon",
      text: "下周一上午9点提醒我看文档"
    });
    // 2. Chinese current/upcoming weekday: 周五晚上8点 -> Friday 2026-12-11 20:00
    await channel.emitInbound({
      messageId: "rem-fri",
      text: "周五晚上8点提醒我发周报"
    });
    // 3. English relative day + am/pm: tomorrow 9am -> Wednesday 2026-12-09 09:00
    await channel.emitInbound({
      messageId: "rem-en-tomorrow",
      text: "tomorrow 9am remind me to check deploy"
    });
    // 4. ISO date + 24h time: 2026-12-10 14:30
    await channel.emitInbound({
      messageId: "rem-iso-date",
      text: "2026-12-10 14:30 提醒我参加评审"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(5);
    expect(channel.sentTexts[1].text).toContain("2026-12-14 09:00");
    expect(channel.sentTexts[1].text).toContain("看文档");
    expect(channel.sentTexts[2].text).toContain("2026-12-11 20:00");
    expect(channel.sentTexts[2].text).toContain("发周报");
    expect(channel.sentTexts[3].text).toContain("2026-12-09 09:00");
    expect(channel.sentTexts[3].text).toContain("check deploy");
    expect(channel.sentTexts[4].text).toContain("2026-12-10 14:30");
    expect(channel.sentTexts[4].text).toContain("参加评审");

    // Advance to 2026-12-09 09:00 -> English tomorrow 9am reminder fires
    await clock.advanceByAsync(23 * 60 * 60 * 1000);
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(6);
    expect(channel.sentTexts[5].text).toContain("check deploy");

    await runtime.stop();
  });
});

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import type { ArchiveSearchResponse, ProfileResponse } from "../../src/web/types.js";
import {
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  VirtualClock
} from "../helpers/fakes.js";

function listAllFilesRelative(rootDir: string, prefix = ""): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRelative(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

describe("Kokoro single-directory portability across Windows -> Linux VPS migration", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];
  const originalCwd = process.cwd();

  function createTempRoot(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function registerRuntime(runtime: KokoroRuntime): KokoroRuntime {
    activeRuntimes.push(runtime);
    return runtime;
  }

  afterEach(async () => {
    process.chdir(originalCwd);
    for (const runtime of activeRuntimes.splice(0)) {
      await runtime.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contains all state strictly inside dataDir and restores Archive Q&A, PROFILE.md, Digest bookmark, and scheduled reminders after copying dirA to dirB in a new CWD", async () => {
    const sandbox = createTempRoot("kokoro-portability-");
    const cwdA = path.join(sandbox, "host-a-cwd");
    const cwdB = path.join(sandbox, "host-b-cwd");
    const dirA = path.join(sandbox, "machine-a", "data");
    const dirB = path.join(sandbox, "machine-b", "mounted-data");
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });

    // 2026-12-08 10:00:00 UTC+8 (2026-12-08T02:00:00.000Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));

    // --- Phase 1: Run on machine A (cwdA, dirA) ---
    process.chdir(cwdA);
    const channelA = new FakeChannelPort(clock);
    const modelGatewayA = new FakeModelGateway();
    const externalToolsA = new FakeExternalToolsPort();

    externalToolsA.onFetchWebPage = async (url) => {
      if (url.includes("sqlite-wal-fts5")) {
        return {
          url,
          title: "SQLite WAL 与 FTS5 trigram 中文检索实战",
          textContent:
            "SQLite 在 WAL 模式下配合 FTS5 trigram 分词可以实现单文件高并发读写与本地离线中文全文检索。",
          extractionStatus: "full"
        };
      }
      if (url.includes("docker-single-dir")) {
        return {
          url,
          title: "Docker Compose 单目录平移实践",
          textContent:
            "所有持久化数据挂载到单一宿主机 ./data 目录，停机复制后即可在无 GPU Linux VPS 上拉起。",
          extractionStatus: "full"
        };
      }
      if (url.includes("post-bookmark-rust")) {
        return {
          url,
          title: "书签推进后的 Rust 异步状态机笔记",
          textContent: "Pin 与 Unpin 在自引用 Future 状态机中的内存安全边界。",
          extractionStatus: "full"
        };
      }
      return undefined;
    };

    modelGatewayA.onDigestCapture = async (input) => {
      if (input.rawText.includes("sqlite-wal-fts5")) {
        return {
          title: "SQLite WAL 与 FTS5 trigram 中文检索实战",
          summary: "利用 SQLite WAL 并发读写与 FTS5 trigram 实现单文件离线中文检索。",
          keyPoints: ["WAL 模式支持并发读写", "FTS5 trigram 支持中文子串检索"],
          tags: ["sqlite", "wal", "fts5"],
          worthWatching: "值得精读：命中个人关注领域"
        };
      }
      if (input.rawText.includes("docker-single-dir")) {
        return {
          title: "Docker Compose 单目录平移实践",
          summary: "通过单一 ./data 挂载完成本地到 VPS 的零痛迁移。",
          keyPoints: ["单目录收敛 SQLite 与 Markdown", "无 GPU 与外部数据库依赖"],
          tags: ["docker", "vps"],
          worthWatching: "值得关注"
        };
      }
      return {
        title: "书签推进后的 Rust 异步状态机笔记",
        summary: "解析 Rust async Future 状态机与 Pin 约束。",
        keyPoints: ["Pin 防止自引用指针移动"],
        tags: ["rust", "async"],
        worthWatching: "值得阅读"
      };
    };

    const runtimeA = registerRuntime(
      createKokoroRuntime(
        {
          channel: channelA,
          modelGateway: modelGatewayA,
          externalTools: externalToolsA,
          clock
        },
        {
          ownerIds: ["owner-1"],
          dataDir: dirA,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtimeA.start();

    // 1. Update PROFILE.md via Directives
    await channelA.emitInbound({
      messageId: "a-prof-1",
      text: "把 SQLite 存储引擎加入关注领域"
    });
    await channelA.emitInbound({
      messageId: "a-prof-2",
      text: "把总结风格改成：先给结论再列要点"
    });
    await runtimeA.whenIdle();
    expect(channelA.sentTexts).toHaveLength(2);

    // 2. Ingest & digest two pre-bookmark Captures
    await channelA.emitInbound({
      messageId: "a-cap-1",
      text: "https://example.com/sqlite-wal-fts5 这篇把 FTS5 trigram 讲得很清楚"
    });
    await clock.advanceByAsync(30_000);
    await runtimeA.whenIdle();

    await clock.advanceByAsync(60_000);
    await channelA.emitInbound({
      messageId: "a-cap-2",
      text: "https://example.com/docker-single-dir 后续迁移 VPS 直接参考这套单目录方案"
    });
    await clock.advanceByAsync(30_000);
    await runtimeA.whenIdle();

    // 3. Pull first Digest -> advances bookmark past #1 and #2
    await channelA.emitInbound({
      messageId: "a-pull-1",
      text: "看看"
    });
    await runtimeA.whenIdle();
    expect(channelA.sentForwardDigests).toHaveLength(1);
    expect(channelA.sentForwardDigests[0].payload.entries).toHaveLength(2);

    // 4. Create future explicit reminder Task for next morning 09:00 local (2026-12-09 09:00)
    await channelA.emitInbound({
      messageId: "a-rem-1",
      text: "明天上午 9 点提醒我检查 VPS 单目录迁移"
    });
    await runtimeA.whenIdle();
    expect(channelA.sentTexts).toHaveLength(3);
    expect(channelA.sentTexts[2].text).toContain("2026-12-09 09:00");

    // 5. Ingest & digest a post-bookmark Capture WITHOUT pulling Digest
    await clock.advanceByAsync(60_000);
    await channelA.emitInbound({
      messageId: "a-cap-3",
      text: "https://example.com/post-bookmark-rust 书签推进后的 Rust 异步状态机笔记"
    });
    await clock.advanceByAsync(30_000);
    await runtimeA.whenIdle();

    await runtimeA.stop();

    // Simulate Owner also manually editing PROFILE.md directly on disk in dirA before migration
    const dirAProfilePath = path.join(dirA, "PROFILE.md");
    const editedProfile = readFileSync(dirAProfilePath, "utf8").replace(
      "- SQLite 存储引擎",
      "- SQLite 存储引擎\n- 无头服务器部署"
    );
    writeFileSync(dirAProfilePath, editedProfile, "utf8");

    // Verify zero writes outside dirA (cwdA stays completely empty)
    expect(readdirSync(cwdA)).toEqual([]);

    // Verify all persistent artifacts live inside dirA
    const filesInDirA = listAllFilesRelative(dirA);
    expect(filesInDirA).toContain("kokoro.db");
    expect(filesInDirA).toContain("PROFILE.md");
    expect(filesInDirA.some((f) => f.startsWith("captures/") && f.endsWith(".md"))).toBe(
      true
    );

    // --- Phase 2: Copy dirA -> dirB, delete dirA, run on machine B (cwdB, dirB) ---
    cpSync(dirA, dirB, { recursive: true });
    rmSync(dirA, { recursive: true, force: true });
    expect(existsSync(dirA)).toBe(false);

    process.chdir(cwdB);
    const channelB = new FakeChannelPort(clock);
    const modelGatewayB = new FakeModelGateway();
    const externalToolsB = new FakeExternalToolsPort();

    modelGatewayB.onReplyDirective = async (input) => {
      const topMatch = input.archiveMatches?.[0];
      return {
        replyText: topMatch
          ? `历史档案命中：${topMatch.title ?? ""} | ${topMatch.originalLinks[0] ?? ""} | ${topMatch.summary ?? ""} | 风格=${input.profileContext ?? ""}`
          : `未找到记录：${input.text}`
      };
    };

    const runtimeB = registerRuntime(
      createKokoroRuntime(
        {
          channel: channelB,
          modelGateway: modelGatewayB,
          externalTools: externalToolsB,
          clock
        },
        {
          ownerIds: ["owner-1"],
          dataDir: dirB,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          web: { enabled: true, host: "127.0.0.1", port: 0 }
        }
      )
    );

    await runtimeB.start();
    await runtimeB.whenIdle();

    // Verification 1: Historical Knowledge Archive FTS5 / semantic Q&A works on dirB
    await channelB.emitInbound({
      messageId: "b-qa-1",
      text: "我之前收藏的关于 SQLite WAL 的文章说了什么？"
    });
    await runtimeB.whenIdle();

    expect(channelB.sentTexts).toHaveLength(1);
    expect(modelGatewayB.replyCalls).toHaveLength(1);
    expect(modelGatewayB.replyCalls[0].archiveMatches?.length).toBeGreaterThanOrEqual(1);
    expect(channelB.sentTexts[0].text).toContain("SQLite WAL 与 FTS5 trigram 中文检索实战");
    expect(channelB.sentTexts[0].text).toContain("https://example.com/sqlite-wal-fts5");

    // Also verify semantic/hybrid recall on second archived Capture from dirA
    await channelB.emitInbound({
      messageId: "b-qa-2",
      text: "? 我之前收藏的关于 VPS 容器 迁移 方案的文章讲了啥？"
    });
    await runtimeB.whenIdle();
    expect(channelB.sentTexts).toHaveLength(2);
    expect(channelB.sentTexts[1].text).toContain("Docker Compose 单目录平移实践");
    expect(channelB.sentTexts[1].text).toContain("https://example.com/docker-single-dir");

    // Also verify Web Archive FTS5 search API on dirB
    const webUrl = runtimeB.getWebAddress()!.url;
    const searchRes = await fetch(`${webUrl}/api/archive?q=${encodeURIComponent("SQLite WAL")}`);
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as ArchiveSearchResponse;
    expect(searchJson.items.some((item) => item.title.includes("SQLite WAL"))).toBe(true);

    // Verification 2: PROFILE.md edits (both Directive & manual) from dirA are preserved on dirB
    const profileDisk = readFileSync(path.join(dirB, "PROFILE.md"), "utf8");
    expect(profileDisk).toContain("SQLite 存储引擎");
    expect(profileDisk).toContain("无头服务器部署");
    expect(profileDisk).toContain("先给结论再列要点");
    expect(channelB.sentTexts[0].text).toContain("SQLite 存储引擎");

    const profileRes = await fetch(`${webUrl}/api/profile`);
    expect(profileRes.status).toBe(200);
    const profileJson = (await profileRes.json()) as ProfileResponse;
    expect(profileJson.profile.interests).toContain("SQLite 存储引擎");
    expect(profileJson.profile.interests).toContain("无头服务器部署");
    expect(profileJson.profile.summaryStylePreferences).toContain("先给结论再列要点");

    // Verification 3: Next Digest pull on dirB returns ONLY the post-bookmark Capture
    await channelB.emitInbound({
      messageId: "b-pull-1",
      text: "看看"
    });
    await runtimeB.whenIdle();

    expect(channelB.sentForwardDigests).toHaveLength(1);
    const migratedDigestEntries = channelB.sentForwardDigests[0].payload.entries;
    expect(migratedDigestEntries).toHaveLength(1);
    expect(migratedDigestEntries[0].title).toBe("书签推进后的 Rust 异步状态机笔记");
    expect(migratedDigestEntries[0].originalLinks).toContain(
      "https://example.com/post-bookmark-rust"
    );

    // Subsequent Digest pull confirms bookmark advanced again
    await channelB.emitInbound({
      messageId: "b-pull-2",
      text: "看看"
    });
    await runtimeB.whenIdle();
    expect(channelB.sentForwardDigests).toHaveLength(1);
    expect(channelB.sentTexts).toHaveLength(3);

    // Verification 4: Scheduled explicit reminder from dirA fires on time on dirB
    const targetTriggerMs = Date.UTC(2026, 11, 9, 1, 0, 0); // 2026-12-09 09:00 UTC+8
    const msBeforeTrigger = targetTriggerMs - clock.nowMs() - 60_000;
    expect(msBeforeTrigger).toBeGreaterThan(0);

    await clock.advanceByAsync(msBeforeTrigger);
    await runtimeB.whenIdle();
    expect(channelB.sentTexts).toHaveLength(3);

    await clock.advanceByAsync(60_000);
    await runtimeB.whenIdle();
    expect(channelB.sentTexts).toHaveLength(4);
    expect(channelB.sentTexts[3].text).toContain("检查 VPS 单目录迁移");

    await runtimeB.stop();
    expect(readdirSync(cwdB)).toEqual([]);
  });
});

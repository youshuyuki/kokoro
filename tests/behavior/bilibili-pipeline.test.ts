import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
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

describe("Kokoro Bilibili tiered video pipeline behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-bili-test-"));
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

  test("digests <= 20 min Bilibili video via subtitles + top comments with Profile-grounded worthWatching and zero audio/keyframe/vision calls", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    // Seed Owner Profile before capture
    writeFileSync(
      path.join(dataDir, "PROFILE.md"),
      [
        "# Kokoro Owner Profile",
        "",
        "## 关注领域",
        "- SQLite",
        "- TypeScript Agent",
        "",
        "## 在研项目",
        "- Kokoro 个人知识库",
        "",
        "## 总结风格偏好",
        "- 结论先行，突出工程权衡",
        "",
        "## 免打扰时段",
        "- 23:00-08:30",
        "",
        "## 每日自主打扰上限",
        "- 2 次/日",
        "",
        "## 变更记录",
        "- [2026-12-08] 初始化测试画像"
      ].join("\n"),
      "utf8"
    );

    externalTools.onProbeBilibiliVideo = async (url) => ({
      url,
      videoId: "BV1ShortTalk8",
      title: "为什么个人 Agent 用 SQLite FTS5 比向量数据库更省心",
      durationSeconds: 480,
      tags: ["SQLite", "FTS5", "TypeScript"],
      uploader: "本地优先实验室",
      thumbnailUrl: "https://i0.hdslb.com/bfs/archive/short-talk.jpg",
      subtitlesAvailable: true,
      subtitleLanguage: "ai-zh",
      inlineSubtitlesText: [
        "今天用 8 分钟聊聊单机个人 Agent 的存储选型。",
        "很多人一上来就部署独立的 Qdrant 或 Postgres，在低配 VPS 上光内存就吃掉一半。",
        "其实 SQLite WAL 加上 FTS5 trigram 分词器和轻量 TF-IDF 向量，百毫秒内就能完成中文子串和语义检索。",
        "再配合可读 Markdown 档案，迁移只需要复制一个文件夹。"
      ].join("\n"),
      topComments: [
        {
          author: "架构老王",
          likeCount: 128,
          text: "补充一点：记得设 busy_timeout=5000，防止并发写报 SQLITE_BUSY。"
        }
      ],
      extractionStatus: "full"
    });

    externalTools.onExtractBilibiliAudio = async () => {
      throw new Error("Audio extraction should not run when subtitles are available");
    };
    externalTools.onExtractBilibiliKeyframes = async () => {
      throw new Error("Keyframes should not run for normal talking-head videos");
    };
    modelGateway.onTranscribeAudio = async () => {
      throw new Error("ASR should not run when subtitles are available");
    };
    modelGateway.onAnalyzeImage = async () => {
      throw new Error("Vision should not run for normal talking-head videos");
    };

    modelGateway.onDigestCapture = async (input) => {
      const hasBusyTimeoutComment = input.extractedContent?.includes("busy_timeout=5000");
      const matchesProfile = input.profile?.interests.includes("SQLite");
      return {
        title: "为什么个人 Agent 用 SQLite FTS5 比向量数据库更省心",
        summary: "推荐用单机 SQLite WAL + FTS5 trigram + Markdown 替代重型外置向量库。",
        keyPoints: [
          "避免低配 VPS 上外置向量库的内存开销",
          "SQLite WAL + FTS5 trigram 支持中文子串与轻量语义检索",
          hasBusyTimeoutComment ? "高赞评论提醒设置 busy_timeout=5000 避免写锁冲突" : "缺评论",
          "Markdown 档案配合单目录部署实现零摩擦迁移"
        ],
        tags: ["sqlite", "fts5", "agent"],
        worthWatching: matchesProfile
          ? "非常值得看（直接命中关注领域 SQLite 与在研项目 Kokoro 个人知识库）"
          : "一般"
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "bili-short-1",
      text: "https://www.bilibili.com/video/BV1ShortTalk8 看看这个单机存储思路对 Kokoro 有没有启发"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Silent ingestion on Channel
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // Speech-first, Bilibili claimed URL (WebPageExtractor yielded cleanly), 0 audio/ASR/keyframe/vision calls
    expect(externalTools.probedBilibiliUrls).toEqual([
      "https://www.bilibili.com/video/BV1ShortTalk8"
    ]);
    expect(externalTools.fetchedUrls).toHaveLength(0);
    expect(externalTools.extractedAudioUrls).toHaveLength(0);
    expect(modelGateway.transcribeAudioCalls).toHaveLength(0);
    expect(externalTools.extractedKeyframeRequests).toHaveLength(0);
    expect(modelGateway.analyzeImageCalls).toHaveLength(0);

    expect(modelGateway.digestCalls).toHaveLength(1);
    expect(modelGateway.digestCalls[0].extractionMethod).toBe("bilibili_subtitles");
    expect(modelGateway.digestCalls[0].extractMetadata).toMatchObject({
      sourceKind: "bilibili_video",
      durationSeconds: 480
    });
    expect(modelGateway.digestCalls[0].extractedContent).toContain("busy_timeout=5000");

    // Pull Digest -> verifies personalized worthWatching, summary, URL, annotation
    await channel.emitInbound({
      messageId: "bili-short-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries[0]).toMatchObject({
      index: 1,
      title: "为什么个人 Agent 用 SQLite FTS5 比向量数据库更省心",
      originalLinks: ["https://www.bilibili.com/video/BV1ShortTalk8"],
      worthWatching: "非常值得看（直接命中关注领域 SQLite 与在研项目 Kokoro 个人知识库）",
      extractionQuality: "full"
    });
    expect(digest.renderedText).toContain("非常值得看");

    // Verify Markdown Archive & SQLite observability metadata
    const mdFiles = listCaptureMarkdownFiles(dataDir);
    expect(mdFiles).toHaveLength(1);
    const mdContent = readFileSync(mdFiles[0], "utf8");
    expect(mdContent).toContain("extraction_method: bilibili_subtitles");
    expect(mdContent).toContain("## 推荐判断");
    expect(mdContent).toContain("## 字幕与转写原文");
    expect(mdContent).toContain("SQLite WAL 加上 FTS5 trigram");

    await runtime.stop();

    const db = new WorkspaceDatabase(sqlitePath);
    const saved = db.listCompletedCaptures(10)[0];
    expect(saved.extractionMethod).toBe("bilibili_subtitles");
    expect(saved.extractMetadata?.topComments?.[0]).toContain("busy_timeout=5000");
    db.close();
  });

  test("falls back to audio extraction + cloud transcribeAudio when no subtitles exist, records ASR TokenUsage, cleans up audio temp files, and makes transcript searchable", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    let cleanupCalled = false;

    externalTools.onProbeBilibiliVideo = async (url) => ({
      url,
      videoId: "BV1NoSubAudio",
      title: "无字幕分享：OneBot 11 协议风控克制实战",
      durationSeconds: 360,
      uploader: "协议一线",
      subtitlesAvailable: false,
      topComments: [
        {
          author: "热心网友",
          text: "注意私聊不要调用 set_msg_emoji_like"
        }
      ],
      extractionStatus: "full"
    });

    externalTools.onExtractBilibiliAudio = async (url) => ({
      url,
      audioBuffer: Uint8Array.from([0x49, 0x44, 0x33]),
      fileName: "BV1NoSubAudio.mp3",
      mimeType: "audio/mpeg",
      durationSeconds: 360,
      cleanup: () => {
        cleanupCalled = true;
      },
      extractionStatus: "full"
    });

    externalTools.onExtractBilibiliKeyframes = async () => {
      throw new Error("Keyframes should not run when ASR speech is dense");
    };
    modelGateway.onAnalyzeImage = async () => {
      throw new Error("Vision should not run when ASR speech is dense");
    };

    modelGateway.onTranscribeAudio = async (input) => {
      expect(input.fileName).toBe("BV1NoSubAudio.mp3");
      return {
        text: "个人 QQ 小号挂载时必须保持单人私聊白名单，并在收集阶段保持零回复，避免频繁发消息触发反垃圾风控。",
        language: "zh",
        durationSeconds: 360
      };
    };

    modelGateway.onDigestCapture = async (input) => ({
      title: "无字幕分享：OneBot 11 协议风控克制实战",
      summary: `ASR 摘要：${input.extractedContent?.includes("单人私聊白名单") ? "强调白名单与收集期零回复防风控" : "缺失转写"}`,
      keyPoints: [
        "仅放行 Owner 私聊白名单",
        "收集阶段零回复降低账号风控",
        "高赞评论提示勿调用 set_msg_emoji_like"
      ],
      tags: ["onebot", "风控"],
      worthWatching: "值得看（对 QQ Channel 稳定性很关键）"
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "bili-asr-1",
      text: "https://b23.tv/noSub99 这个语音分享没字幕但干货很多"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(externalTools.extractedAudioUrls).toEqual(["https://b23.tv/noSub99"]);
    expect(cleanupCalled).toBe(true);
    expect(modelGateway.transcribeAudioCalls).toHaveLength(1);
    expect(externalTools.extractedKeyframeRequests).toHaveLength(0);
    expect(modelGateway.analyzeImageCalls).toHaveLength(0);
    expect(modelGateway.digestCalls[0].extractionMethod).toBe("bilibili_asr");
    expect(modelGateway.digestCalls[0].extractMetadata?.asrTranscript).toContain(
      "单人私聊白名单"
    );

    // Searchable by ASR-transcribed phrase
    await channel.emitInbound({
      messageId: "bili-asr-ask",
      text: "? 之前那条关于 反垃圾风控 的视频说了啥"
    });
    await runtime.whenIdle();
    expect(modelGateway.replyCalls).toHaveLength(1);
    expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
      "OneBot 11 协议风控克制实战"
    );

    await runtime.stop();

    const db = new WorkspaceDatabase(sqlitePath);
    expect(db.listUsageRecords().map((r) => r.operation)).toContain("transcribeAudio");
    const saved = db.listCompletedCaptures(10)[0];
    expect(saved.extractionMethod).toBe("bilibili_asr");
    db.close();
  });

  test("routes > 20 min Bilibili podcast through hierarchical timestamped chapter breakdown and preserves chapters in Digest, Markdown Archive, and #N follow-up", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onProbeBilibiliVideo = async (url) => ({
      url,
      videoId: "av9000123",
      title: "长播客：从本地 Windows 迁往低配 Linux VPS 的 70 分钟深谈",
      durationSeconds: 4200,
      uploader: "系统演进电台",
      subtitlesAvailable: true,
      subtitleLanguage: "zh-CN",
      inlineSubtitlesText: [
        "开场先讨论单机进程内运行时的内存控制策略。",
        "中段对比了 SQLite WAL 单目录迁移和外置容器集群的运维差异。",
        "最后部分复盘了 Docker Compose 挂载数据卷后的重连与提醒恢复。"
      ].join("\n"),
      subtitleCues: [
        { startSeconds: 0, endSeconds: 300, text: "开场先讨论单机进程内运行时的内存控制策略。" },
        {
          startSeconds: 1120,
          endSeconds: 2400,
          text: "中段对比了 SQLite WAL 单目录迁移和外置容器集群的运维差异。"
        },
        {
          startSeconds: 3910,
          endSeconds: 4200,
          text: "最后部分复盘了 Docker Compose 挂载数据卷后的重连与提醒恢复。"
        }
      ],
      topComments: [
        { author: "听友A", likeCount: 64, text: "65分钟后讲单目录迁移非常实用" }
      ],
      extractionStatus: "full"
    });

    modelGateway.onSummarizePodcastChapters = async (input) => {
      expect(input.durationSeconds).toBe(4200);
      expect(input.transcript).toContain("[00:00]");
      expect(input.transcript).toContain("[18:40]");
      expect(input.transcript).toContain("[01:05:10]");
      return {
        title: "长播客：低配 VPS 单目录部署与持久化深谈",
        summary: "70 分钟播客围绕低内存单机核心、SQLite WAL 持久化及 Docker Compose 平移展开。",
        worthWatching: "值得精听关键章节（直接对应 Kokoro 部署演进）",
        chapters: [
          {
            title: "低内存运行时边界",
            startTime: "00:00",
            summary: "控制进程内存占用与事件循环背压"
          },
          {
            title: "SQLite WAL 单目录迁移",
            startTime: "18:40",
            summary: "单机数据库与 Markdown 归档配合无需外置 DB"
          },
          {
            title: "Docker Compose 与断线恢复",
            startTime: "01:05:10",
            summary: "数据卷整包搬家并自动恢复未触发提醒"
          }
        ],
        keyPoints: [
          "[00:00] 低内存单机核心避免多容器开销",
          "[18:40] SQLite WAL + Markdown 单目录搬家",
          "[01:05:10] 重启后自动恢复提醒并补拉离线消息"
        ],
        tags: ["podcast", "vps", "docker"]
      };
    };

    modelGateway.onReplyDirective = async (input) => ({
      replyText: `长播客展开：共 ${input.targetCapture?.extractMetadata?.chapters?.length ?? 0} 个章节`
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    await channel.emitInbound({
      messageId: "bili-pod-1",
      text: "https://www.bilibili.com/video/av9000123 70分钟长播客先帮我拆解下章节"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(0);
    expect(modelGateway.summarizePodcastChaptersCalls).toHaveLength(1);
    expect(externalTools.extractedKeyframeRequests).toHaveLength(0);
    expect(modelGateway.analyzeImageCalls).toHaveLength(0);

    // Pull Digest -> timestamped chapters preserved
    await channel.emitInbound({
      messageId: "bili-pod-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries[0].chapters).toHaveLength(3);
    expect(digest.entries[0].chapters?.[2]).toMatchObject({
      title: "Docker Compose 与断线恢复",
      startTime: "01:05:10"
    });
    expect(digest.renderedText).toContain("[00:00]");
    expect(digest.renderedText).toContain("[18:40]");
    expect(digest.renderedText).toContain("[01:05:10]");
    expect(digest.renderedText).toContain("低内存运行时边界");

    // Verify Markdown Archive contains ## 章节拆解 and bilibili_chapters method
    const mdFiles = listCaptureMarkdownFiles(dataDir);
    expect(mdFiles).toHaveLength(1);
    const mdContent = readFileSync(mdFiles[0], "utf8");
    expect(mdContent).toContain("extraction_method: bilibili_chapters");
    expect(mdContent).toContain("## 章节拆解");
    expect(mdContent).toContain("- [00:00] 低内存运行时边界");
    expect(mdContent).toContain("- [01:05:10] Docker Compose 与断线恢复");

    // Follow-up #1 includes chapter breakdown
    await channel.emitInbound({
      messageId: "bili-pod-expand",
      text: "展开讲讲 #1"
    });
    await runtime.whenIdle();
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("共 3 个章节");
    expect(channel.sentTexts[0].text).toContain("[01:05:10]");

    await runtime.stop();

    const db = new WorkspaceDatabase(sqlitePath);
    const saved = db.listCompletedCaptures(10)[0];
    expect(saved.extractionMethod).toBe("bilibili_chapters");
    expect(saved.extractMetadata?.chapters).toHaveLength(3);
    expect(db.listUsageRecords().map((r) => r.operation)).toContain(
      "summarizePodcastChapters"
    );
    db.close();
  });

  test("triggers on-demand visual keyframes for silent screen recordings and visual-cue Owner annotations, plus supports #7 visual re-inspection on Bilibili captures", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onProbeBilibiliVideo = async (url) => {
      if (url.includes("BV1SilentDemo")) {
        return {
          url,
          videoId: "BV1SilentDemo",
          title: "无声录屏：Docker Compose 一键启动 Kokoro 与 NapCat",
          durationSeconds: 120,
          subtitlesAvailable: false,
          extractionStatus: "full"
        };
      }
      if (url.includes("BV1VisualCue")) {
        return {
          url,
          videoId: "BV1VisualCue",
          title: "高密度技术分享：白板推导 Attention Gate 配额模型",
          durationSeconds: 300,
          subtitlesAvailable: true,
          inlineSubtitlesText:
            "这期视频结合白板公式和流程图讲清为什么主动推送要和任务执行解耦，重点说明免打扰时段与每日配额控制机制。",
          extractionStatus: "full"
        };
      }
      return {
        url,
        videoId: "BV1SpeechOnlyFirst",
        title: "口播演示：SQLite 索引配置对比",
        durationSeconds: 240,
        subtitlesAvailable: true,
        inlineSubtitlesText:
          "这期口播聊聊数据库索引优化思路，具体参数我在屏幕终端里演示，大家可以对比默认分词与自定义分词方案。",
        extractionStatus: "full"
      };
    };

    externalTools.onExtractBilibiliAudio = async (url) => ({
      url,
      audioBuffer: Uint8Array.from([0x49, 0x44, 0x33]),
      fileName: "silent.mp3",
      mimeType: "audio/mpeg",
      durationSeconds: 120,
      extractionStatus: "full"
    });

    modelGateway.onTranscribeAudio = async () => ({
      text: "[纯音乐]",
      durationSeconds: 120
    });

    externalTools.onExtractBilibiliKeyframes = async (url) => {
      if (url.includes("BV1SilentDemo")) {
        return {
          url,
          extractionStatus: "full",
          frames: [
            {
              timestampSeconds: 18,
              dataUrl: "data:image/jpeg;base64,c2lsZW50MQ=="
            },
            {
              timestampSeconds: 65,
              dataUrl: "data:image/jpeg;base64,c2lsZW50Mg=="
            }
          ]
        };
      }
      if (url.includes("BV1VisualCue")) {
        return {
          url,
          extractionStatus: "full",
          frames: [
            {
              timestampSeconds: 88,
              dataUrl: "data:image/jpeg;base64,d2hpdGVib2FyZA=="
            }
          ]
        };
      }
      return {
        url,
        extractionStatus: "full",
        frames: [
          {
            timestampSeconds: 52,
            dataUrl: "data:image/jpeg;base64,c3FsaXRl"
          }
        ]
      };
    };

    modelGateway.onAnalyzeImage = async (input) => {
      if (input.timestampSeconds === 18) {
        return {
          description: "终端执行 docker compose up -d，挂载 ./data/kokoro:/app/data",
          extractedText: "docker compose up -d | ./data/kokoro:/app/data"
        };
      }
      if (input.timestampSeconds === 65) {
        return {
          description: "浏览器打开 NapCat WebUI 6099 端口扫码完成个人 QQ 登录",
          extractedText: "http://127.0.0.1:6099/webui"
        };
      }
      if (input.timestampSeconds === 88) {
        return {
          description: "白板流程图写出免打扰窗口 23:00-08:30 与每日上限 2 次",
          extractedText: "quietHours=23:00-08:30; dailyBudget=2"
        };
      }
      return {
        description: "屏幕终端展示 CREATE VIRTUAL TABLE captures_fts USING fts5(tokenize='trigram')",
        extractedText: "tokenize='trigram'"
      };
    };

    modelGateway.onDigestCapture = async (input) => {
      if (input.rawText.includes("BV1SilentDemo")) {
        const hasCompose = input.extractedContent?.includes("docker compose up -d");
        return {
          title: "无声录屏：Docker Compose 一键启动 Kokoro 与 NapCat",
          summary: hasCompose
            ? "画面实录：通过 docker compose up -d 挂载单目录数据卷，并在 6099 端口完成登录。"
            : "缺少画面信息",
          keyPoints: ["挂载 ./data/kokoro:/app/data", "6099 端口 WebUI 扫码登录"],
          tags: ["docker", "demo"]
        };
      }
      if (input.rawText.includes("BV1VisualCue")) {
        const hasBudget = input.extractedContent?.includes("dailyBudget=2");
        return {
          title: "白板推导 Attention Gate 配额模型",
          summary: hasBudget
            ? "语音与白板共同明确免打扰时段 23:00-08:30 与每日配额 2 次。"
            : "仅有语音信息",
          keyPoints: ["白板标注 quietHours=23:00-08:30", "dailyBudget=2"],
          tags: ["attention-gate"]
        };
      }
      if (input.forceVisualInspection) {
        return {
          title: "口播演示：SQLite 索引配置对比（画面复核版）",
          summary: `画面核实确认：终端命令明确采用 tokenize='trigram' 支持中文子串检索。`,
          keyPoints: ["终端代码实锤 tokenize='trigram'"],
          tags: ["sqlite", "fts5"]
        };
      }
      return {
        title: "口播演示：SQLite 索引配置对比",
        summary: "初版口播摘要：讨论默认分词与自定义分词取舍。",
        keyPoints: ["对比分词器性能"],
        tags: ["sqlite"]
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // 1. Silent screen recording (ASR returns non-speech [纯音乐]) -> triggers keyframes + analyzeImage
    await channel.emitInbound({
      messageId: "vis-silent-1",
      text: "https://www.bilibili.com/video/BV1SilentDemo 这个部署录屏挺直观的"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(externalTools.extractedKeyframeRequests).toHaveLength(1);
    expect(modelGateway.analyzeImageCalls).toHaveLength(2);
    expect(modelGateway.digestCalls[0].extractionMethod).toBe("bilibili_asr+keyframes");
    expect(modelGateway.digestCalls[0].extractMetadata?.visualFindings).toHaveLength(2);

    // 2. Visual-cue Owner annotation -> triggers keyframes + analyzeImage even with speech
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "vis-cue-1",
      text: "https://www.bilibili.com/video/BV1VisualCue 重点看下视频画面里的白板公式参数"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(externalTools.extractedKeyframeRequests).toHaveLength(2);
    expect(modelGateway.analyzeImageCalls).toHaveLength(3);
    expect(modelGateway.digestCalls[1].extractionMethod).toBe(
      "bilibili_subtitles+keyframes"
    );

    // 3. Regular talking-head video -> 0 keyframe/vision calls initially, then #7 visual re-inspection
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "vis-re-1",
      text: "https://www.bilibili.com/video/BV1SpeechOnlyFirst 听一下索引配置讨论"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(externalTools.extractedKeyframeRequests).toHaveLength(2);
    expect(modelGateway.analyzeImageCalls).toHaveLength(3);
    expect(modelGateway.digestCalls[2].extractionMethod).toBe("bilibili_subtitles");

    // Pull Digest -> #1 silent demo, #2 visual-cue, #3 speech-only
    await channel.emitInbound({
      messageId: "vis-pull",
      text: "看看"
    });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentForwardDigests[0].payload.entries[2].summary).toContain(
      "初版口播摘要"
    );

    // Owner triggers #7 visual re-inspection on #3
    await channel.emitInbound({
      messageId: "vis-reinspect",
      text: "重新按画面看下 #3"
    });
    await runtime.whenIdle();

    expect(externalTools.extractedKeyframeRequests).toHaveLength(3);
    expect(externalTools.extractedKeyframeRequests[2].url).toBe(
      "https://www.bilibili.com/video/BV1SpeechOnlyFirst"
    );
    expect(modelGateway.analyzeImageCalls).toHaveLength(4);
    expect(modelGateway.digestCalls).toHaveLength(4);
    expect(modelGateway.digestCalls[3].forceVisualInspection).toBe(true);
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("tokenize='trigram'");

    await runtime.stop();

    const db = new WorkspaceDatabase(sqlitePath);
    const reinspected = db
      .listCompletedCaptures(10)
      .find((c) => c.originalLinks[0]?.url.includes("BV1SpeechOnlyFirst"));
    expect(reinspected?.extractionMethod).toBe("bilibili_subtitles+keyframes");
    expect(reinspected?.extractMetadata?.subtitles).toContain("数据库索引优化思路");
    expect(reinspected?.extractMetadata?.visualFindings?.[0]).toContain("trigram");
    const updatedMd = readFileSync(
      path.join(dataDir, ...reinspected!.markdownPath!.split("/")),
      "utf8"
    );
    expect(updatedMd).toContain("画面核实发现");
    expect(updatedMd).toContain("tokenize='trigram'");
    db.close();
  });

  test("degrades gracefully with zero loss when Bilibili video is removed/blocked or both subtitles and ASR fail, while yielding non-Bilibili URLs to WebPageExtractor", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onProbeBilibiliVideo = async (url) => {
      if (url.includes("BV1Blocked412")) {
        return {
          url,
          extractionStatus: "limited",
          errorReason: "HTTP 412 Precondition Failed: 视频被反爬限流或已下架"
        };
      }
      return {
        url,
        videoId: "BV1BothFail",
        title: "无字幕且转写异常的技术分享",
        durationSeconds: 420,
        thumbnailUrl: "https://i0.hdslb.com/bfs/archive/both-fail-cover.jpg",
        subtitlesAvailable: false,
        extractionStatus: "full"
      };
    };

    externalTools.onExtractBilibiliAudio = async (url) => ({
      url,
      audioBuffer: Uint8Array.from([0x49, 0x44, 0x33]),
      fileName: "both-fail.mp3",
      mimeType: "audio/mpeg",
      extractionStatus: "full"
    });

    modelGateway.onTranscribeAudio = async () => {
      throw new Error("ASR service 503 unavailable");
    };

    externalTools.onFetchWebPage = async (url) => ({
      url,
      title: "补充阅读文章",
      textContent: "这是同批次里的普通网页正文内容。",
      extractionStatus: "full"
    });

    // Simulate digestCapture also failing on BV1Blocked412 to test double-failure zero-loss fallback
    const defaultDigest = modelGateway.digestCapture.bind(modelGateway);
    modelGateway.digestCapture = async (input) => {
      if (input.links.some((l) => l.url.includes("BV1Blocked412"))) {
        modelGateway.digestCalls.push(input);
        throw new Error("digest backend timeout");
      }
      return defaultDigest(input);
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // 1. Removed/rate-limited Bilibili share card + Owner annotation
    await channel.emitInbound({
      messageId: "deg-bili-share",
      text: "",
      segments: [
        {
          type: "share",
          url: "https://www.bilibili.com/video/BV1Blocked412",
          title: "被限流下架的分布式架构视频",
          summary: "卡片摘要：对比单机队列与持久化日志",
          imageUrl: "https://i0.hdslb.com/bfs/archive/blocked-cover.jpg"
        }
      ],
      attachments: [
        {
          kind: "share",
          url: "https://www.bilibili.com/video/BV1Blocked412",
          title: "被限流下架的分布式架构视频",
          metadata: {
            summary: "卡片摘要：对比单机队列与持久化日志",
            imageUrl: "https://i0.hdslb.com/bfs/archive/blocked-cover.jpg",
            app: "com.tencent.miniapp_01"
          }
        }
      ]
    });
    await channel.emitInbound({
      messageId: "deg-bili-note",
      text: "先留个档，回头换 cookie 再补看"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 2. Mixed capture: Bilibili video (subtitles unavailable + ASR 503) + normal web article
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "deg-bili-mixed",
      text: "https://www.bilibili.com/video/BV1BothFail 和 https://example.com/companion-article 一起收着"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Completely silent during ingestion
    expect(channel.sentTexts).toHaveLength(0);
    expect(channel.sentForwardDigests).toHaveLength(0);

    // WebPageExtractor MUST ONLY receive companion-article, NEVER Bilibili URLs
    expect(externalTools.fetchedUrls).toEqual([
      "https://example.com/companion-article"
    ]);
    // Blocked video must not trigger wasted audio extraction
    expect(externalTools.extractedAudioUrls).toEqual([
      "https://www.bilibili.com/video/BV1BothFail"
    ]);

    // Pull Digest -> both limited entries retained with full provenance
    await channel.emitInbound({
      messageId: "deg-bili-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries).toHaveLength(2);

    expect(digest.entries[0]).toMatchObject({
      index: 1,
      title: "被限流下架的分布式架构视频",
      originalLinks: ["https://www.bilibili.com/video/BV1Blocked412"],
      rawAnnotations: ["先留个档，回头换 cookie 再补看"],
      extractionQuality: "limited"
    });
    expect(digest.entries[0].extractionError).toContain("412");
    expect(digest.renderedText).toContain("提取受限");
    expect(digest.renderedText).toContain("先留个档，回头换 cookie 再补看");

    expect(digest.entries[1]).toMatchObject({
      index: 2,
      originalLinks: [
        "https://www.bilibili.com/video/BV1BothFail",
        "https://example.com/companion-article"
      ],
      extractionQuality: "limited"
    });
    expect(digest.entries[1].extractionError).toContain("503");

    const mdFiles = listCaptureMarkdownFiles(dataDir);
    expect(mdFiles).toHaveLength(2);
    const mdContents = mdFiles.map((filePath) => readFileSync(filePath, "utf8"));
    const blockedMd = mdContents.find((c) => c.includes("BV1Blocked412"));
    const bothFailMd = mdContents.find((c) => c.includes("BV1BothFail"));
    expect(blockedMd).toBeDefined();
    expect(blockedMd).toContain("extraction_quality: limited");
    expect(blockedMd).toContain("extraction_method: bilibili_limited");
    expect(blockedMd).toContain("https://i0.hdslb.com/bfs/archive/blocked-cover.jpg");
    expect(blockedMd).toContain("先留个档，回头换 cookie 再补看");
    expect(bothFailMd).toBeDefined();
    expect(bothFailMd).toContain("extraction_quality: limited");
    expect(bothFailMd).toContain("https://i0.hdslb.com/bfs/archive/both-fail-cover.jpg");

    await runtime.stop();

    const db = new WorkspaceDatabase(sqlitePath);
    const completed = db.listCompletedCaptures(10);
    expect(completed.every((c) => c.extractionMethod?.includes("bilibili_limited"))).toBe(true);
    db.close();
  });

  test("falls back to chunked Map-Reduce over digestCapture for > 20 min podcast when summarizePodcastChapters is unavailable", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onProbeBilibiliVideo = async (url) => ({
      url,
      videoId: "BV1LongFallback",
      title: "超长访谈：无专用播客接口时的分段 Map-Reduce 降级",
      durationSeconds: 1800,
      subtitlesAvailable: true,
      subtitleCues: [
        { startSeconds: 10, text: `${"第一段讨论本地运行时生命周期与停机排空机制。".repeat(160)}` },
        { startSeconds: 950, text: `${"第二段讨论 SQLite WAL 检查点与备份恢复验证。".repeat(160)}` }
      ],
      inlineSubtitlesText: [
        `${"第一段讨论本地运行时生命周期与停机排空机制。".repeat(160)}`,
        `${"第二段讨论 SQLite WAL 检查点与备份恢复验证。".repeat(160)}`
      ].join("\n"),
      extractionStatus: "full"
    });

    modelGateway.onDigestCapture = async (input) => {
      if (input.extractionMethod === "bilibili_chapters_map") {
        return {
          title: `Chunk ${input.extractMetadata?.chunkIndex}`,
          summary: `分段提炼(${input.extractMetadata?.chunkIndex})`,
          keyPoints: [`分段要点 ${input.extractMetadata?.chunkIndex}`],
          tags: ["podcast"]
        };
      }
      return {
        title: "超长访谈：本地运行时与 WAL 备份",
        summary: "汇总各分段核心结论，覆盖生命周期与持久化恢复。",
        keyPoints: ["[00:10] 本地运行时停机排空", "[15:50] SQLite WAL 检查点恢复"],
        tags: ["podcast", "sqlite"]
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
      messageId: "pod-fb-1",
      text: "https://www.bilibili.com/video/BV1LongFallback 30分钟访谈"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Map calls (>= 2) + final Reduce digestCapture call
    expect(modelGateway.digestCalls.length).toBeGreaterThanOrEqual(3);
    const finalCall = modelGateway.digestCalls.at(-1)!;
    expect(finalCall.extractionMethod).toBe("bilibili_chapters");
    expect(finalCall.extractMetadata?.chapters?.length).toBeGreaterThanOrEqual(2);

    await channel.emitInbound({ messageId: "pod-fb-pull", text: "看看" });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    await expect.poll(() =>
      channel.sentForwardDigests[0].payload.entries[0].chapters?.length
    ).toBeGreaterThanOrEqual(2);

    await runtime.stop();
  });

  test("skips extractBilibiliAudio when cloud ASR is unconfigured and degrades cleanly with limited guidance", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onProbeBilibiliVideo = async (url) => ({
      url,
      videoId: "BV1NoAsrCfg",
      title: "需要登录后才能拉 AI 字幕的科普视频",
      durationSeconds: 360,
      subtitlesAvailable: false,
      coverImageUrl: "https://i0.hdslb.com/bfs/archive/no-asr-cover.jpg",
      topComments: [{ author: "热心评论", text: "UP 主这里讲得挺直白" }],
      extractionStatus: "full"
    });
    externalTools.onExtractBilibiliAudio = async () => {
      throw new Error("extractBilibiliAudio must not run when cloud ASR is unconfigured");
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();
    await channel.emitInbound({
      messageId: "bili-no-asr-1",
      text: "https://b23.tv/noAsrCfg 没开 ASR 先用标题评论摘要"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(externalTools.extractedAudioUrls).toHaveLength(0);

    await channel.emitInbound({ messageId: "bili-no-asr-pull", text: "看看" });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const entry = channel.sentForwardDigests[0].payload.entries[0];
    expect(entry.extractionQuality).toBe("limited");
    expect(entry.extractionError).toContain("未配置云端语音转写 (ASR)");
    expect(entry.rawAnnotations).toContain("https://b23.tv/noAsrCfg 没开 ASR 先用标题评论摘要");

    await runtime.stop();
  });
});

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  isBilibiliVideoUrl,
  parseSubtitleContent,
  parseYtdlpBilibiliJson,
  selectBestSubtitleTrack
} from "../../src/adapters/bilibili/ytdlp-parser.js";
import {
  createYtdlpExternalTools,
  type CommandInvocation
} from "../../src/adapters/bilibili/ytdlp-tools.js";
import { OpenAIModelGateway } from "../../src/adapters/openai/openai-model-gateway.js";

describe("yt-dlp / Bilibili parser contract", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });
  test("matches supported Bilibili video URLs and rejects unrelated or non-video URLs", () => {
    expect(isBilibiliVideoUrl("https://www.bilibili.com/video/BV1xx411c7mD")).toBe(true);
    expect(
      isBilibiliVideoUrl("https://m.bilibili.com/video/BV1Ab4y1K7zQ/?p=2&spm_id_from=333.999")
    ).toBe(true);
    expect(isBilibiliVideoUrl("https://bilibili.com/video/av170001")).toBe(true);
    expect(isBilibiliVideoUrl("https://b23.tv/abc123XYZ")).toBe(true);
    expect(isBilibiliVideoUrl("http://b23.tv/BV1xx411c7mD")).toBe(true);

    expect(isBilibiliVideoUrl("https://www.bilibili.com/")).toBe(false);
    expect(isBilibiliVideoUrl("https://www.bilibili.com/read/cv123456")).toBe(false);
    expect(isBilibiliVideoUrl("https://b23.tv/")).toBe(false);
    expect(
      isBilibiliVideoUrl("https://example.com/redirect?target=https://www.bilibili.com/video/BV1xx411c7mD")
    ).toBe(false);
    expect(isBilibiliVideoUrl("not-a-url")).toBe(false);
  });

  test("parses desensitized yt-dlp --dump-single-json output including metadata, ai-zh subtitles, and comments with optional like_count", () => {
    const rawSnapshot = JSON.stringify({
      id: "BV1KokoroDemo",
      webpage_url: "https://www.bilibili.com/video/BV1KokoroDemo",
      title: "单机 SQLite + TypeScript 构建个人 Agent 核心",
      description: "聊一聊为什么本地个人工具不需要复杂微服务与多栏目看板。",
      duration: 542.6,
      tags: ["TypeScript", "SQLite", "Agent", ""],
      uploader: "架构茶馆",
      uploader_id: "1008601",
      thumbnail: "https://i0.hdslb.com/bfs/archive/demo-cover.jpg",
      view_count: 18420,
      like_count: 1420,
      subtitles: {
        danmaku: [
          {
            ext: "xml",
            url: "https://comment.bilibili.com/999888.xml"
          }
        ],
        "ai-zh": [
          {
            ext: "srt",
            url: "https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/demo.json",
            data: [
              "1",
              "00:00:01,200 --> 00:00:04,500",
              "大家好，今天聊聊为什么个人 Agent 适合用单机 SQLite。",
              "",
              "2",
              "00:00:05,000 --> 00:00:09,800",
              "第一点是 WAL 模式配合 FTS5 trigram，零运维就能跑全文检索。",
              ""
            ].join("\n")
          }
        ]
      },
      automatic_captions: {
        "ai-en": [
          {
            ext: "vtt",
            url: "https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/demo-en.vtt"
          }
        ]
      },
      comments: [
        {
          id: "1001",
          text: "讲得很透彻，单目录备份比多容器好维护太多",
          author: "路人甲",
          author_id: "20001",
          timestamp: 1718000100,
          parent: "root"
          // Intentionally omit like_count per yt_dlp/extractor/bilibili.py behavior
        },
        {
          id: "1002",
          text: "实测 00:05 提到的 FTS5 trigram 对中文短词也很稳",
          author: "SQLite老用户",
          author_id: "20002",
          timestamp: 1718000200,
          parent: "root",
          like_count: 86
        },
        {
          id: "1003",
          text: "   ",
          author: "空评论",
          parent: "root"
        }
      ]
    });

    const parsed = parseYtdlpBilibiliJson(
      rawSnapshot,
      "https://www.bilibili.com/video/BV1KokoroDemo"
    );

    expect(parsed.extractionStatus).toBe("full");
    expect(parsed.videoId).toBe("BV1KokoroDemo");
    expect(parsed.title).toBe("单机 SQLite + TypeScript 构建个人 Agent 核心");
    expect(parsed.durationSeconds).toBeCloseTo(542.6, 1);
    expect(parsed.tags).toEqual(["TypeScript", "SQLite", "Agent"]);
    expect(parsed.uploader).toBe("架构茶馆");
    expect(parsed.thumbnailUrl).toBe("https://i0.hdslb.com/bfs/archive/demo-cover.jpg");
    expect(parsed.subtitlesAvailable).toBe(true);
    expect(parsed.subtitleLanguage).toBe("ai-zh");
    expect(parsed.inlineSubtitlesText).toContain("单机 SQLite");
    expect(parsed.inlineSubtitlesText).toContain("FTS5 trigram");
    expect(parsed.subtitleCues).toHaveLength(2);
    expect(parsed.subtitleCues?.[0]).toEqual({
      startSeconds: 1.2,
      endSeconds: 4.5,
      text: "大家好，今天聊聊为什么个人 Agent 适合用单机 SQLite。"
    });

    // Danmaku XML track is excluded from speech subtitle tracks
    expect(parsed.subtitleTracks?.some((t) => t.lang === "danmaku")).toBe(false);
    expect(parsed.subtitleTracks?.map((t) => t.lang)).toEqual(["ai-zh", "ai-en"]);

    // Comments gracefully handle missing like_count and prioritize higher like_count first
    expect(parsed.topComments).toHaveLength(2);
    expect(parsed.topComments?.[0]).toMatchObject({
      author: "SQLite老用户",
      likeCount: 86
    });
    expect(parsed.topComments?.[1]).toMatchObject({
      author: "路人甲",
      text: "讲得很透彻，单目录备份比多容器好维护太多"
    });
    expect(parsed.topComments?.[1].likeCount).toBeUndefined();
  });

  test("selects official zh subtitle over ai-zh over en, and parses json3, vtt, srt, and native bilibili json subtitles", () => {
    const selected = selectBestSubtitleTrack([
      { lang: "danmaku", ext: "xml", url: "https://comment.bilibili.com/1.xml" },
      { lang: "ai-en", ext: "srt", url: "https://example.com/ai-en.srt", isAuto: true },
      { lang: "ai-zh", ext: "srt", url: "https://example.com/ai-zh.srt", isAuto: true },
      { lang: "zh-CN", ext: "json3", url: "https://example.com/zh-cn.json3", isAuto: false }
    ]);
    expect(selected?.lang).toBe("zh-CN");

    const json3Parsed = parseSubtitleContent(
      JSON.stringify({
        events: [
          {
            tStartMs: 12000,
            dDurationMs: 3500,
            segs: [{ utf8: "先看测试边界，" }, { utf8: "再写实现。" }]
          },
          {
            tStartMs: 75000,
            dDurationMs: 2500,
            segs: [{ utf8: "不要为了 Mock 改架构。" }]
          }
        ]
      }),
      "json3"
    );
    expect(json3Parsed.cues).toEqual([
      { startSeconds: 12, endSeconds: 15.5, text: "先看测试边界，再写实现。" },
      { startSeconds: 75, endSeconds: 77.5, text: "不要为了 Mock 改架构。" }
    ]);
    expect(json3Parsed.text).toContain("先看测试边界，再写实现。");

    const vttParsed = parseSubtitleContent(
      [
        "WEBVTT",
        "Kind: captions",
        "Language: zh-CN",
        "",
        "00:00:02.000 --> 00:00:05.000 align:start position:0%",
        "<c>欢迎收听</c> 长播客",
        "",
        "00:00:05.000 --> 00:00:08.500",
        "欢迎收听 长播客",
        "",
        "01:02:03.250 --> 01:02:06.000",
        "一小时后的总结段落"
      ].join("\n"),
      "vtt"
    );
    expect(vttParsed.cues).toHaveLength(2);
    expect(vttParsed.cues[1]).toEqual({
      startSeconds: 3723.25,
      endSeconds: 3726,
      text: "一小时后的总结段落"
    });
    expect(vttParsed.text).toBe("欢迎收听 长播客\n一小时后的总结段落");

    const biliNativeParsed = parseSubtitleContent(
      JSON.stringify({
        body: [
          { from: 0.5, to: 2.3, content: "原生 B 站 JSON 字幕第一句" },
          { from: 2.5, to: 5.0, content: "第二句" }
        ]
      }),
      "json"
    );
    expect(biliNativeParsed.cues).toEqual([
      { startSeconds: 0.5, endSeconds: 2.3, text: "原生 B 站 JSON 字幕第一句" },
      { startSeconds: 2.5, endSeconds: 5.0, text: "第二句" }
    ]);
  });

  test("ytdlp-tools probes metadata with cookies, resolves URL-backed subtitles, extracts audio & keyframes, and cleans up temp files", async () => {
    const invocations: CommandInvocation[] = [];
    const fetchedUrls: string[] = [];

    const tools = createYtdlpExternalTools({
      ytdlpPath: "/usr/local/bin/yt-dlp",
      ffmpegPath: "/usr/local/bin/ffmpeg",
      cookiesFile: "/tmp/bili-cookies.txt",
      timeoutMs: 15_000,
      execCommand: async (command, args, options) => {
        invocations.push({ command, args, timeoutMs: options?.timeoutMs });

        if (args.includes("--dump-single-json")) {
          if (args.at(-1)?.includes("BVblocked")) {
            throw new Error("HTTP Error 412: Precondition Failed");
          }
          return {
            stdout: JSON.stringify({
              id: "BV1RemoteSub",
              title: "远程字幕测试视频",
              duration: 180,
              uploader: "测试UP",
              thumbnail: "https://i0.hdslb.com/cover.jpg",
              tags: ["kokoro"],
              subtitles: {
                "ai-zh": [
                  {
                    ext: "json3",
                    url: "https://aisubtitle.hdslb.com/remote-sub.json3"
                  }
                ]
              },
              comments: [{ text: "高赞评论补充纠偏", author: "读者", like_count: 15 }]
            }),
            stderr: ""
          };
        }

        if (args.includes("--extract-audio")) {
          const outIdx = args.indexOf("-o");
          const template = outIdx >= 0 ? args[outIdx + 1] : "";
          const outDir = path.dirname(template);
          mkdirSync(outDir, { recursive: true });
          writeFileSync(path.join(outDir, "BV1NoSub.mp3"), Buffer.from("ID3-fake-mp3"));
          return { stdout: "", stderr: "" };
        }

        if (command === "/usr/local/bin/yt-dlp") {
          const outIdx = args.indexOf("-o");
          const template = outIdx >= 0 ? args[outIdx + 1] : "";
          const outDir = path.dirname(template);
          mkdirSync(outDir, { recursive: true });
          writeFileSync(path.join(outDir, "video.mp4"), Buffer.from("fake-mp4"));
          return { stdout: "", stderr: "" };
        }

        if (command === "/usr/local/bin/ffmpeg") {
          const framePath = args.at(-1)!;
          mkdirSync(path.dirname(framePath), { recursive: true });
          writeFileSync(framePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          return { stdout: "", stderr: "" };
        }

        throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
      },
      fetch: async (input) => {
        const url = String(input);
        fetchedUrls.push(url);
        return new Response(
          JSON.stringify({
            events: [
              { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: "这是远程拉取的 json3 字幕" }] }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    // 1. Probe with cookies and timeout
    const probe = await tools.probeBilibiliVideo!("https://www.bilibili.com/video/BV1RemoteSub");
    expect(probe?.extractionStatus).toBe("full");
    expect(probe?.title).toBe("远程字幕测试视频");
    expect(invocations[0]).toMatchObject({
      command: "/usr/local/bin/yt-dlp",
      timeoutMs: 15_000
    });
    expect(invocations[0].args).toContain("--cookies");
    expect(invocations[0].args).toContain("/tmp/bili-cookies.txt");
    expect(invocations[0].args).toContain("--write-comments");
    expect(invocations[0].args).toContain("all,-danmaku");

    // 2. Fetch URL-backed subtitle track
    const subs = await tools.fetchBilibiliSubtitles!("https://www.bilibili.com/video/BV1RemoteSub", {
      probe
    });
    expect(fetchedUrls).toEqual(["https://aisubtitle.hdslb.com/remote-sub.json3"]);
    expect(subs?.extractionStatus).toBe("full");
    expect(subs?.language).toBe("ai-zh");
    expect(subs?.text).toContain("这是远程拉取的 json3 字幕");

    // 3. Blocked probe degrades to limited cleanly
    const blocked = await tools.probeBilibiliVideo!("https://www.bilibili.com/video/BVblocked");
    expect(blocked?.extractionStatus).toBe("limited");
    expect(blocked?.errorReason).toContain("412");

    // 4. Audio extraction creates temp file and cleanup removes it
    const audio = await tools.extractBilibiliAudio!("https://www.bilibili.com/video/BV1NoSub");
    expect(audio?.extractionStatus).toBe("full");
    expect(audio?.filePath).toBeTruthy();
    expect(existsSync(audio!.filePath!)).toBe(true);
    await audio?.cleanup?.();
    expect(existsSync(audio!.filePath!)).toBe(false);

    // 5. Keyframe extraction runs yt-dlp + ffmpeg and returns dataUrl frames without leaking temp files
    const keyframes = await tools.extractBilibiliKeyframes!(
      "https://www.bilibili.com/video/BV1RemoteSub",
      { maxFrames: 2, durationSeconds: 180 }
    );
    expect(keyframes?.extractionStatus).toBe("full");
    expect(keyframes?.frames).toHaveLength(2);
    expect(keyframes?.frames[0].dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(keyframes?.frames[0].timestampSeconds).toBe(60);
    expect(keyframes?.frames[1].timestampSeconds).toBe(120);
  });

  test("OpenAIModelGateway.transcribeAudio sends multipart/form-data to optional asr tier and computes duration fallback TokenUsage", async () => {
    const asrRequests: Array<{
      method: string;
      url: string;
      authorization?: string;
      contentType?: string;
      rawBody: string;
    }> = [];

    let failAsr = false;
    const asrServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      asrRequests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        rawBody
      });

      if (failAsr) {
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "asr backend error" }));
        return;
      }

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          task: "transcribe",
          language: "chinese",
          duration: 42.5,
          text: "这段 B 站视频没有内置字幕，通过云端 ASR 转写。",
          segments: [
            { id: 0, seek: 0, start: 0.0, end: 4.2, text: "这段 B 站视频没有内置字幕，" },
            { id: 1, seek: 420, start: 4.2, end: 9.5, text: "通过云端 ASR 转写。" }
          ]
        })
      );
    });

    await new Promise<void>((resolve) => asrServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => asrServer.close(() => resolve())));
    const addr = asrServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected ASR server address");
    }

    const gateway = new OpenAIModelGateway({
      router: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "r-key", model: "gpt-4o-mini" },
      main: { baseUrl: "http://127.0.0.1:2/v1", apiKey: "m-key", model: "gpt-4o" },
      asr: {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: "asr-secret-key",
        model: "whisper-1"
      }
    });

    const result = await gateway.transcribeAudio!({
      captureId: "cap_asr_1",
      audioBuffer: Uint8Array.from([0x49, 0x44, 0x33, 0x03]),
      fileName: "BV1noSub.mp3",
      mimeType: "audio/mpeg",
      language: "zh"
    });

    expect(asrRequests).toHaveLength(1);
    expect(asrRequests[0].method).toBe("POST");
    expect(asrRequests[0].url).toBe("/v1/audio/transcriptions");
    expect(asrRequests[0].authorization).toBe("Bearer asr-secret-key");
    expect(asrRequests[0].contentType).toContain("multipart/form-data; boundary=");
    expect(asrRequests[0].rawBody).toContain('name="model"');
    expect(asrRequests[0].rawBody).toContain("whisper-1");
    expect(asrRequests[0].rawBody).toContain('name="file"; filename="BV1noSub.mp3"');
    expect(asrRequests[0].rawBody).toContain('name="language"');
    expect(asrRequests[0].rawBody).toContain("zh");

    expect(result.data).toEqual({
      text: "这段 B 站视频没有内置字幕，通过云端 ASR 转写。",
      language: "chinese",
      durationSeconds: 42.5,
      segments: [
        { startSeconds: 0, endSeconds: 4.2, text: "这段 B 站视频没有内置字幕，" },
        { startSeconds: 4.2, endSeconds: 9.5, text: "通过云端 ASR 转写。" }
      ]
    });
    expect(result.usage.model).toBe("whisper-1");
    expect(result.usage.totalTokens).toBeGreaterThan(0);

    failAsr = true;
    await expect(
      gateway.transcribeAudio!({
        audioBuffer: Uint8Array.from([1, 2, 3]),
        fileName: "fail.mp3"
      })
    ).rejects.toThrow(/502/);

    const gatewayWithoutAsr = new OpenAIModelGateway({
      router: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "r-key", model: "gpt-4o-mini" },
      main: { baseUrl: "http://127.0.0.1:2/v1", apiKey: "m-key", model: "gpt-4o" }
    });
    expect(gatewayWithoutAsr.transcribeAudio).toBeUndefined();
  });

  test("OpenAIModelGateway.summarizePodcastChapters executes Map-Reduce over main tier for > 20 min podcasts and aggregates TokenUsage", async () => {
    const mainBodies: Array<Record<string, unknown>> = [];
    let callIndex = 0;

    const mainServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      mainBodies.push(parsed);
      callIndex += 1;

      const messages = parsed.messages as Array<{ role: string; content: string }>;
      const isReduce = messages[0]?.content.includes("Reduce");

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      if (!isReduce) {
        res.end(
          JSON.stringify({
            model: "main-podcast-model",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    chapters: [
                      {
                        title: `分段 ${callIndex}`,
                        startTime: callIndex === 1 ? "00:00" : "22:15",
                        summary: `第 ${callIndex} 段核心讨论`
                      }
                    ],
                    keyPoints: [`第 ${callIndex} 段要点`]
                  })
                }
              }
            ],
            usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 }
          })
        );
        return;
      }

      res.end(
        JSON.stringify({
          model: "main-podcast-model",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  title: "分布式系统长播客拆解",
                  summary: "完整拆解共识算法与工程落地权衡。",
                  worthWatching: "值得精听（贴合分布式系统方向）",
                  chapters: [
                    {
                      title: "分段 1：Raft 基础与选主超时",
                      startTime: "00:00",
                      summary: "介绍随机化 election timeout"
                    },
                    {
                      title: "分段 2：日志压缩与快照传输",
                      startTime: "22:15",
                      summary: "讨论 InstallSnapshot 流的背压控制"
                    }
                  ],
                  keyPoints: [
                    "[00:00] 随机化 election timeout 避免活锁",
                    "[22:15] InstallSnapshot 需配合磁盘 I/O 限流"
                  ],
                  tags: ["distributed-systems", "podcast"]
                })
              }
            }
          ],
          usage: { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 }
        })
      );
    });

    await new Promise<void>((resolve) => mainServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => mainServer.close(() => resolve())));
    const addr = mainServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected main server address");
    }

    const gateway = new OpenAIModelGateway({
      router: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "r-key", model: "gpt-4o-mini" },
      main: {
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: "main-key",
        model: "gpt-4o"
      }
    });

    const longTranscript = [
      `[00:00] ${"讨论 Raft 选主超时和网络分区下的脑裂预防。".repeat(120)}`,
      `[22:15] ${"深入对比日志压缩与状态机快照的增量同步机制。".repeat(120)}`
    ].join("\n");

    const result = await gateway.summarizePodcastChapters({
      captureId: "cap_podcast_1",
      title: "分布式系统深谈",
      durationSeconds: 2600,
      transcript: longTranscript,
      maxChunkChars: 2500
    });

    // At least 2 map calls + 1 reduce call
    expect(mainBodies.length).toBeGreaterThanOrEqual(3);
    expect(result.data.chapters).toEqual([
      {
        title: "分段 1：Raft 基础与选主超时",
        startTime: "00:00",
        summary: "介绍随机化 election timeout"
      },
      {
        title: "分段 2：日志压缩与快照传输",
        startTime: "22:15",
        summary: "讨论 InstallSnapshot 流的背压控制"
      }
    ]);
    expect(result.data.worthWatching).toContain("值得精听");
    // Aggregated usage across Map + Reduce calls
    expect(result.usage.totalTokens).toBeGreaterThanOrEqual(250 * 2 + 380);
    expect(result.usage.model).toBe("main-podcast-model");
  });

  test("YtdlpBilibiliTools keeps audio and keyframe temp directories strictly inside configured tempDir and cleans them up", async () => {
    const customTempRoot = mkdtempSync(path.join(tmpdir(), "kokoro-ytdlp-data-tmp-"));
    cleanups.push(async () => {
      rmSync(customTempRoot, { recursive: true, force: true });
    });

    const outputTemplates: string[] = [];
    const ytdlpInvocations: string[][] = [];
    const tools = createYtdlpExternalTools({
      ytdlpPath: "/usr/local/bin/yt-dlp",
      ffmpegPath: "/usr/local/bin/ffmpeg",
      tempDir: customTempRoot,
      execCommand: async (command, args) => {
        if (command === "/usr/local/bin/yt-dlp") {
          ytdlpInvocations.push(args);
        }
        if (args.includes("--extract-audio")) {
          const outIdx = args.indexOf("-o");
          const template = args[outIdx + 1];
          outputTemplates.push(template);
          const outDir = path.dirname(template);
          mkdirSync(outDir, { recursive: true });
          writeFileSync(path.join(outDir, "BV1Temp.mp3"), Buffer.from("ID3"));
          return { stdout: "", stderr: "" };
        }
        if (command === "/usr/local/bin/yt-dlp") {
          const outIdx = args.indexOf("-o");
          const template = args[outIdx + 1];
          outputTemplates.push(template);
          const outDir = path.dirname(template);
          mkdirSync(outDir, { recursive: true });
          writeFileSync(path.join(outDir, "video.mp4"), Buffer.from("mp4"));
          return { stdout: "", stderr: "" };
        }
        if (command === "/usr/local/bin/ffmpeg") {
          const framePath = args.at(-1)!;
          mkdirSync(path.dirname(framePath), { recursive: true });
          writeFileSync(framePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected command: ${command}`);
      }
    });

    const audio = await tools.extractBilibiliAudio!("https://www.bilibili.com/video/BV1Temp");
    expect(audio?.extractionStatus).toBe("full");
    expect(path.dirname(path.dirname(audio!.filePath!))).toBe(customTempRoot);
    expect(existsSync(audio!.filePath!)).toBe(true);
    await audio?.cleanup?.();
    expect(readdirSync(customTempRoot)).toEqual([]);

    const keyframes = await tools.extractBilibiliKeyframes!(
      "https://www.bilibili.com/video/BV1Temp",
      { maxFrames: 1, durationSeconds: 30 }
    );
    expect(keyframes?.extractionStatus).toBe("full");
    expect(outputTemplates.every((tpl) => tpl.startsWith(customTempRoot))).toBe(true);
    expect(ytdlpInvocations.length).toBeGreaterThanOrEqual(2);
    expect(ytdlpInvocations.every((args) => args.includes("--no-cache-dir"))).toBe(true);
    expect(readdirSync(customTempRoot)).toEqual([]);
  });
});

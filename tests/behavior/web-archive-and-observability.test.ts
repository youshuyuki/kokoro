import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import type {
  ArchiveSearchResponse,
  CaptureDetailDto,
  ObservabilityResponse,
  ProfileResponse,
  TaskWithStepsDto
} from "../../src/web/types.js";
import {
  createDeferred,
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  flushMicrotasks,
  VirtualClock
} from "../helpers/fakes.js";

describe("Kokoro read-only Web Archive & Observability Console behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];
  const preStopCleanups: Array<() => void> = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-web-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function registerRuntime(runtime: KokoroRuntime): KokoroRuntime {
    activeRuntimes.push(runtime);
    return runtime;
  }

  afterEach(async () => {
    for (const fn of preStopCleanups.splice(0)) {
      fn();
    }
    for (const runtime of activeRuntimes.splice(0)) {
      await runtime.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves chronological archive timeline merging completed, limited, in-progress Captures and completed deep research tasks", async () => {
    const dataDir = createTempDataDir();
    // 2026-12-08 10:00:00 UTC+8 (outside quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const inProgressGate = createDeferred<{
      url: string;
      title?: string;
      textContent?: string;
      extractionStatus: "full" | "limited";
    } | undefined>();
    preStopCleanups.push(() => inProgressGate.resolve(undefined));

    externalTools.onFetchWebPage = async (url) => {
      if (url === "https://example.com/ok-article") {
        return {
          url,
          title: "SQLite WAL Deep Dive",
          textContent: "WAL mode enables concurrent readers alongside a single writer.",
          extractionStatus: "full"
        };
      }
      if (url === "https://example.com/blocked-article") {
        throw new Error("403 Anti-bot challenge");
      }
      if (url === "https://example.com/slow-article") {
        return inProgressGate.promise;
      }
      return undefined;
    };

    externalTools.onWebSearch = async () => [
      {
        title: "DuckDB Zero-Copy Benchmark",
        url: "https://example.com/duckdb-bench",
        snippet: "Analytical queries over Parquet run 12x faster."
      }
    ];

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "call_1",
              toolName: "web_search",
              args: { query: "DuckDB Parquet benchmark" }
            }
          ]
        };
      }
      return {
        action: "finish",
        summary: "DuckDB 对 Parquet 分析查询性能优异，适合本地 OLAP。",
        keyFindings: ["列式扫描吞吐提升 12 倍"],
        sources: [
          {
            title: "DuckDB Zero-Copy Benchmark",
            url: "https://example.com/duckdb-bench"
          }
        ]
      };
    };

    modelGateway.onSynthesizeResearch = async (input) => ({
      title: "DuckDB 调研结论",
      summary: "DuckDB 对 Parquet 分析查询性能优异，适合本地 OLAP。",
      keyFindings: ["列式扫描吞吐提升 12 倍"],
      gaps: [],
      sources: [
        {
          title: "DuckDB Zero-Copy Benchmark",
          url: "https://example.com/duckdb-bench"
        }
      ],
      highSignal: false,
      requiresOwnerDecision: false
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          web: { enabled: true, host: "127.0.0.1", port: 0 }
        }
      )
    );

    await runtime.start();
    const webAddress = runtime.getWebAddress();
    expect(webAddress).toBeDefined();
    expect(webAddress!.host).toBe("127.0.0.1");
    expect(webAddress!.port).toBeGreaterThan(0);
    expect(webAddress!.url).toBe(`http://127.0.0.1:${webAddress!.port}`);

    // 1. Completed full Capture at T+0
    await channel.emitInbound({
      messageId: "m-ok",
      text: "https://example.com/ok-article 看看 WAL 并发机制"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 2. Completed limited Capture at T+10min
    await clock.advanceByAsync(10 * 60_000);
    await channel.emitInbound({
      messageId: "m-limited",
      segments: [
        {
          type: "share",
          url: "https://example.com/blocked-article",
          title: "Restricted Engineering Post",
          summary: "Protected post card summary"
        },
        { type: "text", text: "防爬先存一下原链" }
      ],
      text: "https://example.com/blocked-article 防爬先存一下原链"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 3. Completed deep_research Task at T+20min
    await clock.advanceByAsync(10 * 60_000);
    await channel.emitInbound({
      messageId: "m-research",
      text: "帮我调研一下 DuckDB 在本地 OLAP 的表现"
    });
    await runtime.whenIdle();

    // 4. In-progress Capture at T+30min (stays digesting while HTTP query runs)
    await clock.advanceByAsync(10 * 60_000);
    await channel.emitInbound({
      messageId: "m-slow",
      text: "https://example.com/slow-article 正在后台抓取中"
    });
    await clock.advanceByAsync(30_000);
    await flushMicrotasks();

    const archiveRes = await fetch(`${webAddress!.url}/api/archive`);
    expect(archiveRes.status).toBe(200);
    const archiveBody = (await archiveRes.json()) as ArchiveSearchResponse;

    expect(archiveBody.query).toBe("");
    expect(archiveBody.total).toBe(4);
    expect(archiveBody.items).toHaveLength(4);

    // Chronological newest-first: in-progress capture -> research task -> limited capture -> full capture
    expect(archiveBody.items[0]).toMatchObject({
      entryKind: "capture",
      digestionStatus: "digesting",
      originalLinks: [{ url: "https://example.com/slow-article" }],
      rawAnnotations: ["https://example.com/slow-article 正在后台抓取中"]
    });
    expect(archiveBody.items[1]).toMatchObject({
      entryKind: "research_task",
      title: "DuckDB 调研结论",
      taskStatus: "completed",
      originalLinks: [
        {
          url: "https://example.com/duckdb-bench",
          title: "DuckDB Zero-Copy Benchmark"
        }
      ],
      keyPoints: ["列式扫描吞吐提升 12 倍"]
    });
    expect(archiveBody.items[2]).toMatchObject({
      entryKind: "capture",
      digestionStatus: "completed",
      extractionQuality: "limited",
      originalLinks: [
        {
          url: "https://example.com/blocked-article",
          title: "Restricted Engineering Post"
        }
      ],
      rawAnnotations: ["https://example.com/blocked-article 防爬先存一下原链"]
    });
    expect(archiveBody.items[2].extractionError).toContain("403 Anti-bot challenge");
    expect(archiveBody.items[3]).toMatchObject({
      entryKind: "capture",
      digestionStatus: "completed",
      extractionQuality: "full",
      extractionMethod: "web_page",
      originalLinks: [{ url: "https://example.com/ok-article" }]
    });

    // Missing capture returns 404
    const missingCaptureRes = await fetch(
      `${webAddress!.url}/api/captures/cap_nonexistent`
    );
    expect(missingCaptureRes.status).toBe(404);

    // Finish in-progress capture cleanly before stopping
    inProgressGate.resolve({
      url: "https://example.com/slow-article",
      title: "Slow Article Loaded",
      textContent: "Finished loading content.",
      extractionStatus: "full"
    });
    await runtime.whenIdle();
    await runtime.stop();

    // Server closed cleanly after stop()
    expect(runtime.getWebAddress()).toBeUndefined();
    await expect(fetch(`${webAddress!.url}/api/archive`)).rejects.toThrow();
  });

  test("performs hybrid FTS5 + semantic archive search across Captures and research tasks, and exposes full Capture pipeline details", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onFetchWebPage = async (url) => {
      if (url === "https://example.com/wasm-gc") {
        return {
          url,
          title: "WebAssembly GC Proposal Overview",
          textContent: "WasmGC lets managed languages like Kotlin and Dart compile smaller binaries.",
          extractionStatus: "full"
        };
      }
      if (url === "https://example.com/plant-care") {
        return {
          url,
          title: "Indoor Plant Watering Guide",
          textContent: "Water pothos only when the top two inches of soil feel dry.",
          extractionStatus: "full"
        };
      }
      if (url === "https://example.com/broken-wasm") {
        throw new Error("502 Bad Gateway from origin");
      }
      return undefined;
    };

    externalTools.onWebSearch = async () => [
      {
        title: "Cloudflare Workers WasmGC Support",
        url: "https://example.com/cf-wasm-gc",
        snippet: "V8 isolate runtime supports WebAssembly GC instructions."
      }
    ];

    modelGateway.onDigestCapture = async (input) => {
      if (input.rawText.includes("wasm-gc")) {
        return {
          title: "WebAssembly GC 提案概览",
          summary: "WasmGC 允许托管语言编译出体积更小的 WebAssembly 模块。",
          keyPoints: ["Kotlin 与 Dart 可复用浏览器 GC", "显著减小运行时体积"],
          tags: ["WebAssembly", "WasmGC"]
        };
      }
      if (input.rawText.includes("浏览器已经默认开启")) {
        return {
          title: "WebAssembly GC 浏览器落地进展",
          summary: "主流浏览器引擎均已默认开启 WebAssembly GC 支持。",
          keyPoints: ["Chrome 与 Firefox 均已稳定启用 WasmGC"],
          tags: ["WebAssembly", "WasmGC"]
        };
      }
      if (input.rawText.includes("broken-wasm")) {
        return {
          title: "受限的 WasmGC 笔记",
          summary: "提取受限，仅保留原链与批注。",
          keyPoints: ["原链保留"],
          tags: ["WebAssembly"]
        };
      }
      return {
        title: "室内绿植浇水指南",
        summary: "绿萝需等表层土壤干燥后再浇水。",
        keyPoints: ["避免积水烂根"],
        tags: ["生活"]
      };
    };

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "call_wasm_search",
              toolName: "web_search",
              args: { query: "Cloudflare Workers WebAssembly GC" }
            }
          ]
        };
      }
      return {
        action: "finish",
        summary: "Cloudflare Workers 基于新版 V8 已支持 WebAssembly GC。",
        keyFindings: ["Workers 边缘节点可直接运行 WasmGC 产物"],
        sources: [
          {
            title: "Cloudflare Workers WasmGC Support",
            url: "https://example.com/cf-wasm-gc"
          }
        ]
      };
    };

    modelGateway.onSynthesizeResearch = async () => ({
      title: "Cloudflare Workers WasmGC 调研",
      summary: "Cloudflare Workers 基于新版 V8 已支持 WebAssembly GC。",
      keyFindings: ["Workers 边缘节点可直接运行 WasmGC 产物"],
      gaps: [],
      sources: [
        {
          title: "Cloudflare Workers WasmGC Support",
          url: "https://example.com/cf-wasm-gc"
        }
      ]
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          web: { enabled: true, host: "127.0.0.1", port: 0 }
        }
      )
    );

    await runtime.start();
    const webAddress = runtime.getWebAddress()!;

    // Capture 1: WasmGC article
    await channel.emitInbound({
      messageId: "w-1",
      text: "https://example.com/wasm-gc 周末验证一下 GC 提案对包体积的影响"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 2: Related WasmGC follow-up note
    await clock.advanceByAsync(5 * 60_000);
    await channel.emitInbound({
      messageId: "w-2",
      text: "浏览器已经默认开启 WebAssembly GC 了，可以和之前的 wasm 提案对比看看"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 3: Unrelated plant capture
    await clock.advanceByAsync(5 * 60_000);
    await channel.emitInbound({
      messageId: "w-3",
      text: "https://example.com/plant-care 家里绿萝总是黄叶"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 4: Limited web capture
    await clock.advanceByAsync(5 * 60_000);
    await channel.emitInbound({
      messageId: "w-4",
      text: "https://example.com/broken-wasm 需要核对 WasmGC 兼容表"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Research task: WebAssembly GC on Cloudflare Workers
    await clock.advanceByAsync(5 * 60_000);
    await channel.emitInbound({
      messageId: "w-5",
      text: "帮我调研一下 WebAssembly GC 在 Cloudflare Workers 上的支持"
    });
    await runtime.whenIdle();

    // 1. Search with ?q=WebAssembly GC -> returns matching Captures + Research task, excludes plant care
    const searchRes = await fetch(
      `${webAddress.url}/api/archive?q=${encodeURIComponent("WebAssembly GC")}`
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as ArchiveSearchResponse;

    expect(searchBody.query).toBe("WebAssembly GC");
    expect(searchBody.items.some((i) => i.id && i.title.includes("绿植"))).toBe(false);
    expect(
      searchBody.items.some(
        (i) =>
          i.entryKind === "capture" &&
          i.originalLinks.some((l) => l.url === "https://example.com/wasm-gc") &&
          i.rawAnnotations.some((a) => a.includes("包体积"))
      )
    ).toBe(true);
    expect(
      searchBody.items.some(
        (i) =>
          i.entryKind === "research_task" &&
          i.title.includes("Cloudflare Workers") &&
          i.originalLinks.some((l) => l.url === "https://example.com/cf-wasm-gc")
      )
    ).toBe(true);
    for (const hit of searchBody.items) {
      expect(hit.score).toBeGreaterThan(0);
    }

    // 2. Capture pipeline detail inspection for web Capture & related follow-up Capture
    const webCaptureItem = searchBody.items.find(
      (i) => i.entryKind === "capture" && i.title === "WebAssembly GC 提案概览"
    );
    expect(webCaptureItem).toBeDefined();
    const webDetailRes = await fetch(
      `${webAddress.url}/api/captures/${encodeURIComponent(webCaptureItem!.id)}`
    );
    expect(webDetailRes.status).toBe(200);
    const webDetail = (await webDetailRes.json()) as CaptureDetailDto;
    expect(webDetail.digestionStatus).toBe("completed");
    expect(webDetail.extractionQuality).toBe("full");
    expect(webDetail.extractionMethod).toBe("web_page");
    expect(webDetail.extractMetadata?.extractedPages?.[0]?.url).toBe(
      "https://example.com/wasm-gc"
    );
    expect(webDetail.markdownPath).toMatch(/^captures\//);
    expect(webDetail.markdownContent).toContain("WebAssembly GC 提案概览");
    expect(webDetail.sourceItems).toHaveLength(1);

    const relatedCaptureItem = searchBody.items.find(
      (i) => i.entryKind === "capture" && i.title === "WebAssembly GC 浏览器落地进展"
    );
    expect(relatedCaptureItem).toBeDefined();
    const detailRes = await fetch(
      `${webAddress.url}/api/captures/${encodeURIComponent(relatedCaptureItem!.id)}`
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as CaptureDetailDto;
    expect(detail.digestionStatus).toBe("completed");
    expect(detail.extractionQuality).toBe("full");
    expect(detail.relatedCaptures.length).toBeGreaterThanOrEqual(1);

    // 3. Limited Capture pipeline detail inspection preserves extractionError & extractMetadata
    const limitedItem = searchBody.items.find(
      (i) => i.entryKind === "capture" && i.extractionQuality === "limited"
    );
    expect(limitedItem).toBeDefined();
    const limitedDetailRes = await fetch(
      `${webAddress.url}/api/captures/${encodeURIComponent(limitedItem!.id)}`
    );
    expect(limitedDetailRes.status).toBe(200);
    const limitedDetail = (await limitedDetailRes.json()) as CaptureDetailDto;
    expect(limitedDetail.digestionStatus).toBe("completed");
    expect(limitedDetail.extractionQuality).toBe("limited");
    expect(limitedDetail.extractionMethod).toBe("web_page");
    expect(limitedDetail.extractionError).toContain("502 Bad Gateway");
    expect(limitedDetail.extractMetadata?.extractedPages?.[0]?.extractionStatus).toBe(
      "limited"
    );

    // 4. Invalid limit parameter rejected cleanly with 400
    const badLimitRes = await fetch(`${webAddress.url}/api/archive?limit=notanumber`);
    expect(badLimitRes.status).toBe(400);

    await runtime.stop();
  });

  test("exposes AttentionGate decisions, Task step traces, soft-intent decay state, and daily tiered token spend", async () => {
    const dataDir = createTempDataDir();
    // 2026-12-08 14:00:00 UTC+8 (outside quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 6, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onWebSearch = async () => [
      {
        title: "SQLite FTS5 Trigram Notes",
        url: "https://example.com/fts5-trigram",
        snippet: "Trigram tokenizer indexes 3-char substrings for CJK and ASCII."
      }
    ];

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "call_fts",
              toolName: "web_search",
              args: { query: "SQLite FTS5 trigram" }
            }
          ]
        };
      }
      return {
        action: "finish",
        summary: "SQLite FTS5 trigram 支持中英文子串召回。",
        keyFindings: ["适合本地知识库检索"],
        highSignal: true
      };
    };

    modelGateway.onSynthesizeResearch = async () => ({
      title: "SQLite FTS5 调研报告",
      summary: "SQLite FTS5 trigram 支持中英文子串召回。",
      keyFindings: ["适合本地知识库检索"],
      gaps: [],
      sources: [
        {
          title: "SQLite FTS5 Trigram Notes",
          url: "https://example.com/fts5-trigram"
        }
      ],
      highSignal: true
    });

    const asrUsageExtractor = {
      id: "asr-usage-test-extractor",
      kind: "custom" as const,
      priority: 100,
      canExtract: (ctx: { capture: { rawText: string } }) =>
        ctx.capture.rawText.includes("audio-memo"),
      extract: async (ctx: {
        recordUsage?: (
          op: string,
          usage: {
            inputTokens: number;
            outputTokens: number;
            totalTokens: number;
            model?: string;
          }
        ) => void;
      }) => {
        ctx.recordUsage?.("transcribeAudio", {
          inputTokens: 100,
          outputTokens: 25,
          totalTokens: 125,
          model: "whisper-1"
        });
        return {
          method: "audio_asr",
          extractedText: "语音备忘录转写内容",
          quality: "full" as const
        };
      }
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          softIntentDecayMs: 2 * 60 * 60 * 1000,
          customExtractors: [asrUsageExtractor],
          web: { enabled: true, host: "127.0.0.1", port: 0 }
        }
      )
    );

    await runtime.start();
    const webAddress = runtime.getWebAddress()!;

    // 1. Trigger a Capture exercising router + main + asr tiers
    await channel.emitInbound({
      messageId: "obs-cap-1",
      text: "audio-memo 记录一段语音灵感"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // 2. Schedule an explicit reminder (fires 30 min later)
    await channel.emitInbound({
      messageId: "obs-rem-1",
      text: "30分钟后提醒我喝水"
    });
    await runtime.whenIdle();

    // 3. Create a soft intent (decays in 2 hours)
    await channel.emitInbound({
      messageId: "obs-si-1",
      text: "回头有空研究一下 SQLite 虚拟表扩展"
    });
    await runtime.whenIdle();

    // 4. Trigger multi-step deep research (highSignal -> allowed by AttentionGate)
    await channel.emitInbound({
      messageId: "obs-res-1",
      text: "帮我调研一下 SQLite FTS5 trigram 分词细节"
    });
    await runtime.whenIdle();

    // 5. Submit low-signal outcome -> suppressed and deferred to Digest
    await runtime.submitTaskOutcome({
      sourceType: "research_result",
      title: "低优先级补充检索",
      messageText: "一条低信号背景补充",
      highSignal: false
    });

    // Check observability BEFORE soft-intent decay & BEFORE digest pull
    const obsBeforeRes = await fetch(
      `${webAddress.url}/api/observability?day=2026-12-08`
    );
    expect(obsBeforeRes.status).toBe(200);
    const obsBefore = (await obsBeforeRes.json()) as ObservabilityResponse;

    expect(obsBefore.dayKey).toBe("2026-12-08");
    expect(obsBefore.capturePipeline.counts).toMatchObject({
      total: 1,
      completed: 1,
      digesting: 0,
      pending: 0,
      limited: 0
    });

    // Token spend covers router + main + asr tiers
    expect(obsBefore.tokenSpend.totalTokens).toBeGreaterThan(0);
    expect(obsBefore.tokenSpend.byTier.router?.totalTokens).toBeGreaterThan(0);
    expect(obsBefore.tokenSpend.byTier.main?.totalTokens).toBeGreaterThan(0);
    expect(obsBefore.tokenSpend.byTier.asr?.totalTokens).toBe(125);
    expect(obsBefore.tokenSpend.byOperation.planResearchStep?.callCount).toBeGreaterThanOrEqual(2);

    // AttentionGate audit logs capture both allowed and suppressed decisions
    expect(obsBefore.attentionGateLogs.some((l) => l.decision === "allowed")).toBe(true);
    expect(
      obsBefore.attentionGateLogs.some(
        (l) => l.decision === "suppressed" && l.reason.includes("low_urgency")
      )
    ).toBe(true);

    // Soft intent starts active
    const activeSoftIntent = obsBefore.tasks.find((t) => t.kind === "soft_intent");
    expect(activeSoftIntent).toBeDefined();
    expect(activeSoftIntent!.status).toBe("scheduled");
    expect(activeSoftIntent!.decayState).toBe("active");

    // Deep research task steps endpoint returns ordered execution trace
    const researchTask = obsBefore.tasks.find((t) => t.kind === "deep_research");
    expect(researchTask).toBeDefined();
    expect(researchTask!.steps.length).toBeGreaterThanOrEqual(3);

    const stepsRes = await fetch(
      `${webAddress.url}/api/tasks/${encodeURIComponent(researchTask!.id)}/steps`
    );
    expect(stepsRes.status).toBe(200);
    const taskWithSteps = (await stepsRes.json()) as TaskWithStepsDto;
    expect(taskWithSteps.id).toBe(researchTask!.id);
    expect(taskWithSteps.steps.some((s) => s.toolName === "web_search")).toBe(true);
    expect(taskWithSteps.steps.some((s) => s.stepType === "synthesize")).toBe(true);

    // Advance 2 hours (reminder fires + soft intent decays) and pull Digest
    await clock.advanceByAsync(2 * 60 * 60 * 1000);
    await channel.emitInbound({ messageId: "obs-pull", text: "看看" });
    await runtime.whenIdle();

    // Advance to quiet hours (23:30 UTC+8) and submit highSignal alert -> suppressed by quiet hours
    clock.setNow(Date.UTC(2026, 11, 8, 15, 30, 0));
    await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      title: "夜间告警",
      messageText: "深夜高信号事件",
      highSignal: true
    });

    const obsAfterRes = await fetch(`${webAddress.url}/api/observability`);
    expect(obsAfterRes.status).toBe(200);
    const obsAfter = (await obsAfterRes.json()) as ObservabilityResponse;

    const decayedSoftIntent = obsAfter.tasks.find((t) => t.kind === "soft_intent");
    expect(decayedSoftIntent).toMatchObject({
      status: "decayed",
      decayState: "decayed"
    });
    const completedReminder = obsAfter.tasks.find((t) => t.kind === "explicit_reminder");
    expect(completedReminder?.status).toBe("completed");

    expect(
      obsAfter.attentionGateLogs.some(
        (l) => l.decision === "suppressed" && l.quietHoursActive === true
      )
    ).toBe(true);
    expect(
      obsAfter.attentionGateLogs.some(
        (l) => l.decision === "suppressed" && l.deliveredToDigest === true
      )
    ).toBe(true);

    // Clean 400 / 404 error handling
    const badDayRes = await fetch(`${webAddress.url}/api/observability?day=2026-99-99`);
    expect(badDayRes.status).toBe(400);

    const missingTaskRes = await fetch(`${webAddress.url}/api/tasks/task_missing/steps`);
    expect(missingTaskRes.status).toBe(404);

    await runtime.stop();
  });

  test("reads and updates PROFILE.md live via /api/profile, validating bad updates and immediately steering Capture digestion & AttentionGate", async () => {
    const dataDir = createTempDataDir();
    // 2026-12-08 21:30:00 UTC+8 (outside default 23:00-08:30 quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 13, 30, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => ({
      title: input.rawText.slice(0, 24),
      summary: `消化内容：${input.rawText}`,
      keyPoints: [input.rawText],
      tags: ["capture"]
      // Leave worthWatching undefined so CaptureDigestor computes it live from PROFILE.md
    });

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          web: { enabled: true, host: "127.0.0.1", port: 0 }
        }
      )
    );

    await runtime.start();
    const webAddress = runtime.getWebAddress()!;
    const profilePath = path.join(dataDir, "PROFILE.md");

    // 1. GET /api/profile returns initial PROFILE.md & parsed OwnerProfile
    const getProfileRes = await fetch(`${webAddress.url}/api/profile`);
    expect(getProfileRes.status).toBe(200);
    const initialProfile = (await getProfileRes.json()) as ProfileResponse;
    expect(initialProfile.filePath).toBe(profilePath);
    expect(initialProfile.markdown).toContain("# Owner Profile");
    expect(initialProfile.profile.quietHours).toEqual({
      start: "23:00",
      end: "08:30"
    });
    expect(initialProfile.profile.dailyInterruptBudget).toBe(2);
    expect(initialProfile.profile.changeLog.length).toBeGreaterThanOrEqual(1);

    // 2. Reject invalid updates with 400 and leave disk file untouched
    const invalidPayloads = [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ markdown: "   " }),
      JSON.stringify({ markdown: "random text with no profile sections" }),
      JSON.stringify({
        markdown:
          "# Owner Profile\n\n## 免打扰时段 (Quiet Hours)\n- 25:99-08:30\n"
      }),
      JSON.stringify({
        markdown:
          "# Owner Profile\n\n## 每日自主打扰上限 (Daily Autonomous Interrupt Budget)\n- -3 次/日\n"
      })
    ];
    for (const payload of invalidPayloads) {
      const badRes = await fetch(`${webAddress.url}/api/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: payload
      });
      expect(badRes.status).toBe(400);
    }
    expect(readFileSync(profilePath, "utf8")).toBe(initialProfile.markdown);

    // 3. Valid PUT /api/profile updates interests, projects, quietHours (21:00-08:30), daily budget (1), and changeLog
    const updatedMarkdown = [
      "# Owner Profile",
      "",
      "## 关注领域 (Interests)",
      "- Zig 编译器",
      "- eBPF 网络观测",
      "",
      "## 在研项目 (Active Projects)",
      "- Kokoro Core",
      "",
      "## 总结风格偏好 (Summary Style Preferences)",
      "- 先给结论与行动建议",
      "",
      "## 免打扰时段 (Quiet Hours)",
      "- 22:00-08:30",
      "",
      "## 每日自主打扰上限 (Daily Autonomous Interrupt Budget)",
      "- 1 次/日",
      "",
      "## 变更记录 (Change Log)",
      "- [2026-12-08T13:30:00.000Z] Web 控制台直改：新增 Zig 编译器关注与收紧打扰预算",
      ""
    ].join("\n");

    const putRes = await fetch(`${webAddress.url}/api/profile`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: updatedMarkdown })
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as ProfileResponse;
    expect(saved.markdown).toBe(updatedMarkdown);
    expect(saved.profile.interests).toEqual(["Zig 编译器", "eBPF 网络观测"]);
    expect(saved.profile.activeProjects).toEqual(["Kokoro Core"]);
    expect(saved.profile.quietHours).toEqual({ start: "22:00", end: "08:30" });
    expect(saved.profile.dailyInterruptBudget).toBe(1);
    expect(saved.profile.changeLog[0]?.summary).toContain("新增 Zig 编译器关注");
    expect(readFileSync(profilePath, "utf8")).toBe(updatedMarkdown);

    // 4. Subsequent Capture immediately reflects updated PROFILE.md in worthWatching WITHOUT restart
    await channel.emitInbound({
      messageId: "prof-cap-1",
      text: "一份 Zig 编译器 增量编译架构笔记"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    const archiveRes = await fetch(`${webAddress.url}/api/archive`);
    const archiveBody = (await archiveRes.json()) as ArchiveSearchResponse;
    expect(archiveBody.items[0].worthWatching).toContain("Zig 编译器");

    // 5. Subsequent AttentionGate uses live dailyInterruptBudget=1 and quietHours=22:00-08:30 WITHOUT restart
    // At 21:30 UTC+8 (not quiet hours), 1st high-signal alert allowed -> hits new budget 1/1
    const firstAlert = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      title: "允许的高信号",
      messageText: "第一条高信号消息",
      highSignal: true
    });
    expect(firstAlert.deliveredNow).toBe(true);
    expect(firstAlert.log.dailyBudget).toBe(1);

    // 2nd high-signal alert same day -> suppressed by updated 1/day budget!
    const secondAlert = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      title: "超预算的高信号",
      messageText: "第二条高信号消息",
      highSignal: true
    });
    expect(secondAlert.deliveredNow).toBe(false);
    expect(secondAlert.log.reason).toContain("daily_budget_exhausted (1/1)");

    // Advance to next day 22:15 UTC+8 -> suppressed by updated quietHours (22:00-08:30)
    clock.setNow(Date.UTC(2026, 11, 9, 14, 15, 0));
    const quietAlert = await runtime.submitTaskOutcome({
      sourceType: "high_signal_alert",
      title: "免打扰时段测试",
      messageText: "22:15 高信号消息",
      highSignal: true
    });
    expect(quietAlert.deliveredNow).toBe(false);
    expect(quietAlert.log.quietHoursActive).toBe(true);
    expect(quietAlert.log.reason).toContain("22:00-08:30");

    await runtime.stop();
  });

  test("serves self-contained read-only console HTML without Kanban/todo artifacts and supports startWebServer / handleWebRequest seams", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime.start();
    expect(runtime.getWebAddress()).toBeUndefined();

    // Verify direct handleWebRequest seam on GET / before binding TCP socket
    let directStatus = 0;
    let directHeaders: Record<string, string | string[] | number | undefined> = {};
    let directBody = "";
    const fakeReq = new PassThrough() as unknown as IncomingMessage;
    fakeReq.method = "GET";
    fakeReq.url = "/";
    const fakeResObj = {
      headersSent: false,
      writeHead(
        status: number,
        headers: Record<string, string | string[] | number | undefined>
      ) {
        directStatus = status;
        directHeaders = headers;
        fakeResObj.headersSent = true;
        return fakeResObj;
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          directBody += chunk.toString();
        }
        return fakeResObj;
      }
    };
    const fakeRes = fakeResObj as unknown as ServerResponse;

    await runtime.handleWebRequest(fakeReq, fakeRes);
    expect(directStatus).toBe(200);
    expect(String(directHeaders["Content-Type"])).toContain("text/html");
    expect(directBody).toContain("<!DOCTYPE html>");

    // Start HTTP server dynamically via startWebServer()
    const addr = await runtime.startWebServer({ host: "127.0.0.1", port: 0 });
    expect(addr.port).toBeGreaterThan(0);

    const htmlRes = await fetch(`${addr.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    const html = await htmlRes.text();

    // Must contain all 4 focused read-only console sections & API bindings
    expect(html).toContain("/api/archive");
    expect(html).toContain("/api/captures/");
    expect(html).toContain("/api/observability");
    expect(html).toContain("/api/tasks/");
    expect(html).toContain("/api/profile");
    expect(html).toContain("PROFILE.md");
    expect(html).toContain("Attention Gate");

    // Strictly forbid Kanban columns, drag-and-drop task boards, or manual todo status workflows
    const lowerHtml = html.toLowerCase();
    expect(lowerHtml).not.toContain("kanban");
    expect(lowerHtml).not.toContain("draggable");
    expect(lowerHtml).not.toContain("ondragstart");
    expect(lowerHtml).not.toContain("ondrop");
    expect(lowerHtml).not.toContain("todo-board");
    expect(lowerHtml).not.toContain("待办看板");
    expect(lowerHtml).not.toContain("mark as done");

    // Archive endpoint enforces read-only HTTP methods
    const postArchiveRes = await fetch(`${addr.url}/api/archive`, {
      method: "POST",
      body: "{}"
    });
    expect(postArchiveRes.status).toBe(405);

    await runtime.stop();
  });
});

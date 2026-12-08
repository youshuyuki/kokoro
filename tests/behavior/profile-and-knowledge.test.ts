import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import type { ModelGateway } from "../../src/ports/model-gateway.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import {
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  VirtualClock
} from "../helpers/fakes.js";

describe("Kokoro Profile and Knowledge Base behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-pk-test-"));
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

  test("auto-initializes transparent PROFILE.md with defaults on first boot and preserves existing file across restarts", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime1.start();

    const profilePath = path.join(dataDir, "PROFILE.md");
    expect(existsSync(profilePath)).toBe(true);

    const initialContent = readFileSync(profilePath, "utf8");
    expect(initialContent).toContain("关注领域");
    expect(initialContent).toContain("在研项目");
    expect(initialContent).toContain("总结风格偏好");
    expect(initialContent).toContain("免打扰时段");
    expect(initialContent).toContain("23:00-08:30");
    expect(initialContent).toContain("每日自主打扰上限");
    expect(initialContent).toContain("2");
    expect(initialContent).toContain("变更记录");

    await runtime1.stop();

    // Simulate Owner customizing PROFILE.md before next restart
    const edited = initialContent.replace(
      "（暂无，可直接添加条目或通过 Directive 指令增删）",
      "- Rust 编译原理"
    );
    writeFileSync(profilePath, edited, "utf8");

    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime2.start();
    const afterRestart = readFileSync(profilePath, "utf8");
    expect(afterRestart).toContain("Rust 编译原理");

    await runtime2.stop();
  });

  test("live-reloads manual PROFILE.md edits without restart and personalizes worthWatching and summary in Digest", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => {
      const hasRustInterest = input.profileContext?.includes("Rust 编译器") ?? false;
      const conciseStyle = input.profileContext?.includes("先给结论再列三点依据") ?? false;
      return {
        title: input.links[0]?.title ?? "深度解析文章",
        summary: conciseStyle
          ? `结论先行：${input.rawText.slice(0, 40)}（按三点依据风格整理）`
          : `常规摘要：${input.rawText.slice(0, 40)}`,
        keyPoints: ["核心观点"],
        tags: ["rust", "compiler"],
        worthWatching: hasRustInterest
          ? "值得精读：直接命中关注领域「Rust 编译器」与在研项目「Kokoro Core」"
          : "一般：暂未命中当前关注方向"
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // Owner manually edits PROFILE.md directly on disk while Kokoro is running
    const profilePath = path.join(dataDir, "PROFILE.md");
    writeFileSync(
      profilePath,
      [
        "# Owner Profile",
        "",
        "## 关注领域 (Interests)",
        "- Rust 编译器",
        "",
        "## 在研项目 (Active Projects)",
        "- Kokoro Core",
        "",
        "## 总结风格偏好 (Summary Style Preferences)",
        "- 先给结论再列三点依据",
        "",
        "## 免打扰时段 (Quiet Hours)",
        "- 23:00-08:30",
        "",
        "## 每日自主打扰上限 (Daily Autonomous Interrupt Budget)",
        "- 2 次/日",
        "",
        "## 变更记录 (Change Log)",
        "- [2026-12-08T09:00:00.000Z] 手工编辑：补充个人关注与风格",
        ""
      ].join("\n"),
      "utf8"
    );

    await channel.emitInbound({
      messageId: "p-cap-1",
      text: "https://example.com/rust-borrow-checker 深入分析 Rust 编译器借用检查优化"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(modelGateway.digestCalls).toHaveLength(1);
    expect(modelGateway.digestCalls[0].profileContext).toContain("Rust 编译器");
    expect(modelGateway.digestCalls[0].profileContext).toContain("Kokoro Core");
    expect(modelGateway.digestCalls[0].profileContext).toContain("先给结论再列三点依据");

    // Pull Digest and verify worthWatching + personalized summary appear in payload & renderedText
    await channel.emitInbound({
      messageId: "p-pull-1",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest1 = channel.sentForwardDigests[0].payload;
    expect(digest1.entries).toHaveLength(1);
    expect(digest1.entries[0].worthWatching).toContain("Rust 编译器");
    expect(digest1.entries[0].summary).toContain("按三点依据风格整理");
    expect(digest1.renderedText).toContain("值不值得看：值得精读");

    // Edit PROFILE.md again on disk (remove Rust 编译器) without restarting -> immediate effect
    const updatedProfile = readFileSync(profilePath, "utf8").replace(
      "- Rust 编译器",
      "- WebAssembly"
    );
    writeFileSync(profilePath, updatedProfile, "utf8");

    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "p-cap-2",
      text: "又一篇 Rust 编译器调优笔记"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(modelGateway.digestCalls).toHaveLength(2);
    expect(modelGateway.digestCalls[1].profileContext).toContain("WebAssembly");
    expect(modelGateway.digestCalls[1].profileContext).not.toContain("Rust 编译器");

    await channel.emitInbound({
      messageId: "p-pull-2",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(2);
    expect(channel.sentForwardDigests[1].payload.entries[0].worthWatching).toContain(
      "一般"
    );

    await runtime.stop();
  });

  test("indexes digested captures with FTS5 trigram + semantic vectors, surfaces related historical captures in Digest and Markdown, and retrieves 1-2 char CJK archiveHints", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => {
      if (input.rawText.includes("本地优先")) {
        return {
          title: "本地优先架构与透明 Markdown 画像",
          summary: "主张用 SQLite 单机索引搭配透明可读 Markdown 文件沉淀个人长期记忆。",
          keyPoints: ["透明文件作为唯一事实来源", "SQLite 本地全文检索"],
          tags: ["local-first", "markdown", "sqlite"]
        };
      }
      if (input.rawText.includes("云端黑盒")) {
        return {
          title: "为什么个人长期记忆应拒绝云端黑盒向量库",
          summary: "对比黑盒记忆漂移问题，提出个人偏好必须留在透明可读的文件档案中。",
          keyPoints: ["拒绝黑盒记忆漂移", "可读文件便于人工纠偏"],
          tags: ["memory", "markdown", "profile"]
        };
      }
      return {
        title: "周末露营咖啡手冲指南",
        summary: "记录手冲温度与研磨刻度。",
        keyPoints: ["92 度水温"],
        tags: ["coffee"]
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime.start();

    // Capture 1: Local-first + transparent Markdown memory
    await channel.emitInbound({
      messageId: "kb-1",
      text: "https://example.com/local-first 本地优先架构与透明 Markdown 画像，主张用 SQLite 单机索引"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 3 (unrelated noise): coffee
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "kb-noise",
      text: "周末露营咖啡手冲配比记录"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Capture 2: Semantically & lexically related to Capture 1
    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "kb-2",
      text: "https://example.com/anti-blackbox 为什么个人长期记忆应该采用可读文件，而不是云端黑盒向量库"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    // Verify digestCapture for Capture 2 received historical candidate Capture 1
    expect(modelGateway.digestCalls).toHaveLength(3);
    const thirdDigestCall = modelGateway.digestCalls[2] as unknown as {
      relatedCandidates?: Array<{ title?: string }>;
    };
    expect(thirdDigestCall.relatedCandidates?.length).toBeGreaterThan(0);
    expect(
      thirdDigestCall.relatedCandidates?.some((c) =>
        c.title?.includes("本地优先架构与透明 Markdown 画像")
      )
    ).toBe(true);

    // Pull Digest -> Capture 2 entry surfaces historical link to Capture 1
    await channel.emitInbound({
      messageId: "kb-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries).toHaveLength(3);
    const relatedEntry = digest.entries[2] as typeof digest.entries[number] & {
      relatedCaptures?: Array<{ title?: string; relation: string }>;
    };
    expect(relatedEntry.relatedCaptures?.length).toBeGreaterThan(0);
    expect(relatedEntry.relatedCaptures?.[0].title).toContain(
      "本地优先架构与透明 Markdown 画像"
    );
    expect(digest.renderedText).toContain("历史关联：");
    expect(digest.renderedText).toContain("本地优先架构与透明 Markdown 画像");

    // Verify Capture 2's Markdown file also contains ## 历史关联
    const capturesDir = path.join(dataDir, "captures");
    const captureFiles = readdirSync(capturesDir, { recursive: true })
      .map((f) => path.join(capturesDir, String(f)))
      .filter((f) => f.endsWith(".md"));
    const mdContents = captureFiles.map((f) => readFileSync(f, "utf8"));
    expect(
      mdContents.some(
        (text) =>
          text.includes("为什么个人长期记忆应拒绝云端黑盒向量库") &&
          text.includes("历史关联") &&
          text.includes("本地优先架构与透明 Markdown 画像")
      )
    ).toBe(true);

    // Verify Directive freeform recall with both multi-char CJK substring and 2-char CJK term ("记忆")
    await channel.emitInbound({
      messageId: "kb-ask-1",
      text: "? 之前关于 透明可读 的笔记说了啥"
    });
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "kb-ask-2",
      text: "? 记忆"
    });
    await runtime.whenIdle();

    expect(modelGateway.replyCalls).toHaveLength(2);
    expect(modelGateway.replyCalls[0].archiveHints?.join("\n")).toContain(
      "本地优先架构与透明 Markdown 画像"
    );
    expect(modelGateway.replyCalls[1].archiveHints?.join("\n")).toContain(
      "记忆"
    );

    await runtime.stop();
  });

  test("discovers view contradictions between new and archived captures and safely migrates legacy non-trigram FTS5 table", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");

    // Simulate a legacy v1 SQLite database without tokenize='trigram' or related_captures_json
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
      CREATE VIRTUAL TABLE captures_fts USING fts5(
        capture_id UNINDEXED,
        title,
        summary,
        raw_annotations,
        raw_text,
        tags
      );
    `);
    legacyDb.close();

    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    modelGateway.onDigestCapture = async (input) => {
      if (input.rawText.includes("最佳选择")) {
        return {
          title: "支持全面采用微服务架构",
          summary: "微服务架构是最佳选择，强烈推荐所有开发团队优先拆分微服务。",
          keyPoints: ["支持微服务拆分"],
          tags: ["architecture", "microservices"]
        };
      }
      return {
        title: "反思与反对盲目拆微服务",
        summary: "反对盲目微服务架构，不推荐中小团队拆微服务，单体架构更实用。",
        keyPoints: ["反对过度拆分", "单体架构更可控"],
        tags: ["architecture", "microservices"]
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
      messageId: "c-pos",
      text: "微服务架构是最佳选择，强烈推荐所有团队采用微服务"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await clock.advanceByAsync(60_000);
    await channel.emitInbound({
      messageId: "c-neg",
      text: "反对盲目微服务，不推荐中小团队采用微服务架构，单体架构更好"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "c-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digest = channel.sentForwardDigests[0].payload;
    expect(digest.entries).toHaveLength(2);
    const secondEntry = digest.entries[1] as typeof digest.entries[number] & {
      relatedCaptures?: Array<{ title?: string; relation: string; reason: string }>;
    };
    expect(secondEntry.relatedCaptures?.[0]).toMatchObject({
      relation: "contradiction"
    });
    expect(secondEntry.relatedCaptures?.[0].title).toContain("支持全面采用微服务架构");
    expect(digest.renderedText).toContain("[观点冲突]");

    // Also test optional ModelGateway.evaluateRelatedCaptures enrichment
    const enrichedGateway: ModelGateway = {
      classifyIntent: modelGateway.classifyIntent.bind(modelGateway),
      digestCapture: async (input) => ({
        data: {
          title: "微服务演进补充观点",
          summary: "团队达到百人规模后再评估微服务边界。",
          keyPoints: ["按规模演进"],
          tags: ["architecture", "microservices"]
        },
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, model: "fake" }
      }),
      replyDirective: modelGateway.replyDirective.bind(modelGateway),
      evaluateRelatedCaptures: async (input) => ({
        data: {
          relatedCaptures: input.candidates.slice(0, 1).map((c) => ({
            captureId: c.captureId,
            title: c.title,
            relation: "continuation" as const,
            reason: "补充了团队规模前提条件",
            score: 0.91
          }))
        },
        usage: { inputTokens: 15, outputTokens: 15, totalTokens: 30, model: "fake-fast" }
      })
    };

    await runtime.stop();

    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway: enrichedGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, sqlitePath, debounceMs: 30_000 }
      )
    );
    await runtime2.start();

    await clock.advanceByAsync(60_000);
    await channel2.emitInbound({
      messageId: "c-eval",
      text: "微服务演进取决于团队规模"
    });
    await clock.advanceByAsync(30_000);
    await runtime2.whenIdle();

    await channel2.emitInbound({
      messageId: "c-pull-2",
      text: "看看"
    });
    await runtime2.whenIdle();

    const digest2 = channel2.sentForwardDigests[0].payload;
    expect(digest2.entries[0].relatedCaptures?.[0]?.reason).toBe(
      "补充了团队规模前提条件"
    );
    expect(digest2.renderedText).toContain("补充了团队规模前提条件");

    await runtime2.stop();
  });

  test("applies natural-language Directive edits to PROFILE.md with changelog and clear Channel reply while honoring quiet overrides", async () => {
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
    const profilePath = path.join(dataDir, "PROFILE.md");

    // 1. Add interest via natural language without ? prefix
    await channel.emitInbound({
      messageId: "pd-1",
      text: "把 TypeScript 编译原理 加入我的关注领域"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("TypeScript 编译原理");
    expect(readFileSync(profilePath, "utf8")).toContain("- TypeScript 编译原理");

    // 2. Add active project
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "pd-2",
      text: "我的在研项目增加了 Kokoro V1"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("Kokoro V1");
    expect(readFileSync(profilePath, "utf8")).toContain("- Kokoro V1");

    // 3. Update summary style preference
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "pd-3",
      text: "把总结风格改成仅输出三句核心结论"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(3);
    expect(channel.sentTexts[2].text).toContain("仅输出三句核心结论");
    expect(readFileSync(profilePath, "utf8")).toContain("仅输出三句核心结论");

    // 4. Update quiet hours with leading ?
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "pd-4",
      text: "? 把免打扰时段改成 23:30-08:00"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(4);
    expect(readFileSync(profilePath, "utf8")).toContain("23:30-08:00");

    // 5. Remove interest via "忘掉我关注 XX"
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "pd-5",
      text: "忘掉我关注 TypeScript 编译原理"
    });
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(5);
    expect(channel.sentTexts[4].text).toContain("TypeScript 编译原理");
    const afterForget = readFileSync(profilePath, "utf8");
    expect(afterForget).not.toContain("- TypeScript 编译原理");
    expect(afterForget).toContain("- Kokoro V1");
    expect(afterForget).toContain("变更记录");
    expect(afterForget).toContain("忘掉我关注");

    // 6. Explicit quiet capture override must NOT mutate PROFILE.md or reply
    await clock.advanceByAsync(10_000);
    await channel.emitInbound({
      messageId: "pd-quiet",
      text: "先记着别回：忘掉我关注 Kokoro V1"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    expect(channel.sentTexts).toHaveLength(5);
    expect(readFileSync(profilePath, "utf8")).toContain("- Kokoro V1");

    await runtime.stop();
  });

  test("applies cautious incremental Profile updates without clobbering existing preferences via ModelGateway or fallback heuristic", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock();
    const channel = new FakeChannelPort(clock);
    const externalTools = new FakeExternalToolsPort();

    // Part A: ModelGateway.extractProfileUpdates rejects low-confidence and keeps existing entries
    const modelWithExtractor: ModelGateway = {
      classifyIntent: async () => ({
        data: { intent: "capture", confidence: 0.9, reason: "capture" },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }
      }),
      digestCapture: async (input) => ({
        data: {
          title: "SQLite 索引优化笔记",
          summary: `摘要：${input.rawText}`,
          keyPoints: ["WAL 与 FTS5"],
          tags: ["sqlite"]
        },
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 }
      }),
      replyDirective: async (input) => ({
        data: { replyText: input.text },
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 }
      }),
      extractProfileUpdates: async () => ({
        data: {
          candidates: [
            {
              field: "interests",
              action: "add",
              value: "一次性八卦话题",
              confidence: 0.45,
              reason: "单次提及，尚未确认"
            },
            {
              field: "interests",
              action: "add",
              value: "SQLite 索引优化",
              confidence: 0.92,
              reason: "多次深入关注本地持久化与索引调优"
            }
          ]
        },
        usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 }
      })
    };

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway: modelWithExtractor, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, debounceMs: 30_000 }
      )
    );

    await runtime1.start();
    const profilePath = path.join(dataDir, "PROFILE.md");
    // Seed existing preference on disk
    writeFileSync(
      profilePath,
      readFileSync(profilePath, "utf8").replace(
        "（暂无，可直接添加条目或通过 Directive 指令增删）",
        "- 分布式系统"
      ),
      "utf8"
    );

    await channel.emitInbound({
      messageId: "inc-1",
      text: "深入研究了 SQLite FTS5 trigram 索引优化"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    const profileAfterModel = readFileSync(profilePath, "utf8");
    expect(profileAfterModel).toContain("- 分布式系统");
    expect(profileAfterModel).toContain("- SQLite 索引优化");
    expect(profileAfterModel).not.toContain("一次性八卦话题");
    expect(profileAfterModel).toContain("多次深入关注本地持久化与索引调优");

    await runtime1.stop();

    // Part B: Without extractProfileUpdates, fallback heuristic requires recurring stable signal (>= 3 captures)
    const fallbackDataDir = createTempDataDir();
    const channel2 = new FakeChannelPort(clock);
    const fallbackGateway = new FakeModelGateway();
    fallbackGateway.onDigestCapture = async (input) => ({
      title: `WebGPU 实战 ${input.captureId}`,
      summary: `WebGPU 相关资料：${input.rawText}`,
      keyPoints: ["WebGPU 计算管线"],
      tags: ["WebGPU"]
    });

    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway: fallbackGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir: fallbackDataDir, debounceMs: 30_000 }
      )
    );

    await runtime2.start();
    const fallbackProfilePath = path.join(fallbackDataDir, "PROFILE.md");
    writeFileSync(
      fallbackProfilePath,
      readFileSync(fallbackProfilePath, "utf8").replace(
        "（暂无，可直接添加条目或通过 Directive 指令增删）",
        "- 前端架构"
      ),
      "utf8"
    );

    // 1st and 2nd captures should NOT prematurely add WebGPU
    await channel2.emitInbound({ messageId: "fb-1", text: "WebGPU 入门教程" });
    await clock.advanceByAsync(30_000);
    await runtime2.whenIdle();
    expect(readFileSync(fallbackProfilePath, "utf8")).not.toContain("WebGPU");

    await clock.advanceByAsync(60_000);
    await channel2.emitInbound({ messageId: "fb-2", text: "WebGPU 矩阵乘法调优" });
    await clock.advanceByAsync(30_000);
    await runtime2.whenIdle();
    expect(readFileSync(fallbackProfilePath, "utf8")).not.toContain("WebGPU");

    // 3rd capture establishes recurring stable signal -> cautiously appends WebGPU without clobbering 前端架构
    await clock.advanceByAsync(60_000);
    await channel2.emitInbound({ messageId: "fb-3", text: "WebGPU 浏览器推理实践" });
    await clock.advanceByAsync(30_000);
    await runtime2.whenIdle();

    const finalFallbackProfile = readFileSync(fallbackProfilePath, "utf8");
    expect(finalFallbackProfile).toContain("- 前端架构");
    expect(finalFallbackProfile).toContain("- WebGPU");
    expect(finalFallbackProfile).toContain("变更记录");

    await runtime2.stop();
  });

  test("preserves custom Owner sections in PROFILE.md across updates and computes fallback worthWatching when model omits it", async () => {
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
    const profilePath = path.join(dataDir, "PROFILE.md");

    // Append custom section directly to PROFILE.md
    writeFileSync(
      profilePath,
      `${readFileSync(profilePath, "utf8")}\n## 个人备忘\n- 周末只看深度长文\n`,
      "utf8"
    );

    // Edit via natural-language directive
    await channel.emitInbound({
      messageId: "cust-1",
      text: "把 SQLite 加入我的关注领域"
    });
    await runtime.whenIdle();

    const updatedProfile = readFileSync(profilePath, "utf8");
    expect(updatedProfile).toContain("- SQLite");
    expect(updatedProfile).toContain("## 个人备忘");
    expect(updatedProfile).toContain("- 周末只看深度长文");

    // Send matching capture using default FakeModelGateway (which omits worthWatching)
    await channel.emitInbound({
      messageId: "cust-cap-1",
      text: "SQLite WAL 并发性能实测"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "cust-pull",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const entry = channel.sentForwardDigests[0].payload.entries[0];
    expect(entry.worthWatching).toContain("SQLite");
    expect(channel.sentForwardDigests[0].payload.renderedText).toContain(
      "值不值得看：值得看"
    );

    await runtime.stop();
  });
});

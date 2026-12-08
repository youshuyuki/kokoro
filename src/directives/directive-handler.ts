import { formatDeferredSourceLabel } from "../digest/digest-formatter.js";
import { toChannelReplyTarget } from "../domain/channel-target.js";
import type {
  CaptureRecord,
  ChannelInboundMessage,
  ChannelTarget,
  DigestDeferredSnapshotItem,
  DigestEntryPayload,
  DigestSnapshot,
  DigestSnapshotItem
} from "../domain/types.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type { ArchiveMatchSummary, ModelGateway } from "../ports/model-gateway.js";
import type { CaptureDigestor } from "../pipeline/capture-digestor.js";
import type { ResearchRunner } from "../tasks/research-runner.js";
import { parseResearchDirective } from "../tasks/research-runner.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import type { KnowledgeIndex, KnowledgeSearchResult } from "../workspace/knowledge-index.js";
import type { MarkdownArchive } from "../workspace/markdown-archive.js";
import { formatProfileContext, type ProfileStore } from "../workspace/profile-store.js";

const URL_REGEX = /https?:\/\/[^\s<>"')\]\}]+/gi;
const DIGEST_ITEM_INDEX_REGEX = /(?:^|[^a-zA-Z0-9_/-])#(\d+)(?![a-zA-Z0-9_-])/;
const DIGEST_FOLLOWUP_CUE_REGEX =
  /(?:展开|详细|讲讲|说说|说明|看下|看一下|看看|画面|视觉|关键帧|抽帧|核实|查一下|查下|验证|深挖|调研|全文|原文|字幕|原话|原链|链接|重看|重新|补看|重检|总结|分析|解释|说了啥|讲了啥|说了什么|讲了什么|怎么|什么|为什么|为啥|靠谱|detail|expand|vision|visual|keyframe|inspect|recheck|check)/i;
const VISUAL_REINSPECT_REGEX =
  /(?:(?:重新|再|按|看下?|检查|核实|分析|补看|重看|重检|用).{0,6}(?:画面|视觉|关键帧|抽帧)|(?:画面|视觉|关键帧|抽帧).{0,6}(?:看|重看|重新|核实|检查|分析|补看|再看)|(?:vision|keyframe|keyframes|visual).{0,10}(?:check|inspect|recheck|re-?inspect|analyze)|(?:re-?inspect|recheck|check).{0,10}(?:vision|visual|frame|frames))/i;
const RESEARCH_FOLLOWUP_REGEX =
  /(?:核实|验证|调研|深挖|查证|联网|上网|research)/i;
const NATURAL_HISTORY_RECALL_REGEX =
  /(?:(?:我|之前|以前|上周|这周|本周|昨天|前天|前几天|最近|那天).{0,8}(?:转|转发|发|收藏|存|记|保存|看过?).{0,32}(?:说了啥|讲了啥|说了什么|讲了什么|说的啥|讲的啥|写了啥|写了什么|提到啥|提到什么|是什么|是啥|在哪|在哪里|吗|呢|[？?])|(?:查一下|查下|搜一下|搜下|找一下|找下|检索|回忆一下|回忆下).{0,16}(?:知识库|归档|历史|以前|之前|收藏|笔记|视频|文章|关于)|^(?:知识库|归档|历史记录|历史收藏).{0,6}(?:里|中)?(?:关于|有关|有没有|有啥))/;
const EXPLICIT_PREFIX_HISTORY_CUE_REGEX =
  /(?:之前|以前|上周|这周|昨天|前天|收藏|转过|转发过|知识库|归档|历史)/;

export function isImmediateHistoryRecallDirective(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || URL_REGEX.test(trimmed)) {
    URL_REGEX.lastIndex = 0;
    return false;
  }
  URL_REGEX.lastIndex = 0;
  const stripped = trimmed.replace(/^[?？/]+\s*/, "").trim();
  return NATURAL_HISTORY_RECALL_REGEX.test(stripped);
}

export function isHistoryRecallQuestion(rawText: string): boolean {
  const trimmed = rawText.trim();
  const hasExplicitPrefix = /^[?？/]/.test(trimmed);
  const stripped = trimmed.replace(/^[?？/]+\s*/, "").trim();
  if (!stripped) {
    return false;
  }
  if (NATURAL_HISTORY_RECALL_REGEX.test(stripped)) {
    return true;
  }
  return hasExplicitPrefix && EXPLICIT_PREFIX_HISTORY_CUE_REGEX.test(stripped);
}

export function extractArchiveQueryText(rawText: string): string {
  const fallback = rawText.trim().replace(/^[?？/]+\s*/, "").trim();
  let query = fallback;
  const aboutMatch = query.match(/(?:关于|有关)\s*(.+)$/);
  if (aboutMatch && aboutMatch[1].trim()) {
    query = aboutMatch[1].trim();
  } else {
    query = query
      .replace(
        /^(?:请问|帮我|麻烦)?\s*(?:查一下|查下|搜一下|搜下|找一下|找下|检索|回忆一下|回忆下|看看)?\s*(?:知识库|归档|历史(?:记录|收藏)?|我)?/i,
        ""
      )
      .replace(
        /^(?:上周|这周|本周|昨天|前天|前几天|最近|之前|以前|那天)?\s*(?:转发?过?|发过?|收藏过?|保存过?|存过?|记过?|看过?)?\s*的?\s*(?:那个|那篇|那条|那期|那段|这|这个|这篇)?\s*(?:讲|聊|说|写|介绍)?/i,
        ""
      )
      .trim();
  }

  query = query
    .replace(
      /(?:\s*(?:的)?\s*(?:视频|文章|笔记|播客|链接|截图|资料|内容|记录|帖子|分享|东西))?\s*(?:里|中)?\s*(?:都)?(?:说了啥|讲了啥|说了什么|讲了什么|说的啥|讲的啥|写了啥|写了什么|提到啥|提到什么|是什么|是啥|有啥|有哪些|在哪|在哪里|[？?。.!！]+)+(?:吗|呢|[？?。.!！])*$/,
      ""
    )
    .trim();

  if (aboutMatch) {
    query = query
      .replace(/\s*(?:的)?\s*(?:视频|文章|笔记|播客|链接|截图|资料|内容|记录|帖子|分享)\s*$/, "")
      .trim();
  }

  return query || fallback;
}

export interface ParsedDigestItemDirective {
  index: number;
  mode: "followup" | "visual_reinspect" | "research";
  instruction: string;
}

export function parseDigestItemDirective(
  rawText: string
): ParsedDigestItemDirective | undefined {
  const trimmed = rawText.trim();
  const hasExplicitPrefix = /^[?？/]/.test(trimmed);
  const stripped = trimmed.replace(/^[?？/]+\s*/, "").trim();
  if (!stripped) {
    return undefined;
  }

  const withoutUrls = stripped.replace(URL_REGEX, " ").trim();
  const match = withoutUrls.match(DIGEST_ITEM_INDEX_REGEX);
  if (!match) {
    return undefined;
  }

  const index = Number.parseInt(match[1], 10);
  if (!Number.isFinite(index)) {
    return undefined;
  }

  const remainder = withoutUrls.replace(match[0], " ").trim();
  const startsWithIndex = withoutUrls.startsWith(`#${match[1]}`);
  if (
    !hasExplicitPrefix &&
    remainder !== "" &&
    !startsWithIndex &&
    !DIGEST_FOLLOWUP_CUE_REGEX.test(withoutUrls)
  ) {
    return undefined;
  }

  const textWithoutIndex = withoutUrls
    .replace(/#\d+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const mode = VISUAL_REINSPECT_REGEX.test(textWithoutIndex)
    ? "visual_reinspect"
    : RESEARCH_FOLLOWUP_REGEX.test(textWithoutIndex)
      ? "research"
      : "followup";

  return {
    index,
    mode,
    instruction: stripped
  };
}

function formatIndexRange(indices: number[]): string {
  if (indices.length === 0) {
    return "无";
  }
  if (indices.length === 1) {
    return `#${indices[0]}`;
  }
  const min = indices[0];
  const max = indices[indices.length - 1];
  if (max - min + 1 === indices.length) {
    return `#${min}–#${max}`;
  }
  return indices.map((i) => `#${i}`).join("、");
}

function readMetadataStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function extractUrlsFromText(text: string | undefined): string[] {
  if (!text) {
    return [];
  }
  const matches = text.match(URL_REGEX) ?? [];
  URL_REGEX.lastIndex = 0;
  return matches.map((u) => u.replace(/[.,;!?，。！？；：）】》]+$/, ""));
}

function collectDeferredTaskLinks(
  item: DigestDeferredSnapshotItem,
  metadata: Record<string, unknown> | undefined,
  resultText: string | undefined
): string[] {
  const seen = new Set<string>();
  const addUrl = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed) {
      seen.add(trimmed);
    }
  };

  if (metadata && Array.isArray(metadata.sources)) {
    for (const src of metadata.sources) {
      if (src && typeof src === "object" && typeof (src as { url?: unknown }).url === "string") {
        addUrl((src as { url: string }).url);
      }
    }
  }
  if (metadata) {
    for (const seed of readMetadataStringArray(metadata.seedLinks)) {
      addUrl(seed);
    }
  }
  for (const url of extractUrlsFromText(item.payloadText)) {
    addUrl(url);
  }
  for (const url of extractUrlsFromText(resultText)) {
    addUrl(url);
  }
  return [...seen];
}

function formatDeferredDetailBlock(
  item: DigestDeferredSnapshotItem,
  title: string,
  links: string[],
  resultText: string | undefined
): string {
  const label = formatDeferredSourceLabel(item.sourceType);
  const lines: string[] = [
    `#${item.index} [${label}] ${title}`,
    `摘要：${item.summary}`
  ];
  const fullBody = resultText?.trim() || item.payloadText.trim();
  if (fullBody && fullBody !== item.summary.trim()) {
    lines.push(`详情：\n${fullBody}`);
  }
  if (links.length > 0) {
    lines.push(`参考链接：${links.join(" | ")}`);
  }
  if (item.reason.trim()) {
    lines.push(`转入原因：${item.reason.trim()}`);
  }
  return lines.join("\n");
}

function formatCaptureDetailBlock(
  entry: DigestEntryPayload,
  capture: CaptureRecord | undefined
): string {
  const title = capture?.title ?? entry.title ?? entry.captureId;
  const links = capture
    ? capture.originalLinks.map((l) => l.url)
    : entry.originalLinks;
  const summary = capture?.summary ?? entry.summary;
  const keyPoints = capture?.keyPoints ?? entry.keyPoints;
  const rawAnnotations = capture?.rawAnnotations ?? entry.rawAnnotations;
  const meta = capture?.extractMetadata;

  const lines: string[] = [`#${entry.index} ${title}`];
  if (summary) {
    lines.push(`核心摘要：${summary}`);
  }
  if (keyPoints.length > 0) {
    lines.push(`核心要点：\n${keyPoints.map((p) => `- ${p}`).join("\n")}`);
  }
  lines.push(`原链：${links.length > 0 ? links.join(" | ") : "无（纯文本记录）"}`);
  lines.push(
    `原始批注：${rawAnnotations.length > 0 ? rawAnnotations.join(" / ") : "无"}`
  );

  if (meta?.visualFindings && meta.visualFindings.length > 0) {
    lines.push(`画面发现：\n${meta.visualFindings.map((v) => `- ${v}`).join("\n")}`);
  }

  const transcript =
    meta?.transcript ??
    meta?.subtitles ??
    meta?.asrTranscript ??
    meta?.forwardTranscript;
  if (transcript) {
    lines.push(`字幕 / 原话详情：\n${transcript}`);
  }

  if (meta?.chapters && meta.chapters.length > 0) {
    lines.push(
      `章节细节：\n${meta.chapters
        .map((ch) =>
          `- ${ch.startTime ? `[${ch.startTime}] ` : ""}${ch.title}${ch.summary ? `：${ch.summary}` : ""}`
        )
        .join("\n")}`
    );
  }

  if (meta?.extractedPages && meta.extractedPages.length > 0) {
    const pageTexts = meta.extractedPages
      .map((p) => p.textContent)
      .filter((t): t is string => Boolean(t));
    if (pageTexts.length > 0) {
      lines.push(`提取正文详情：\n${pageTexts.join("\n")}`);
    }
  }

  if (capture?.extractedContent && !transcript) {
    lines.push(`提取内容详情：\n${capture.extractedContent}`);
  }

  if (capture?.rawText) {
    lines.push(`原始输入：\n${capture.rawText}`);
  }

  return lines.join("\n");
}

function formatArchiveMatchReferenceBlock(matches: KnowledgeSearchResult[]): string {
  const lines = ["相关历史收藏参考："];
  for (const match of matches) {
    const c = match.capture;
    const title = c.title ?? c.id;
    const timestamp = new Date(c.createdAtMs).toISOString();
    const links =
      c.originalLinks.length > 0
        ? c.originalLinks.map((l) => l.url).join(" | ")
        : "无";
    const annotations =
      c.rawAnnotations.length > 0 ? c.rawAnnotations.join(" / ") : "无";
    const summary = c.summary ?? c.rawText.slice(0, 120);
    lines.push(
      `- [${timestamp}] ${title}\n  摘要：${summary}\n  原链：${links}\n  当时批注：${annotations}`
    );
  }
  return lines.join("\n");
}

function responseHasProvenance(
  replyText: string,
  links: string[],
  annotations: string[],
  extraSnippets: string[]
): boolean {
  const hasLinks = links.length === 0 || links.every((url) => replyText.includes(url));
  const hasAnnotations =
    annotations.length === 0 ||
    annotations.some((ann) => replyText.includes(ann));
  const hasExtras =
    extraSnippets.length === 0 ||
    extraSnippets.some((snippet) => replyText.includes(snippet));
  return hasLinks && hasAnnotations && hasExtras;
}

export class DirectiveHandler {
  private readonly db: WorkspaceDatabase;
  private readonly archive: MarkdownArchive;
  private readonly profileStore: ProfileStore;
  private readonly knowledgeIndex: KnowledgeIndex;
  private readonly captureDigestor: CaptureDigestor;
  private readonly researchRunner?: ResearchRunner;
  private readonly channel: ChannelPort;
  private readonly modelGateway: ModelGateway;
  private readonly clock: Clock;
  private readonly isStopped: () => boolean;

  constructor(deps: {
    db: WorkspaceDatabase;
    archive: MarkdownArchive;
    profileStore: ProfileStore;
    knowledgeIndex: KnowledgeIndex;
    captureDigestor: CaptureDigestor;
    researchRunner?: ResearchRunner;
    channel: ChannelPort;
    modelGateway: ModelGateway;
    clock: Clock;
    isStopped?: () => boolean;
  }) {
    this.db = deps.db;
    this.archive = deps.archive;
    this.profileStore = deps.profileStore;
    this.knowledgeIndex = deps.knowledgeIndex;
    this.captureDigestor = deps.captureDigestor;
    this.researchRunner = deps.researchRunner;
    this.channel = deps.channel;
    this.modelGateway = deps.modelGateway;
    this.clock = deps.clock;
    this.isStopped = deps.isStopped ?? (() => false);
  }

  async handle(
    sourceMessage: ChannelInboundMessage,
    directiveText: string
  ): Promise<void> {
    if (this.isStopped()) {
      return;
    }

    const target = toChannelReplyTarget(sourceMessage);

    // 1. Profile edit directive
    const profileEditResult = this.profileStore.applyDirectiveEdit(directiveText);
    if (profileEditResult.matched && profileEditResult.replyText) {
      await this.channel.sendText(target, profileEditResult.replyText);
      return;
    }

    // 2. Digest #N follow-up directive
    const digestDirective = parseDigestItemDirective(directiveText);
    if (digestDirective) {
      await this.handleDigestItemDirective(
        sourceMessage,
        target,
        directiveText,
        digestDirective
      );
      return;
    }

    // 3. Freeform deep web research directive
    const researchDirective = parseResearchDirective(directiveText);
    if (researchDirective && this.researchRunner) {
      await this.researchRunner.startResearch({
        sourceMessage,
        target,
        query: researchDirective.query
      });
      return;
    }

    // 4. Freeform Knowledge Archive Q&A / general Directive
    const profileContext = formatProfileContext(this.profileStore.load());
    const searchQuery = extractArchiveQueryText(directiveText);
    const matches = this.knowledgeIndex.search(searchQuery, {
      limit: 5,
      minScore: 0.08
    });
    const archiveHints = this.knowledgeIndex.formatHitsAsArchiveHints(matches);
    const archiveMatches: ArchiveMatchSummary[] = matches.map((m) => ({
      captureId: m.capture.id,
      title: m.capture.title,
      originalLinks: m.capture.originalLinks.map((l) => l.url),
      summary: m.capture.summary,
      keyPoints: m.capture.keyPoints,
      rawAnnotations: m.capture.rawAnnotations,
      tags: m.capture.tags,
      createdAtMs: m.capture.createdAtMs,
      score: m.score
    }));

    const snapshot = this.db.getLatestDigestSnapshot({
      channelId: sourceMessage.channelId,
      conversationId: sourceMessage.conversationId
    });

    const response = await this.modelGateway.replyDirective({
      text: directiveText,
      channelId: sourceMessage.channelId,
      conversationId: sourceMessage.conversationId,
      recentDigestEntries: snapshot?.entries,
      archiveHints: archiveHints.length > 0 ? archiveHints : undefined,
      archiveMatches: archiveMatches.length > 0 ? archiveMatches : undefined,
      noArchiveMatch: matches.length === 0 ? true : undefined,
      profileContext
    });
    if (this.isStopped()) {
      return;
    }
    this.db.recordUsage(
      "replyDirective",
      response.usage,
      this.clock.now().getTime()
    );

    let replyText = response.data.replyText;
    if (matches.length === 0 && isHistoryRecallQuestion(directiveText)) {
      if (!/(?:未找到|没有找到|没找到|未检索到|没有检索到|无相关|找不到|不存在)/.test(replyText)) {
        replyText = `在历史知识库中未找到与「${searchQuery}」相关的已归档记录，无法回忆其内容（未编造记忆）。你可以换个关键词再试，或发送「看看」查看最新 Digest。`;
      }
    } else if (matches.length > 0) {
      const top = matches[0].capture;
      const topLinks = top.originalLinks.map((l) => l.url);
      if (!responseHasProvenance(replyText, topLinks, top.rawAnnotations, [])) {
        replyText = `${replyText}\n\n${formatArchiveMatchReferenceBlock(matches)}`;
      }
    }

    await this.channel.sendText(target, replyText);
  }

  private async handleDigestItemDirective(
    sourceMessage: ChannelInboundMessage,
    target: ChannelTarget,
    directiveText: string,
    parsed: ParsedDigestItemDirective
  ): Promise<void> {
    const snapshot = this.db.getLatestDigestSnapshot({
      channelId: sourceMessage.channelId,
      conversationId: sourceMessage.conversationId
    });

    const snapshotItems: DigestSnapshotItem[] =
      snapshot?.items ??
      snapshot?.entries.map((entry) => ({ kind: "capture" as const, ...entry })) ??
      [];

    if (!snapshot || snapshotItems.length === 0) {
      await this.channel.sendText(
        target,
        "目前还没有可用的 Digest 编号快照，请先发送「看看」或「今天攒了啥」拉取一次 Digest 后，再使用 #1、#2 等编号追问。"
      );
      return;
    }

    const matchedItem = snapshotItems.find((item) => item.index === parsed.index);
    if (!matchedItem) {
      const rangeLabel = formatIndexRange(snapshotItems.map((item) => item.index));
      await this.channel.sendText(
        target,
        `当前最近一次 Digest 共有 ${snapshotItems.length} 条（编号 ${rangeLabel}），没有找到 #${parsed.index}。请检查编号后重试，或发送「看看」拉取最新 Digest。`
      );
      return;
    }

    if (matchedItem.kind === "deferred_notification") {
      await this.handleDeferredDigestItemDirective(
        sourceMessage,
        target,
        directiveText,
        parsed,
        snapshot,
        matchedItem
      );
      return;
    }

    const entry: DigestEntryPayload = matchedItem;
    const capture = this.db.getCaptureById(entry.captureId);

    if (parsed.mode === "research" && this.researchRunner) {
      await this.researchRunner.startResearch({
        sourceMessage,
        target,
        query: parsed.instruction,
        digestEntry: entry,
        capture
      });
      return;
    }

    if (parsed.mode === "visual_reinspect") {
      if (!capture) {
        await this.channel.sendText(
          target,
          `未在 Workspace 中找到 #${parsed.index} 对应的完整记录（${entry.captureId}），无法执行画面重检。`
        );
        return;
      }

      await this.handleDigestItemDirectiveVisual(
        target,
        entry.index,
        entry.title ?? capture.id,
        entry.summary,
        capture,
        parsed.instruction
      );
      return;
    }

    const markdownContent = capture ? this.archive.readCapture(capture) : undefined;
    const profileContext = formatProfileContext(this.profileStore.load());

    const detailBlock = formatCaptureDetailBlock(entry, capture);
    const links = capture
      ? capture.originalLinks.map((l) => l.url)
      : entry.originalLinks;
    const rawAnnotations = capture?.rawAnnotations ?? entry.rawAnnotations;
    const keyPoints = capture?.keyPoints ?? entry.keyPoints;
    const extractedSnippets: string[] = [];
    if (capture?.extractMetadata?.extractedPages) {
      for (const page of capture.extractMetadata.extractedPages) {
        if (page.textContent) {
          extractedSnippets.push(page.textContent);
        }
      }
    }
    const transcript =
      capture?.extractMetadata?.transcript ??
      capture?.extractMetadata?.subtitles ??
      capture?.extractMetadata?.asrTranscript ??
      capture?.extractMetadata?.forwardTranscript;
    if (transcript) {
      extractedSnippets.push(transcript);
    }
    if (capture?.extractMetadata?.chapters && capture.extractMetadata.chapters.length > 0) {
      extractedSnippets.push(capture.extractMetadata.chapters[0].title);
    }

    const archiveHints = [detailBlock];
    let replyText = "";
    try {
      const response = await this.modelGateway.replyDirective({
        text: directiveText,
        channelId: sourceMessage.channelId,
        conversationId: sourceMessage.conversationId,
        recentDigestEntries: snapshot.entries,
        targetDigestEntry: entry,
        targetCapture: capture
          ? { ...capture, markdownContent }
          : undefined,
        archiveHints,
        profileContext
      });
      if (this.isStopped()) {
        return;
      }
      this.db.recordUsage(
        "replyDirective",
        response.usage,
        this.clock.now().getTime()
      );
      replyText = response.data.replyText;
    } catch {
      if (this.isStopped()) {
        return;
      }
      await this.channel.sendText(target, detailBlock);
      return;
    }

    const needsDetailBlock =
      !responseHasProvenance(
        replyText,
        links,
        rawAnnotations,
        [...keyPoints.slice(0, 1), ...extractedSnippets.slice(0, 1)]
      );

    if (needsDetailBlock) {
      replyText = `${replyText}\n\n${detailBlock}`;
    }

    await this.channel.sendText(target, replyText);
  }

  private async handleDeferredDigestItemDirective(
    sourceMessage: ChannelInboundMessage,
    target: ChannelTarget,
    directiveText: string,
    parsed: ParsedDigestItemDirective,
    snapshot: DigestSnapshot,
    item: DigestDeferredSnapshotItem
  ): Promise<void> {
    const task = item.taskId ? this.db.getTaskById(item.taskId) : undefined;
    const meta = task?.metadata;
    const linkedCaptureId =
      typeof meta?.captureId === "string" && meta.captureId.trim().length > 0
        ? meta.captureId.trim()
        : undefined;
    const linkedCapture = linkedCaptureId
      ? this.db.getCaptureById(linkedCaptureId)
      : undefined;
    const title = task?.title ?? item.title ?? task?.id ?? item.deferredNotificationId;
    const links = collectDeferredTaskLinks(item, meta, task?.resultText);
    const keyFindings = readMetadataStringArray(meta?.keyFindings);

    if (parsed.mode === "research" && this.researchRunner) {
      await this.researchRunner.startResearch({
        sourceMessage,
        target,
        query: parsed.instruction,
        capture: linkedCapture,
        sourceTaskId: task?.id,
        digestContext: {
          index: item.index,
          captureId: linkedCapture?.id ?? task?.id ?? item.deferredNotificationId,
          title,
          summary: item.summary,
          originalLinks: links,
          rawAnnotations: [item.payloadText],
          keyPoints: keyFindings
        }
      });
      return;
    }

    if (parsed.mode === "visual_reinspect") {
      if (linkedCapture) {
        await this.handleDigestItemDirectiveVisual(
          target,
          item.index,
          title,
          item.summary,
          linkedCapture,
          parsed.instruction
        );
        return;
      }
      await this.channel.sendText(
        target,
        `#${item.index} 对应的是后台 Task 结果（「${title}」），不包含可按画面重检的本地视频或图片附件。`
      );
      return;
    }

    const detailBlock = formatDeferredDetailBlock(item, title, links, task?.resultText);
    const profileContext = formatProfileContext(this.profileStore.load());
    let replyText = "";
    try {
      const response = await this.modelGateway.replyDirective({
        text: directiveText,
        channelId: sourceMessage.channelId,
        conversationId: sourceMessage.conversationId,
        recentDigestEntries: snapshot.entries,
        targetCapture: linkedCapture,
        archiveHints: [detailBlock],
        profileContext
      });
      if (this.isStopped()) {
        return;
      }
      this.db.recordUsage(
        "replyDirective",
        response.usage,
        this.clock.now().getTime()
      );
      replyText = response.data.replyText;
    } catch {
      if (this.isStopped()) {
        return;
      }
      await this.channel.sendText(target, detailBlock);
      return;
    }

    const expectedSnippets = [
      title,
      ...keyFindings.slice(0, 1),
      ...(item.summary ? [item.summary.slice(0, 40)] : [])
    ];
    const hasIndexRef = replyText.includes(`#${item.index}`);
    if (
      !hasIndexRef ||
      !responseHasProvenance(replyText, links, [], expectedSnippets)
    ) {
      replyText = `${replyText}\n\n${detailBlock}`;
    }

    await this.channel.sendText(target, replyText);
  }

  private async handleDigestItemDirectiveVisual(
    target: ChannelTarget,
    index: number,
    fallbackTitle: string,
    fallbackSummary: string | undefined,
    capture: CaptureRecord,
    instruction: string
  ): Promise<void> {
    const visionResult = await this.captureDigestor.redigestCaptureWithVision(
      capture.id,
      instruction
    );
    if (!visionResult || this.isStopped()) {
      return;
    }
    if (visionResult.status === "updated") {
      const updated = visionResult.capture;
      const links = updated.originalLinks.map((l) => l.url);
      const lines: string[] = [
        `已按画面重新核实 #${index}「${updated.title ?? fallbackTitle}」：`
      ];
      if (updated.summary) {
        lines.push(`更新结论：${updated.summary}`);
      }
      if (visionResult.visualFindings.length > 0) {
        lines.push(
          `画面发现：\n${visionResult.visualFindings.map((f) => `- ${f}`).join("\n")}`
        );
      }
      if (updated.keyPoints.length > 0) {
        lines.push(
          `核心要点：\n${updated.keyPoints.map((p) => `- ${p}`).join("\n")}`
        );
      }
      lines.push(`原链：${links.length > 0 ? links.join(" | ") : "无"}`);
      if (updated.rawAnnotations.length > 0) {
        lines.push(`原始批注：${updated.rawAnnotations.join(" / ")}`);
      }
      await this.channel.sendText(target, lines.join("\n"));
      return;
    }

    const title = capture.title ?? fallbackTitle;
    const reason = visionResult.errorReason ?? "未能获取有效画面信息";
    const lines = [
      `无法按画面重新核实 #${index}「${title}」：${reason}。`,
      "当前仍保留原有文字摘要，未编造任何画面信息。"
    ];
    const existingSummary = capture.summary ?? fallbackSummary;
    if (existingSummary) {
      lines.push(`现有摘要：${existingSummary}`);
    }
    await this.channel.sendText(target, lines.join("\n"));
  }
}

import { randomUUID } from "node:crypto";
import type {
  CaptureExtractMetadata,
  CaptureLink,
  CaptureRecord,
  CaptureSourceItem,
  ChannelInboundMessage,
  ExtractionQuality,
  OwnerProfile,
  RelatedCaptureCandidate,
  RelatedCaptureReference
} from "../domain/types.js";
import {
  extractShareCardsFromSourceItems,
  ExtractorRegistry,
  type ExtractedPageInfo,
  type ShareCardMetadata
} from "../extractors/registry.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type {
  ExternalToolsPort,
  ExtractedKeyframe
} from "../ports/external-tools.js";
import type {
  ModelGateway,
  ProfileUpdateCandidate
} from "../ports/model-gateway.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import type { KnowledgeIndex } from "../workspace/knowledge-index.js";
import type { MarkdownArchive } from "../workspace/markdown-archive.js";
import {
  formatProfileContext,
  GENERIC_PROFILE_TOPICS,
  type ProfileStore
} from "../workspace/profile-store.js";

const URL_REGEX = /https?:\/\/[^\s<>"')\]\}]+/gi;
const TRAILING_PUNCT_REGEX = /[.,;!?，。！？；：）】》]+$/;

export function extractLinksFromMessage(message: ChannelInboundMessage): CaptureLink[] {
  const linkMap = new Map<string, CaptureLink>();

  const addLink = (url: string, title?: string) => {
    const normalized = url.replace(TRAILING_PUNCT_REGEX, "");
    if (!normalized) {
      return;
    }
    const existing = linkMap.get(normalized);
    if (!existing) {
      linkMap.set(normalized, { url: normalized, title });
    } else if (!existing.title && title) {
      existing.title = title;
    }
  };

  for (const segment of message.segments) {
    if (segment.type === "share") {
      addLink(segment.url, segment.title);
    }
  }

  for (const attachment of message.attachments ?? []) {
    if (attachment.url && attachment.kind !== "image") {
      addLink(attachment.url, attachment.title);
    }
  }

  const matches = message.text.match(URL_REGEX) ?? [];
  for (const rawUrl of matches) {
    addLink(rawUrl);
  }

  return Array.from(linkMap.values());
}

export function extractAnnotationText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutUrls = trimmed.replace(URL_REGEX, "").trim();
  if (!withoutUrls) {
    return undefined;
  }
  return trimmed;
}

export function mergeLinks(
  existing: CaptureLink[],
  incoming: CaptureLink[]
): CaptureLink[] {
  const map = new Map<string, CaptureLink>();
  for (const link of [...existing, ...incoming]) {
    const prev = map.get(link.url);
    if (!prev) {
      map.set(link.url, { ...link });
    } else if (!prev.title && link.title) {
      prev.title = link.title;
    }
  }
  return Array.from(map.values());
}

export function toSourceItem(message: ChannelInboundMessage): CaptureSourceItem {
  return {
    messageId: message.messageId,
    timestampMs: message.timestampMs,
    text: message.text,
    replyToMessageId: message.replyToMessageId,
    attachments: message.attachments,
    rawMetadata: message.rawMetadata
  };
}

const RECURRING_TOPIC_THRESHOLD = 3;

function deriveFallbackProfileCandidates(
  completed: CaptureRecord,
  recentCaptures: CaptureRecord[],
  currentProfile: OwnerProfile
): ProfileUpdateCandidate[] {
  if (completed.tags.length === 0) {
    return [];
  }

  const existingInterests = new Set(
    currentProfile.interests.map((item) => item.trim().toLowerCase())
  );
  const tagCounts = new Map<string, { display: string; count: number }>();

  for (const capture of recentCaptures) {
    const seenInCapture = new Set<string>();
    for (const rawTag of capture.tags) {
      const display = rawTag.trim();
      const norm = display.toLowerCase();
      if (
        norm.length < 2 ||
        GENERIC_PROFILE_TOPICS.has(norm) ||
        seenInCapture.has(norm)
      ) {
        continue;
      }
      seenInCapture.add(norm);
      const prev = tagCounts.get(norm);
      tagCounts.set(norm, {
        display: prev?.display ?? display,
        count: (prev?.count ?? 0) + 1
      });
    }
  }

  const candidates: ProfileUpdateCandidate[] = [];
  for (const rawTag of completed.tags) {
    const norm = rawTag.trim().toLowerCase();
    if (existingInterests.has(norm)) {
      continue;
    }
    const stat = tagCounts.get(norm);
    if (stat && stat.count >= RECURRING_TOPIC_THRESHOLD) {
      candidates.push({
        field: "interests",
        action: "add",
        value: stat.display,
        confidence: 0.9,
        reason: `近 ${stat.count} 次收藏持续涉及该主题，增量补充关注领域`
      });
    }
  }

  return candidates;
}

function deriveFallbackWorthWatching(
  profile: OwnerProfile,
  candidateText: string
): string | undefined {
  if (profile.interests.length === 0 && profile.activeProjects.length === 0) {
    return undefined;
  }
  const normalizedHaystack = candidateText.toLowerCase();
  const matchedInterests = profile.interests.filter((interest) =>
    normalizedHaystack.includes(interest.trim().toLowerCase())
  );
  const matchedProjects = profile.activeProjects.filter((project) =>
    normalizedHaystack.includes(project.trim().toLowerCase())
  );

  const reasons: string[] = [];
  if (matchedInterests.length > 0) {
    reasons.push(`命中关注领域：${matchedInterests.join("、")}`);
  }
  if (matchedProjects.length > 0) {
    reasons.push(`关联在研项目：${matchedProjects.join("、")}`);
  }
  if (reasons.length > 0) {
    return `值得看（${reasons.join("；")}）`;
  }
  return "一般（暂未直接命中当前关注领域或项目）";
}

export interface VisualRedigestionResult {
  status: "updated" | "unavailable" | "failed" | "no_visual_source";
  capture: CaptureRecord;
  visualFindings: string[];
  errorReason?: string;
}

function formatSecondsLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function collectImageSources(capture: CaptureRecord): Array<{ url?: string; title?: string }> {
  const images: Array<{ url?: string; title?: string }> = [];
  for (const item of capture.sourceItems) {
    for (const att of item.attachments ?? []) {
      if (att.kind === "image" && att.url) {
        images.push({ url: att.url, title: att.title });
      }
    }
  }
  return images;
}

export class CaptureDigestor {
  private readonly db: WorkspaceDatabase;
  private readonly archive: MarkdownArchive;
  private readonly profileStore: ProfileStore;
  private readonly knowledgeIndex: KnowledgeIndex;
  private readonly modelGateway: ModelGateway;
  private readonly externalTools: ExternalToolsPort;
  private readonly clock: Clock;
  private readonly channel?: ChannelPort;
  private readonly extractorRegistry: ExtractorRegistry;
  private readonly maxForwardDepth?: number;
  private isStopped = false;

  constructor(deps: {
    db: WorkspaceDatabase;
    archive: MarkdownArchive;
    profileStore: ProfileStore;
    knowledgeIndex: KnowledgeIndex;
    modelGateway: ModelGateway;
    externalTools: ExternalToolsPort;
    clock: Clock;
    channel?: ChannelPort;
    extractorRegistry?: ExtractorRegistry;
    maxForwardDepth?: number;
  }) {
    this.db = deps.db;
    this.archive = deps.archive;
    this.profileStore = deps.profileStore;
    this.knowledgeIndex = deps.knowledgeIndex;
    this.modelGateway = deps.modelGateway;
    this.externalTools = deps.externalTools;
    this.clock = deps.clock;
    this.channel = deps.channel;
    this.extractorRegistry = deps.extractorRegistry ?? new ExtractorRegistry();
    this.maxForwardDepth = deps.maxForwardDepth;
  }

  markStopped(): void {
    this.isStopped = true;
  }

  createCaptureSync(messages: ChannelInboundMessage[]): CaptureRecord {
    const first = messages[0];
    const captureId = `cap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAtMs = this.clock.now().getTime();
    const originalLinks = mergeLinks(
      [],
      messages.flatMap((m) => extractLinksFromMessage(m))
    );
    const rawAnnotations = messages
      .map((m) => extractAnnotationText(m.text))
      .filter((item): item is string => Boolean(item));
    const rawText = messages.map((m) => m.text.trim()).filter(Boolean).join("\n");
    const sourceItems = messages.map(toSourceItem);
    const markdownPath = this.archive.computeCaptureRelativePath(
      captureId,
      createdAtMs
    );

    const capture = this.db.createCapture({
      id: captureId,
      channelId: first.channelId,
      conversationId: first.conversationId,
      ownerId: first.senderId,
      originalLinks,
      rawAnnotations,
      rawText,
      sourceItems,
      markdownPath,
      createdAtMs
    });

    this.archive.writeCapture(capture);
    return capture;
  }

  appendMessagesToCapture(
    captureId: string,
    messages: ChannelInboundMessage[]
  ): CaptureRecord {
    const existing = this.db.getCaptureById(captureId);
    if (!existing) {
      throw new Error(`Cannot append to missing capture: ${captureId}`);
    }

    const existingIds = new Set(existing.sourceItems.map((i) => i.messageId));
    const novelMessages = messages.filter((m) => !existingIds.has(m.messageId));
    if (novelMessages.length === 0) {
      return existing;
    }

    const updatedLinks = mergeLinks(
      existing.originalLinks,
      novelMessages.flatMap((m) => extractLinksFromMessage(m))
    );
    const addedAnnotations = novelMessages
      .map((m) => extractAnnotationText(m.text))
      .filter((item): item is string => Boolean(item));
    const updatedAnnotations = [...existing.rawAnnotations, ...addedAnnotations];
    const updatedSourceItems = [
      ...existing.sourceItems,
      ...novelMessages.map(toSourceItem)
    ];
    const updatedRawText = updatedSourceItems
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join("\n");
    const updatedAtMs = this.clock.now().getTime();
    const markdownPath =
      existing.markdownPath ??
      this.archive.computeCaptureRelativePath(existing.id, existing.createdAtMs);

    const updated = this.db.appendCaptureItems({
      captureId: existing.id,
      originalLinks: updatedLinks,
      rawAnnotations: updatedAnnotations,
      rawText: updatedRawText,
      sourceItems: updatedSourceItems,
      markdownPath,
      updatedAtMs
    });

    this.archive.writeCapture(updated);
    return updated;
  }

  async digestCapture(captureId: string): Promise<CaptureRecord | undefined> {
    if (this.isStopped) {
      return undefined;
    }
    const current = this.db.getCaptureById(captureId);
    if (!current) {
      return undefined;
    }

    const shareCards: ShareCardMetadata[] = extractShareCardsFromSourceItems(
      current.sourceItems
    );
    const initialProfile = this.profileStore.load();
    const initialProfileContext = formatProfileContext(initialProfile);

    const extraction = await this.extractorRegistry.extract({
      capture: current,
      links: current.originalLinks,
      sourceItems: current.sourceItems,
      shareCards,
      channel: this.channel,
      modelGateway: this.modelGateway,
      externalTools: this.externalTools,
      profile: initialProfile,
      profileContext: initialProfileContext,
      recordUsage: (operation, usage) => {
        if (!this.isStopped) {
          this.db.recordUsage(operation, usage, this.clock.now().getTime());
        }
      },
      clock: this.clock,
      maxForwardDepth: this.maxForwardDepth
    });

    let extractionQuality: ExtractionQuality = extraction.extractionQuality;
    const extractionMethod = extraction.extractionMethod;
    const extractionErrors: string[] = extraction.extractionError
      ? [extraction.extractionError]
      : [];
    const extractedPages: ExtractedPageInfo[] = [...extraction.extractedPages];

    if (this.isStopped) {
      return undefined;
    }

    // Re-read in case late quote-reply annotations arrived while running extractors.
    const latest = this.db.getCaptureById(captureId);
    if (!latest) {
      return undefined;
    }

    const latestShareCards = extractShareCardsFromSourceItems(latest.sourceItems);
    const mergedLinks = mergeLinks(
      latest.originalLinks,
      extraction.discoveredLinks
    );

    const extractedContent = extraction.extractedContent;

    let title =
      extraction.suggestedTitle ??
      mergedLinks[0]?.title ??
      latestShareCards[0]?.title ??
      (latest.rawAnnotations[0]?.slice(0, 40) || "Untitled Capture");
    const shareCardSummaries = latestShareCards
      .map((c) => [c.title, c.summary].filter(Boolean).join("："))
      .filter(Boolean);
    const fallbackSummaryParts = [
      latest.rawAnnotations.join("；"),
      ...shareCardSummaries
    ].filter(Boolean);
    let summary =
      fallbackSummaryParts.join(" | ") ||
      mergedLinks.map((l) => l.url).join(", ") ||
      latest.rawText;
    let keyPoints: string[] = [
      ...latest.rawAnnotations,
      ...latestShareCards
        .flatMap((c) => [
          c.summary ? `卡片摘要：${c.summary}` : undefined,
          c.imageUrl ? `卡片封面：${c.imageUrl}` : undefined
        ])
        .filter((item): item is string => Boolean(item))
    ];
    let tags: string[] = [];
    let worthWatching: string | undefined;
    let modelProvidedRelations: RelatedCaptureReference[] | undefined;
    let modelProvidedMetadata: CaptureExtractMetadata | undefined;

    const liveProfile = this.profileStore.load();
    const profileContext = formatProfileContext(liveProfile);
    const extractedText = [
      extractedContent ?? "",
      ...extractedPages.map((page) =>
        [page.title ?? "", page.summary ?? "", page.textContent ?? ""]
          .filter(Boolean)
          .join(" ")
      )
    ]
      .filter(Boolean)
      .join("\n");
    const preRelatedCandidates = this.knowledgeIndex.findRelatedCandidates(
      {
        excludeCaptureId: latest.id,
        title: mergedLinks[0]?.title ?? latestShareCards[0]?.title,
        rawAnnotations: latest.rawAnnotations,
        rawText: [latest.rawText, extractedText].filter(Boolean).join("\n")
      },
      3
    );

    const initialExtractionError =
      extractionErrors.length > 0
        ? Array.from(new Set(extractionErrors)).join("；")
        : undefined;

    const mergedInputMetadata: CaptureExtractMetadata | undefined = (() => {
      const combined: CaptureExtractMetadata = {
        ...(latest.extractMetadata ?? {}),
        ...(extraction.extractMetadata ?? {})
      };
      return Object.keys(combined).length > 0 ? combined : undefined;
    })();

    const usePrecomputedDigest =
      extraction.precomputedDigest !== undefined &&
      extraction.extractorRuns.length === 1;

    if (usePrecomputedDigest && extraction.precomputedDigest) {
      const pre = extraction.precomputedDigest;
      title = pre.title || title;
      summary = pre.summary || summary;
      keyPoints = pre.keyPoints ?? keyPoints;
      tags = pre.tags ?? [];
      modelProvidedRelations = pre.relatedCaptures;
      modelProvidedMetadata = pre.extractMetadata;
      worthWatching =
        pre.worthWatching ??
        deriveFallbackWorthWatching(
          liveProfile,
          [title, summary, ...keyPoints, ...tags, latest.rawText, extractedText].join("\n")
        );
    } else {
      try {
        const response = await this.modelGateway.digestCapture({
          captureId: latest.id,
          rawText: latest.rawText,
          annotations: latest.rawAnnotations,
          links: mergedLinks,
          extractedPages: extractedPages.length > 0 ? extractedPages : undefined,
          ...(extractedContent ? { extractedContent } : {}),
          ...(extractionMethod ? { extractionMethod } : {}),
          extractionQuality,
          ...(initialExtractionError
            ? { extractionError: initialExtractionError }
            : {}),
          ...(latestShareCards.length > 0 ? { shareCards: latestShareCards } : {}),
          sourceItems: latest.sourceItems,
          profileContext,
          profile: liveProfile,
          relatedCandidates:
            preRelatedCandidates.length > 0 ? preRelatedCandidates : undefined,
          extractMetadata: mergedInputMetadata
        });

        if (this.isStopped) {
          return undefined;
        }

        this.db.recordUsage("digestCapture", response.usage, this.clock.now().getTime());
        title = response.data.title || title;
        summary = response.data.summary || summary;
        keyPoints = response.data.keyPoints ?? keyPoints;
        tags = response.data.tags ?? [];
        modelProvidedRelations = response.data.relatedCaptures;
        modelProvidedMetadata = response.data.extractMetadata;
        worthWatching =
          response.data.worthWatching ??
          deriveFallbackWorthWatching(
            liveProfile,
            [title, summary, ...keyPoints, ...tags, latest.rawText, extractedText].join("\n")
          );
      } catch (error) {
        if (this.isStopped) {
          return undefined;
        }
        extractionQuality = "limited";
        const modelReason =
          error instanceof Error ? error.message : String(error);
        if (modelReason) {
          extractionErrors.push(`摘要模型异常: ${modelReason}`);
        }
        worthWatching = deriveFallbackWorthWatching(
          liveProfile,
          [title, summary, ...keyPoints, latest.rawText, extractedText].join("\n")
        );
      }
    }

    const finalExtractionError =
      extractionErrors.length > 0
        ? Array.from(new Set(extractionErrors)).join("；")
        : undefined;

    const finalCandidates = this.mergeRelatedCandidates(
      preRelatedCandidates,
      this.knowledgeIndex.findRelatedCandidates(
        {
          excludeCaptureId: latest.id,
          title,
          summary,
          keyPoints,
          tags,
          rawAnnotations: latest.rawAnnotations,
          rawText: [latest.rawText, extractedText].filter(Boolean).join("\n")
        },
        3
      )
    );

    const relatedCaptures = await this.resolveRelatedCaptures({
      captureId: latest.id,
      title,
      summary,
      keyPoints,
      tags,
      annotations: latest.rawAnnotations,
      rawText: latest.rawText,
      candidates: finalCandidates,
      modelProvidedRelations
    });

    if (this.isStopped) {
      return undefined;
    }

    const markdownPath =
      latest.markdownPath ??
      this.archive.computeCaptureRelativePath(latest.id, latest.createdAtMs);

    const mergedExtractMetadata: CaptureExtractMetadata | undefined = (() => {
      const merged: CaptureExtractMetadata = {
        ...(latest.extractMetadata ?? {}),
        ...(extraction.extractMetadata ?? {}),
        ...(modelProvidedMetadata ?? {})
      };
      if (
        extraction.extractMetadata?.chapters &&
        extraction.extractMetadata.chapters.length > 0 &&
        (!modelProvidedMetadata?.chapters ||
          modelProvidedMetadata.chapters.length === 0)
      ) {
        merged.chapters = extraction.extractMetadata.chapters;
      }
      if (extractedPages.length > 0) {
        merged.extractedPages = extractedPages;
      }
      if (
        extractedContent &&
        extractionMethod?.includes("qq_forward") &&
        !merged.forwardTranscript
      ) {
        merged.forwardTranscript = extractedContent;
      }
      return Object.keys(merged).length > 0 ? merged : undefined;
    })();

    const completed = this.db.completeCapture({
      captureId: latest.id,
      extractionQuality,
      ...(extractionMethod ? { extractionMethod } : {}),
      ...(extractedContent ? { extractedContent } : {}),
      ...(finalExtractionError ? { extractionError: finalExtractionError } : {}),
      title,
      summary,
      keyPoints,
      tags,
      worthWatching,
      relatedCaptures,
      extractMetadata: mergedExtractMetadata,
      markdownPath,
      digestedAtMs: this.clock.now().getTime()
    });

    this.knowledgeIndex.indexCapture(completed);
    this.archive.writeCapture(completed);
    if (extractionQuality === "full") {
      await this.maybeApplyCautiousProfileUpdates(completed, liveProfile);
    }
    return completed;
  }

  async redigestCaptureWithVision(
    captureId: string,
    instruction?: string
  ): Promise<VisualRedigestionResult | undefined> {
    if (this.isStopped) {
      return undefined;
    }
    const capture = this.db.getCaptureById(captureId);
    if (!capture) {
      return undefined;
    }

    const bilibiliLinks = capture.originalLinks.filter((l) =>
      /(?:bilibili\.com|b23\.tv)/i.test(l.url)
    );
    const otherLinks = capture.originalLinks.filter(
      (l) => !/(?:bilibili\.com|b23\.tv)/i.test(l.url)
    );
    const candidateLinks = [...bilibiliLinks, ...otherLinks];
    const imageSources = collectImageSources(capture);

    if (candidateLinks.length === 0 && imageSources.length === 0) {
      return {
        status: "no_visual_source",
        capture,
        visualFindings: [],
        errorReason: "该条目为纯文本记录，不包含视频链接或图片附件"
      };
    }

    const frames: ExtractedKeyframe[] = [];
    const visualFindings: string[] = [];
    let extractionAttempted = false;
    let failureReason: string | undefined;
    const contextText = [capture.title, capture.summary, ...capture.rawAnnotations]
      .filter(Boolean)
      .join("\n");

    if (candidateLinks.length > 0 && this.externalTools.extractBilibiliKeyframes) {
      extractionAttempted = true;
      for (const link of candidateLinks) {
        try {
          const result = await this.externalTools.extractBilibiliKeyframes(link.url, {
            instruction,
            ...(capture.extractMetadata?.durationSeconds !== undefined
              ? { durationSeconds: capture.extractMetadata.durationSeconds }
              : {})
          });
          if (this.isStopped) {
            return undefined;
          }
          if (result && result.frames.length > 0) {
            frames.push(...result.frames);
            break;
          }
          if (result?.errorReason) {
            failureReason = result.errorReason;
          }
        } catch (err) {
          failureReason = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (frames.length > 0) {
      if (this.modelGateway.analyzeImage) {
        for (const frame of frames.slice(0, 8)) {
          const analyzed = await this.analyzeVisualTarget({
            captureId: capture.id,
            imageUrl: frame.url,
            filePath: frame.filePath,
            dataUrl: frame.dataUrl,
            base64: frame.base64,
            mimeType: frame.mimeType,
            prompt: instruction,
            contextText,
            annotations: capture.rawAnnotations,
            timestampSeconds: frame.timestampSeconds
          });
          if (this.isStopped) {
            return undefined;
          }
          if (analyzed.finding) {
            visualFindings.push(analyzed.finding);
          } else if (analyzed.errorReason) {
            failureReason = analyzed.errorReason;
          }
        }
      }

      if (visualFindings.length === 0) {
        for (const frame of frames) {
          if (frame.caption) {
            const tsPrefix =
              frame.timestampSeconds !== undefined
                ? `[${formatSecondsLabel(frame.timestampSeconds)}] `
                : "";
            visualFindings.push(`${tsPrefix}${frame.caption}`);
          }
        }
      }
    }

    if (imageSources.length > 0 && this.modelGateway.analyzeImage) {
      extractionAttempted = true;
      for (const img of imageSources.slice(0, 6)) {
        const analyzed = await this.analyzeVisualTarget({
          captureId: capture.id,
          imageUrl: img.url,
          prompt: instruction,
          contextText,
          annotations: capture.rawAnnotations
        });
        if (this.isStopped) {
          return undefined;
        }
        if (analyzed.finding) {
          visualFindings.push(analyzed.finding);
        } else if (analyzed.errorReason) {
          failureReason = analyzed.errorReason;
        }
      }
    }

    if (frames.length === 0 && visualFindings.length === 0) {
      if (!extractionAttempted) {
        return {
          status: "unavailable",
          capture,
          visualFindings: [],
          errorReason: "当前未接入视频关键帧提取或图像视觉分析工具"
        };
      }
      return {
        status: "failed",
        capture,
        visualFindings: [],
        errorReason: failureReason ?? "未能提取到可用于画面分析的关键帧"
      };
    }

    if (
      frames.length > 0 &&
      this.modelGateway.analyzeImage &&
      visualFindings.length === 0 &&
      failureReason
    ) {
      return {
        status: "failed",
        capture,
        visualFindings: [],
        errorReason: `视觉模型分析失败：${failureReason}`
      };
    }

    const nowMs = this.clock.now().getTime();
    const liveProfile = this.profileStore.load();
    const profileContext = formatProfileContext(liveProfile);
    const nextMetadataBase: CaptureExtractMetadata = {
      ...(capture.extractMetadata ?? {}),
      visualFindings:
        visualFindings.length > 0
          ? visualFindings
          : capture.extractMetadata?.visualFindings,
      keyframeCount: frames.length > 0 ? frames.length : capture.extractMetadata?.keyframeCount,
      forceVisualInspectedAtMs: nowMs
    };

    let title = capture.title ?? "Untitled Capture";
    let summary = capture.summary ?? capture.rawText;
    let keyPoints = [...capture.keyPoints];
    let tags = [...capture.tags];
    let worthWatching = capture.worthWatching;
    let finalMetadata = nextMetadataBase;

    const updatedExtractionMethod =
      frames.length > 0
        ? capture.extractionMethod
          ? capture.extractionMethod.includes("keyframes")
            ? capture.extractionMethod
            : `${capture.extractionMethod}+keyframes`
          : "bilibili_keyframes"
        : capture.extractionMethod;

    try {
      const response = await this.modelGateway.digestCapture({
        captureId: capture.id,
        rawText: capture.rawText,
        annotations: capture.rawAnnotations,
        links: capture.originalLinks,
        extractedPages: capture.extractMetadata?.extractedPages,
        ...(capture.extractedContent
          ? { extractedContent: capture.extractedContent }
          : {}),
        ...(updatedExtractionMethod
          ? { extractionMethod: updatedExtractionMethod }
          : {}),
        sourceItems: capture.sourceItems,
        profileContext,
        profile: liveProfile,
        forceVisualInspection: true,
        reinspectionInstruction: instruction,
        visualFindings: visualFindings.length > 0 ? visualFindings : undefined,
        visualKeyframes: frames.length > 0 ? frames : undefined,
        extractMetadata: nextMetadataBase
      });
      if (this.isStopped) {
        return undefined;
      }
      this.db.recordUsage("digestCapture", response.usage, this.clock.now().getTime());

      title = response.data.title || title;
      summary = response.data.summary || summary;
      keyPoints = response.data.keyPoints ?? keyPoints;
      tags = response.data.tags ?? tags;
      worthWatching = response.data.worthWatching ?? worthWatching;
      if (response.data.extractMetadata) {
        finalMetadata = {
          ...nextMetadataBase,
          ...response.data.extractMetadata,
          visualFindings:
            response.data.extractMetadata.visualFindings ?? nextMetadataBase.visualFindings
        };
      }
    } catch (err) {
      if (this.isStopped) {
        return undefined;
      }
      if (visualFindings.length === 0) {
        return {
          status: "failed",
          capture,
          visualFindings: [],
          errorReason: err instanceof Error ? err.message : String(err)
        };
      }
      summary = `画面复核补充：${visualFindings.join("；")}${summary ? `\n原摘要：${summary}` : ""}`;
      keyPoints = [...visualFindings, ...keyPoints];
    }

    const markdownPath =
      capture.markdownPath ??
      this.archive.computeCaptureRelativePath(capture.id, capture.createdAtMs);

    const updated = this.db.updateCaptureDigestion({
      captureId: capture.id,
      extractionQuality: "full",
      ...(updatedExtractionMethod
        ? { extractionMethod: updatedExtractionMethod }
        : {}),
      title,
      summary,
      keyPoints,
      tags,
      worthWatching,
      relatedCaptures: capture.relatedCaptures,
      extractMetadata: finalMetadata,
      markdownPath,
      updatedAtMs: nowMs
    });

    this.knowledgeIndex.indexCapture(updated);
    this.archive.writeCapture(updated);

    return {
      status: "updated",
      capture: updated,
      visualFindings
    };
  }

  private async analyzeVisualTarget(input: {
    captureId: string;
    imageUrl?: string;
    filePath?: string;
    dataUrl?: string;
    base64?: string;
    mimeType?: string;
    prompt?: string;
    contextText?: string;
    annotations?: string[];
    timestampSeconds?: number;
  }): Promise<{ finding?: string; errorReason?: string }> {
    if (!this.modelGateway.analyzeImage) {
      return {};
    }
    try {
      const analysis = await this.modelGateway.analyzeImage(input);
      if (this.isStopped) {
        return {};
      }
      this.db.recordUsage(
        "analyzeImage",
        analysis.usage,
        this.clock.now().getTime()
      );
      const tsPrefix =
        input.timestampSeconds !== undefined
          ? `[${formatSecondsLabel(input.timestampSeconds)}] `
          : "";
      const parts = [
        analysis.data.description,
        ...(analysis.data.keyDetails ?? []),
        analysis.data.extractedText
          ? `画面文字：${analysis.data.extractedText}`
          : ""
      ].filter(Boolean);
      return parts.length > 0
        ? { finding: `${tsPrefix}${parts.join("；")}` }
        : {};
    } catch (err) {
      return {
        errorReason: err instanceof Error ? err.message : String(err)
      };
    }
  }

  private async maybeApplyCautiousProfileUpdates(
    completed: CaptureRecord,
    liveProfile: OwnerProfile
  ): Promise<void> {
    if (this.isStopped) {
      return;
    }
    const recentCaptures = this.db.listCompletedCaptures(100);

    if (this.modelGateway.extractProfileUpdates) {
      try {
        const response = await this.modelGateway.extractProfileUpdates({
          captureId: completed.id,
          rawText: completed.rawText,
          annotations: completed.rawAnnotations,
          title: completed.title,
          summary: completed.summary,
          tags: completed.tags,
          currentProfile: liveProfile,
          recentCaptures: recentCaptures.slice(0, 15).map((item) => ({
            id: item.id,
            title: item.title,
            tags: item.tags,
            rawAnnotations: item.rawAnnotations
          }))
        });
        if (this.isStopped) {
          return;
        }
        this.db.recordUsage(
          "extractProfileUpdates",
          response.usage,
          this.clock.now().getTime()
        );
        this.profileStore.applyCautiousUpdates(response.data.candidates);
      } catch {
        // Ignore profile extraction errors; never fail capture digestion.
      }
      return;
    }

    const fallbackCandidates = deriveFallbackProfileCandidates(
      completed,
      recentCaptures,
      liveProfile
    );
    this.profileStore.applyCautiousUpdates(fallbackCandidates);
  }

  private mergeRelatedCandidates(
    primary: RelatedCaptureCandidate[],
    secondary: RelatedCaptureCandidate[]
  ): RelatedCaptureCandidate[] {
    const byId = new Map<string, RelatedCaptureCandidate>();
    for (const item of [...primary, ...secondary]) {
      const existing = byId.get(item.captureId);
      if (!existing || item.score > existing.score) {
        byId.set(item.captureId, item);
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
  }

  private async resolveRelatedCaptures(params: {
    captureId: string;
    title: string;
    summary: string;
    keyPoints: string[];
    tags: string[];
    annotations: string[];
    rawText: string;
    candidates: RelatedCaptureCandidate[];
    modelProvidedRelations?: RelatedCaptureReference[];
  }): Promise<RelatedCaptureReference[]> {
    if (params.modelProvidedRelations && params.modelProvidedRelations.length > 0) {
      return params.modelProvidedRelations;
    }

    if (params.candidates.length === 0) {
      return [];
    }

    if (this.modelGateway.evaluateRelatedCaptures) {
      try {
        const evalResponse = await this.modelGateway.evaluateRelatedCaptures({
          captureId: params.captureId,
          title: params.title,
          summary: params.summary,
          keyPoints: params.keyPoints,
          tags: params.tags,
          annotations: params.annotations,
          candidates: params.candidates
        });
        if (!this.isStopped) {
          this.db.recordUsage(
            "evaluateRelatedCaptures",
            evalResponse.usage,
            this.clock.now().getTime()
          );
        }
        if (evalResponse.data.relatedCaptures.length > 0) {
          return evalResponse.data.relatedCaptures;
        }
      } catch {
        // Fall through to deterministic heuristic relation synthesis
      }
    }

    return this.knowledgeIndex.discoverRelationsHeuristic(
      {
        title: params.title,
        summary: params.summary,
        keyPoints: params.keyPoints,
        tags: params.tags,
        rawAnnotations: params.annotations,
        rawText: params.rawText
      },
      params.candidates
    );
  }
}

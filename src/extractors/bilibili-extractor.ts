import {
  formatTimestampLabel,
  isBilibiliVideoUrl
} from "../adapters/bilibili/ytdlp-parser.js";
import { splitTranscriptIntoChunks } from "../adapters/openai/openai-model-gateway.js";
import type {
  CaptureExtractMetadata,
  CaptureLink,
  ExtractionQuality
} from "../domain/types.js";
import type {
  BilibiliComment,
  BilibiliVideoProbeResult,
  ExternalToolsPort,
  ExtractedKeyframe,
  SubtitleCue
} from "../ports/external-tools.js";
import type {
  DigestCaptureResult,
  PodcastChapterItem
} from "../ports/model-gateway.js";
import type {
  ContentExtractionResult,
  ContentExtractor,
  ExtractedPageInfo,
  ExtractorContext,
  ShareCardMetadata
} from "./registry.js";

const LONG_VIDEO_THRESHOLD_SECONDS = 1200;
const SPARSE_SPEECH_ABSOLUTE_CHARS = 20;
const SPARSE_SPEECH_NEAR_SILENT_CHARS_PER_MINUTE = 5;
const SPARSE_SPEECH_LONG_MAX_CHARS = 35;
const VISUAL_ANNOTATION_CUE_REGEX =
  /(?:画面|视觉|关键帧|抽帧|截图|录屏|白板|黑板|板书|ppt|幻灯片|屏幕|界面|图表|架构图|流程图|代码截图|图里|图中|图上|视频里.*(?:图|代码|公式|字|界面|演示|表)|看下.*(?:图|画面|屏幕|代码|界面)|(?:screen|slide|diagram|whiteboard|chart|visual|keyframe|screenshot))/i;

interface ProbeOutcome {
  probe?: BilibiliVideoProbeResult;
  hasProbeFn: boolean;
  probeFailed: boolean;
  probeError?: string;
}

interface SpeechOutcome {
  transcript: string;
  cues?: SubtitleCue[];
  source: "subtitles" | "asr" | "none";
  comments: BilibiliComment[];
  durationSeconds?: number;
  errored: boolean;
  error?: string;
}

interface VisualOutcome {
  findings: string[];
  keyframeCount: number;
  extracted: boolean;
  error?: string;
}

function hasBilibiliTools(tools: ExternalToolsPort): boolean {
  return (
    typeof tools.probeBilibiliVideo === "function" ||
    typeof tools.probeVideoMetadata === "function" ||
    typeof tools.fetchBilibiliSubtitles === "function" ||
    typeof tools.extractBilibiliAudio === "function"
  );
}

/** Detects whether Owner annotations explicitly inquire about on-screen visuals. */
export function hasExplicitVisualCue(annotations: string[]): boolean {
  return annotations.some((ann) => VISUAL_ANNOTATION_CUE_REGEX.test(ann));
}

function stripNonSpeechMarkers(transcript: string): string {
  return transcript
    .replace(/\[(?:\d{1,2}:)?\d{2}:\d{2}\]/g, " ")
    .replace(/\[(?:音乐|纯音乐|掌声|笑声|bgm|music|applause|laughter|silence)\]/gi, " ")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

/** Checks whether extracted speech is sparse enough to warrant visual keyframes (silent demos). */
export function isSpeechSparse(
  transcript: string,
  durationSeconds?: number
): boolean {
  const spoken = stripNonSpeechMarkers(transcript);
  if (spoken.length < SPARSE_SPEECH_ABSOLUTE_CHARS) {
    return true;
  }
  if (durationSeconds !== undefined && durationSeconds >= 180) {
    const charsPerMinute = (spoken.length / durationSeconds) * 60;
    return (
      spoken.length < SPARSE_SPEECH_LONG_MAX_CHARS &&
      charsPerMinute < SPARSE_SPEECH_NEAR_SILENT_CHARS_PER_MINUTE
    );
  }
  return false;
}

function formatCommentsForDisplay(comments: BilibiliComment[]): string[] {
  return comments.map((c) => {
    const author = c.author ?? "B站观众";
    const likes = c.likeCount !== undefined ? ` (${c.likeCount}赞)` : "";
    return `${author}${likes}: ${c.text}`;
  });
}

function formatTimestampedTranscript(
  transcript: string,
  cues?: SubtitleCue[]
): string {
  if (!cues || cues.length === 0) {
    return transcript;
  }
  return cues
    .map((cue) => `[${formatTimestampLabel(cue.startSeconds)}] ${cue.text}`)
    .join("\n");
}

function formatChaptersInline(chapters: PodcastChapterItem[]): string {
  return chapters
    .map((ch) => {
      const ts = ch.startTime ? `[${ch.startTime}] ` : "";
      const sum = ch.summary ? `：${ch.summary}` : "";
      return `${ts}${ch.title}${sum}`;
    })
    .join("；");
}

function normalizeChapterStartTime(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const cleaned = raw.trim().replace(/^\[+|\]+$/g, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function buildFallbackChaptersFromCuesOrChunks(
  chunks: string[],
  cues: SubtitleCue[] | undefined,
  durationSeconds: number
): PodcastChapterItem[] {
  if (cues && cues.length > 0) {
    const bucketCount = Math.min(4, Math.max(2, Math.ceil(durationSeconds / 600)));
    const bucketSize = Math.ceil(cues.length / bucketCount);
    const chapters: PodcastChapterItem[] = [];
    for (let i = 0; i < cues.length; i += bucketSize) {
      const slice = cues.slice(i, i + bucketSize);
      const first = slice[0];
      if (!first) {
        continue;
      }
      const preview = slice
        .slice(0, 2)
        .map((c) => c.text)
        .join(" ")
        .slice(0, 80);
      chapters.push({
        title: `第 ${chapters.length + 1} 段`,
        startTime: formatTimestampLabel(first.startSeconds),
        summary: preview
      });
    }
    return chapters;
  }

  return chunks.map((chunk, idx) => {
    const tsMatch = chunk.match(/\[((?:\d{1,2}:)?\d{2}:\d{2})\]/);
    const startTime =
      tsMatch?.[1] ??
      formatTimestampLabel(
        Math.floor((idx / Math.max(1, chunks.length)) * durationSeconds)
      );
    const cleanedLine = chunk.replace(/\[(?:\d{1,2}:)?\d{2}:\d{2}\]/g, "").trim();
    return {
      title: `第 ${idx + 1} 段`,
      startTime,
      summary: cleanedLine.slice(0, 80)
    };
  });
}

async function probeBilibiliMetadata(
  tools: ExternalToolsPort,
  url: string
): Promise<ProbeOutcome> {
  if (typeof tools.probeBilibiliVideo === "function") {
    try {
      const probe = await tools.probeBilibiliVideo(url);
      if (!probe || probe.extractionStatus === "limited") {
        return {
          probe,
          hasProbeFn: true,
          probeFailed: true,
          probeError: probe?.errorReason ?? "B站视频元数据探测受限"
        };
      }
      return { probe, hasProbeFn: true, probeFailed: false };
    } catch (error) {
      return {
        hasProbeFn: true,
        probeFailed: true,
        probeError: error instanceof Error ? error.message : String(error)
      };
    }
  }

  if (typeof tools.probeVideoMetadata === "function") {
    try {
      const basic = await tools.probeVideoMetadata(url);
      if (!basic || basic.extractionStatus === "limited") {
        return {
          hasProbeFn: true,
          probeFailed: true,
          probeError: "B站视频元数据探测受限"
        };
      }
      return {
        probe: {
          url: basic.url,
          title: basic.title,
          durationSeconds: basic.durationSeconds,
          subtitlesAvailable: basic.subtitlesAvailable,
          extractionStatus: basic.extractionStatus
        },
        hasProbeFn: true,
        probeFailed: false
      };
    } catch (error) {
      return {
        hasProbeFn: true,
        probeFailed: true,
        probeError: error instanceof Error ? error.message : String(error)
      };
    }
  }

  return { hasProbeFn: false, probeFailed: false };
}

async function extractSpeechFromVideo(
  context: ExtractorContext,
  url: string,
  probeOutcome: ProbeOutcome
): Promise<SpeechOutcome> {
  const probe = probeOutcome.probe;
  let comments = probe?.topComments ?? [];
  let durationSeconds = probe?.durationSeconds;

  if (probeOutcome.probeFailed) {
    return {
      transcript: "",
      source: "none",
      comments,
      durationSeconds,
      errored: true,
      error: probeOutcome.probeError
    };
  }

  if (probe?.inlineSubtitlesText && probe.inlineSubtitlesText.trim().length > 0) {
    return {
      transcript: probe.inlineSubtitlesText.trim(),
      cues: probe.subtitleCues,
      source: "subtitles",
      comments,
      durationSeconds,
      errored: false
    };
  }

  let speechError: string | undefined;
  const shouldFetchSubtitles =
    typeof context.externalTools.fetchBilibiliSubtitles === "function" &&
    (!probeOutcome.hasProbeFn || probe?.subtitlesAvailable !== false);

  if (shouldFetchSubtitles) {
    try {
      const subRes = await context.externalTools.fetchBilibiliSubtitles!(url, {
        probe
      });
      if (subRes?.topComments && comments.length === 0) {
        comments = subRes.topComments;
      }
      if (subRes && subRes.extractionStatus === "full" && subRes.text?.trim()) {
        return {
          transcript: subRes.text.trim(),
          cues: subRes.cues,
          source: "subtitles",
          comments,
          durationSeconds,
          errored: false
        };
      }
      if (subRes?.extractionStatus === "limited" && subRes.errorReason) {
        speechError = subRes.errorReason;
      }
    } catch (error) {
      speechError = error instanceof Error ? error.message : String(error);
    }
  }

  // Only fall back to audio extraction + cloud ASR when no usable subtitles exist
  if (typeof context.externalTools.extractBilibiliAudio !== "function") {
    return {
      transcript: "",
      source: "none",
      comments,
      durationSeconds,
      errored: true,
      error: speechError ?? "视频无可用字幕且未接入音频提取工具"
    };
  }

  let audioCleanup: (() => Promise<void> | void) | undefined;
  try {
    const audioRes = await context.externalTools.extractBilibiliAudio(url);
    audioCleanup = audioRes?.cleanup;
    if (
      !audioRes ||
      audioRes.extractionStatus !== "full" ||
      (!audioRes.filePath && !audioRes.audioBuffer)
    ) {
      return {
        transcript: "",
        source: "none",
        comments,
        durationSeconds,
        errored: true,
        error: audioRes?.errorReason ?? speechError ?? "音频提取失败"
      };
    }

    if (typeof context.modelGateway.transcribeAudio !== "function") {
      return {
        transcript: "",
        source: "none",
        comments,
        durationSeconds,
        errored: true,
        error: speechError ?? "未配置云端语音转写 (ASR) 服务"
      };
    }

    const asrRes = await context.modelGateway.transcribeAudio({
      captureId: context.capture.id,
      url,
      filePath: audioRes.filePath,
      audioBuffer: audioRes.audioBuffer,
      fileName: audioRes.fileName,
      mimeType: audioRes.mimeType,
      durationSeconds: audioRes.durationSeconds ?? durationSeconds
    });
    context.recordUsage?.("transcribeAudio", asrRes.usage);

    const cues =
      asrRes.data.segments && asrRes.data.segments.length > 0
        ? asrRes.data.segments.map((seg) => ({
            startSeconds: seg.startSeconds,
            endSeconds: seg.endSeconds,
            text: seg.text
          }))
        : undefined;
    if (durationSeconds === undefined && asrRes.data.durationSeconds !== undefined) {
      durationSeconds = asrRes.data.durationSeconds;
    }

    return {
      transcript: asrRes.data.text.trim(),
      cues,
      source: "asr",
      comments,
      durationSeconds,
      errored: false
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      transcript: "",
      source: "none",
      comments,
      durationSeconds,
      errored: true,
      error: `云端 ASR 转写失败: ${reason}`
    };
  } finally {
    await audioCleanup?.();
  }
}

async function analyzeExtractedKeyframes(
  context: ExtractorContext,
  frames: ExtractedKeyframe[],
  videoTitle: string | undefined,
  durationSeconds: number | undefined
): Promise<{ findings: string[]; error?: string }> {
  const findings: string[] = [];
  let lastError: string | undefined;

  if (context.modelGateway.analyzeImage) {
    const contextText = [
      videoTitle ? `视频标题：${videoTitle}` : undefined,
      durationSeconds !== undefined
        ? `视频时长：${formatTimestampLabel(durationSeconds)}`
        : undefined,
      ...context.capture.rawAnnotations
    ]
      .filter(Boolean)
      .join("\n");

    for (const frame of frames.slice(0, 6)) {
      try {
        const analysis = await context.modelGateway.analyzeImage({
          captureId: context.capture.id,
          imageUrl: frame.url,
          filePath: frame.filePath,
          dataUrl: frame.dataUrl,
          base64: frame.base64,
          mimeType: frame.mimeType,
          prompt: context.capture.rawAnnotations.join("；") || undefined,
          contextText,
          annotations: context.capture.rawAnnotations,
          timestampSeconds: frame.timestampSeconds
        });
        context.recordUsage?.("analyzeImage", analysis.usage);

        const tsPrefix =
          frame.timestampSeconds !== undefined
            ? `[${formatTimestampLabel(frame.timestampSeconds)}] `
            : "";
        const parts = [
          analysis.data.description,
          ...(analysis.data.keyDetails ?? analysis.data.keyPoints ?? []),
          analysis.data.extractedText
            ? `画面文字：${analysis.data.extractedText}`
            : ""
        ].filter(Boolean);

        if (parts.length > 0) {
          findings.push(`${tsPrefix}${parts.join("；")}`);
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  if (findings.length === 0) {
    for (const frame of frames) {
      if (frame.caption) {
        const tsPrefix =
          frame.timestampSeconds !== undefined
            ? `[${formatTimestampLabel(frame.timestampSeconds)}] `
            : "";
        findings.push(`${tsPrefix}${frame.caption}`);
      }
    }
  }

  return {
    findings,
    ...(lastError ? { error: lastError } : {})
  };
}

async function extractVisualsOnDemand(
  context: ExtractorContext,
  url: string,
  title: string | undefined,
  speech: SpeechOutcome,
  probeFailed: boolean
): Promise<VisualOutcome> {
  const visualCueRequested = hasExplicitVisualCue(context.capture.rawAnnotations);
  const sparseSpeech =
    !probeFailed &&
    !speech.errored &&
    isSpeechSparse(speech.transcript, speech.durationSeconds);

  if (
    probeFailed ||
    (!sparseSpeech && !visualCueRequested) ||
    typeof context.externalTools.extractBilibiliKeyframes !== "function"
  ) {
    return { findings: [], keyframeCount: 0, extracted: false };
  }

  try {
    const kfRes = await context.externalTools.extractBilibiliKeyframes(url, {
      maxFrames: 6,
      durationSeconds: speech.durationSeconds,
      instruction: context.capture.rawAnnotations.join("；") || undefined
    });
    if (!kfRes || kfRes.frames.length === 0) {
      return {
        findings: [],
        keyframeCount: 0,
        extracted: false,
        error: kfRes?.errorReason ?? "未能抽取到有效视频关键帧"
      };
    }

    const analyzed = await analyzeExtractedKeyframes(
      context,
      kfRes.frames,
      title,
      speech.durationSeconds
    );
    return {
      findings: analyzed.findings,
      keyframeCount: kfRes.frames.length,
      extracted: true,
      ...(analyzed.findings.length === 0 && analyzed.error
        ? { error: `视觉关键帧分析失败: ${analyzed.error}` }
        : {})
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      findings: [],
      keyframeCount: 0,
      extracted: false,
      error: `视频关键帧抽取失败: ${reason}`
    };
  }
}

async function buildPodcastChapterBreakdown(params: {
  context: ExtractorContext;
  link: CaptureLink;
  title?: string;
  tags: string[];
  durationSeconds: number;
  timestampedTranscript: string;
  cues?: SubtitleCue[];
  formattedComments: string[];
  visualFindings: string[];
  allowPrecomputedDigest: boolean;
}): Promise<{
  chapters?: PodcastChapterItem[];
  precomputedDigest?: DigestCaptureResult;
  mappedSectionText?: string;
  error?: string;
}> {
  const { context } = params;

  if (typeof context.modelGateway.summarizePodcastChapters === "function") {
    try {
      const chapterRes = await context.modelGateway.summarizePodcastChapters({
        captureId: context.capture.id,
        title: params.title,
        durationSeconds: params.durationSeconds,
        transcript: params.timestampedTranscript,
        topComments: params.formattedComments,
        annotations: context.capture.rawAnnotations,
        visualFindings: params.visualFindings,
        profileContext: context.profileContext,
        profile: context.profile,
        cues: params.cues
      });
      context.recordUsage?.("summarizePodcastChapters", chapterRes.usage);

      const chapters = chapterRes.data.chapters.map((ch) => ({
        title: ch.title,
        ...(normalizeChapterStartTime(ch.startTime)
          ? { startTime: normalizeChapterStartTime(ch.startTime) }
          : {}),
        ...(ch.summary ? { summary: ch.summary } : {})
      }));

      let precomputedDigest: DigestCaptureResult | undefined;
      if (params.allowPrecomputedDigest) {
        const chapterLine =
          chapters.length > 0 ? formatChaptersInline(chapters) : "";
        const finalSummary =
          chapterLine && !chapterRes.data.summary.includes("[")
            ? `${chapterRes.data.summary}（分段：${chapterLine}）`
            : chapterRes.data.summary;
        const finalKeyPoints =
          chapterRes.data.keyPoints.length > 0
            ? chapterRes.data.keyPoints
            : chapters.map((ch) => {
                const ts = ch.startTime ? `[${ch.startTime}] ` : "";
                return `${ts}${ch.title}${ch.summary ? `：${ch.summary}` : ""}`;
              });

        precomputedDigest = {
          title: chapterRes.data.title ?? params.title ?? "B站长播客拆解",
          summary: finalSummary,
          keyPoints: finalKeyPoints,
          tags:
            chapterRes.data.tags && chapterRes.data.tags.length > 0
              ? chapterRes.data.tags
              : params.tags.length > 0
                ? params.tags
                : ["bilibili", "podcast"],
          ...(chapterRes.data.worthWatching
            ? { worthWatching: chapterRes.data.worthWatching }
            : {}),
          ...(chapters.length > 0 ? { extractMetadata: { chapters } } : {})
        };
      }

      return { chapters, precomputedDigest };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `长播客章节拆解失败: ${reason}` };
    }
  }

  // Fallback Map-Reduce over digestCapture when summarizePodcastChapters is absent
  const chunks = splitTranscriptIntoChunks(params.timestampedTranscript, 6000);
  const mappedParts: string[] = [];
  if (chunks.length > 1) {
    for (let i = 0; i < chunks.length; i++) {
      const mapRes = await context.modelGateway.digestCapture({
        captureId: context.capture.id,
        rawText: chunks[i],
        annotations: context.capture.rawAnnotations,
        links: [params.link],
        extractedContent: chunks[i],
        extractionMethod: "bilibili_chapters_map",
        sourceItems: context.sourceItems,
        profileContext: context.profileContext,
        profile: context.profile,
        extractMetadata: {
          sourceKind: "bilibili_video",
          durationSeconds: params.durationSeconds,
          chunkIndex: i + 1,
          totalChunks: chunks.length
        }
      });
      context.recordUsage?.("digestCapture", mapRes.usage);
      mappedParts.push(
        `分段 ${i + 1}: ${mapRes.data.summary} (${mapRes.data.keyPoints.join("；")})`
      );
    }
  }

  const chapters = buildFallbackChaptersFromCuesOrChunks(
    chunks,
    params.cues,
    params.durationSeconds
  );
  return {
    chapters,
    ...(mappedParts.length > 0
      ? { mappedSectionText: `分段 Map 提炼：\n${mappedParts.join("\n")}` }
      : {})
  };
}

function resolveBilibiliMethodLabel(
  isLongPodcast: boolean,
  hasUsableSpeech: boolean,
  speechSource: "subtitles" | "asr" | "none",
  hasVisuals: boolean
): string {
  let base: string;
  if (isLongPodcast && hasUsableSpeech) {
    base = speechSource === "asr" ? "bilibili_asr+chapters" : "bilibili_chapters";
  } else if (speechSource === "subtitles") {
    base = "bilibili_subtitles";
  } else if (speechSource === "asr") {
    base = "bilibili_asr";
  } else if (hasVisuals) {
    base = "bilibili_keyframes";
  } else {
    base = "bilibili_video";
  }

  if (hasVisuals && !base.includes("keyframes")) {
    return `${base}+keyframes`;
  }
  return base;
}

/** Tiered Bilibili video extractor implementing speech-first, length-routed chapters, on-demand keyframes, and zero-loss degradation. */
export class BilibiliExtractor implements ContentExtractor {
  readonly id = "bilibili-video";
  readonly kind = "builtin" as const;
  readonly priority = 50;

  canExtract(context: ExtractorContext): boolean {
    if (!hasBilibiliTools(context.externalTools)) {
      return false;
    }
    return context.links.some(
      (link) => isBilibiliVideoUrl(link.url) && !context.claimedUrls.has(link.url)
    );
  }

  async extract(
    context: ExtractorContext
  ): Promise<ContentExtractionResult | undefined> {
    if (!hasBilibiliTools(context.externalTools)) {
      return undefined;
    }

    const targetLinks = context.links.filter(
      (link) => isBilibiliVideoUrl(link.url) && !context.claimedUrls.has(link.url)
    );
    if (targetLinks.length === 0) {
      return undefined;
    }

    const shareByUrl = new Map<string, ShareCardMetadata>(
      context.shareCards.map((card) => [card.url, card])
    );

    const handledUrls: string[] = [];
    const extractedPages: ExtractedPageInfo[] = [];
    const textSections: string[] = [];
    const errors: string[] = [];
    const methods: string[] = [];
    let quality: ExtractionQuality = "full";
    let suggestedTitle: string | undefined;
    let combinedMetadata: CaptureExtractMetadata | undefined;
    let precomputedDigest: DigestCaptureResult | undefined;

    for (const link of targetLinks) {
      handledUrls.push(link.url);
      const shareCard = shareByUrl.get(link.url);

      const probeOutcome = await probeBilibiliMetadata(
        context.externalTools,
        link.url
      );
      const probe = probeOutcome.probe;
      const resolvedTitle = probe?.title ?? link.title ?? shareCard?.title;
      const resolvedCover = probe?.thumbnailUrl ?? shareCard?.imageUrl;
      const resolvedSummary = probe?.description ?? shareCard?.summary;
      const tags = probe?.tags ?? [];
      const uploader = probe?.uploader;

      if (resolvedTitle && !suggestedTitle) {
        suggestedTitle = resolvedTitle;
      }

      const speech = await extractSpeechFromVideo(context, link.url, probeOutcome);
      const durationSeconds = speech.durationSeconds;
      const visuals = await extractVisualsOnDemand(
        context,
        link.url,
        resolvedTitle,
        speech,
        probeOutcome.probeFailed
      );

      const formattedComments = formatCommentsForDisplay(speech.comments);
      const hasUsableSpeech =
        !speech.errored && stripNonSpeechMarkers(speech.transcript).length > 0;
      const hasUsableVisuals = visuals.findings.length > 0;

      if (probeOutcome.probeFailed || (!hasUsableSpeech && !hasUsableVisuals)) {
        quality = "limited";
        const failureReason =
          probeOutcome.probeError ??
          speech.error ??
          visuals.error ??
          "B站视频内容提取受限";
        errors.push(failureReason);
        methods.push("bilibili_limited");

        extractedPages.push({
          url: link.url,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          ...(resolvedCover ? { coverImageUrl: resolvedCover } : {}),
          ...(resolvedSummary ? { summary: resolvedSummary } : {}),
          extractionStatus: "limited",
          errorReason: failureReason,
          extractorId: this.id
        });

        const fallbackLines = [
          resolvedTitle ? `视频标题：${resolvedTitle}` : undefined,
          uploader ? `UP主：${uploader}` : undefined,
          resolvedSummary ? `视频简介：${resolvedSummary}` : undefined,
          resolvedCover ? `视频封面：${resolvedCover}` : undefined
        ].filter((line): line is string => Boolean(line));
        if (fallbackLines.length > 0) {
          textSections.push(fallbackLines.join("\n"));
        }

        combinedMetadata = {
          ...(combinedMetadata ?? {}),
          sourceKind: "bilibili_video",
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(resolvedCover ? { coverImageUrl: resolvedCover } : {}),
          ...(formattedComments.length > 0 ? { topComments: formattedComments } : {})
        };
        continue;
      }

      if (visuals.error) {
        errors.push(visuals.error);
        if (
          isSpeechSparse(speech.transcript, durationSeconds) ||
          hasExplicitVisualCue(context.capture.rawAnnotations)
        ) {
          quality = "limited";
        }
      }

      const isLongPodcast =
        durationSeconds !== undefined &&
        durationSeconds > LONG_VIDEO_THRESHOLD_SECONDS;

      let chapters: PodcastChapterItem[] | undefined;
      if (isLongPodcast && hasUsableSpeech) {
        const chapterBreakdown = await buildPodcastChapterBreakdown({
          context,
          link,
          title: resolvedTitle,
          tags,
          durationSeconds: durationSeconds!,
          timestampedTranscript: formatTimestampedTranscript(
            speech.transcript,
            speech.cues
          ),
          cues: speech.cues,
          formattedComments,
          visualFindings: visuals.findings,
          allowPrecomputedDigest: targetLinks.length === 1
        });
        chapters = chapterBreakdown.chapters;
        if (chapterBreakdown.precomputedDigest) {
          precomputedDigest = chapterBreakdown.precomputedDigest;
        }
        if (chapterBreakdown.mappedSectionText) {
          textSections.push(chapterBreakdown.mappedSectionText);
        }
        if (chapterBreakdown.error) {
          errors.push(chapterBreakdown.error);
          quality = "limited";
        }
      }

      methods.push(
        resolveBilibiliMethodLabel(
          isLongPodcast,
          hasUsableSpeech,
          speech.source,
          visuals.extracted || hasUsableVisuals
        )
      );

      const metaLines = [
        resolvedTitle ? `视频标题：${resolvedTitle}` : undefined,
        uploader ? `UP主：${uploader}` : undefined,
        durationSeconds !== undefined
          ? `时长：${formatTimestampLabel(durationSeconds)}`
          : undefined,
        tags.length > 0 ? `标签：${tags.join("、")}` : undefined,
        resolvedSummary ? `简介：${resolvedSummary}` : undefined
      ].filter((item): item is string => Boolean(item));

      const contentBlocks: string[] = [];
      if (metaLines.length > 0) {
        contentBlocks.push(metaLines.join("\n"));
      }
      if (hasUsableSpeech) {
        const displayTranscript = isLongPodcast
          ? formatTimestampedTranscript(speech.transcript, speech.cues)
          : speech.transcript;
        contentBlocks.push(`语音字幕与转写：\n${displayTranscript}`);
      }
      if (chapters && chapters.length > 0) {
        contentBlocks.push(
          `章节拆解：\n${chapters
            .map((c) => {
              const ts = c.startTime ? `[${c.startTime}] ` : "";
              return `- ${ts}${c.title}${c.summary ? `：${c.summary}` : ""}`;
            })
            .join("\n")}`
        );
      }
      if (formattedComments.length > 0) {
        contentBlocks.push(
          `高赞评论：\n${formattedComments.map((c) => `- ${c}`).join("\n")}`
        );
      }
      if (visuals.findings.length > 0) {
        contentBlocks.push(
          `画面关键帧分析：\n${visuals.findings.map((f) => `- ${f}`).join("\n")}`
        );
      }

      const combinedVideoText = contentBlocks.join("\n\n");
      if (combinedVideoText) {
        textSections.push(combinedVideoText);
      }

      extractedPages.push({
        url: link.url,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        ...(resolvedCover ? { coverImageUrl: resolvedCover } : {}),
        ...(resolvedSummary ? { summary: resolvedSummary } : {}),
        ...(combinedVideoText ? { textContent: combinedVideoText } : {}),
        extractionStatus: quality,
        extractorId: this.id
      });

      combinedMetadata = {
        ...(combinedMetadata ?? {}),
        sourceKind: "bilibili_video",
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(resolvedCover ? { coverImageUrl: resolvedCover } : {}),
        ...(hasUsableSpeech ? { transcript: speech.transcript } : {}),
        ...(speech.source === "subtitles" && hasUsableSpeech
          ? { subtitles: speech.transcript }
          : {}),
        ...(speech.source === "asr" && hasUsableSpeech
          ? { asrTranscript: speech.transcript }
          : {}),
        ...(formattedComments.length > 0 ? { topComments: formattedComments } : {}),
        ...(chapters && chapters.length > 0 ? { chapters } : {}),
        ...(visuals.findings.length > 0 ? { visualFindings: visuals.findings } : {}),
        ...(visuals.keyframeCount > 0 ? { keyframeCount: visuals.keyframeCount } : {})
      };
    }

    const uniqueErrors = Array.from(new Set(errors));

    return {
      method: Array.from(new Set(methods)).join(" + "),
      ...(textSections.length > 0
        ? { extractedText: textSections.join("\n\n") }
        : {}),
      ...(extractedPages.length > 0 ? { extractedPages } : {}),
      handledUrls,
      quality,
      ...(uniqueErrors.length > 0 ? { error: uniqueErrors.join("；") } : {}),
      ...(suggestedTitle ? { suggestedTitle } : {}),
      ...(combinedMetadata ? { extractMetadata: combinedMetadata } : {}),
      ...(precomputedDigest ? { precomputedDigest } : {})
    };
  }
}

import type {
  BilibiliComment,
  BilibiliSubtitleTrack,
  BilibiliVideoProbeResult,
  SubtitleCue
} from "../../ports/external-tools.js";

const BILIBILI_VIDEO_PATH_REGEX = /^\/video\/(?:BV[0-9A-Za-z]+|av\d+)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/** Checks whether a URL points to a supported Bilibili video or b23.tv short link. */
export function isBilibiliVideoUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === "b23.tv" || host.endsWith(".b23.tv")) {
    return parsed.pathname.replace(/^\/+/, "").length > 0;
  }

  if (host === "bilibili.com" || host.endsWith(".bilibili.com")) {
    return BILIBILI_VIDEO_PATH_REGEX.test(parsed.pathname);
  }

  return false;
}

/** Formats seconds into MM:SS or HH:MM:SS without outer brackets. */
export function formatTimestampLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function parseTimestampToSeconds(raw: string): number | undefined {
  const normalized = raw.trim().replace(",", ".");
  const parts = normalized.split(":");
  if (parts.length < 2 || parts.length > 3) {
    return undefined;
  }
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) {
    return undefined;
  }
  if (nums.length === 2) {
    return nums[0] * 60 + nums[1];
  }
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

function cleanSubtitleTextLine(line: string): string {
  return line
    .replace(/<[^>]+>/g, "")
    .replace(/\u200b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function appendUniqueCue(cues: SubtitleCue[], candidate: SubtitleCue): void {
  const cleanedText = candidate.text.trim();
  if (!cleanedText) {
    return;
  }
  const prev = cues[cues.length - 1];
  if (prev && prev.text === cleanedText) {
    return;
  }
  cues.push({
    startSeconds: candidate.startSeconds,
    ...(candidate.endSeconds !== undefined ? { endSeconds: candidate.endSeconds } : {}),
    text: cleanedText
  });
}

function parseSrtOrVtt(rawContent: string): { text: string; cues: SubtitleCue[] } {
  const lines = rawContent.replace(/^\uFEFF/, "").split(/\r?\n/);
  const cues: SubtitleCue[] = [];
  const timeRangeRegex =
    /^((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)/;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();

    if (!line || line === "WEBVTT" || /^(?:Kind|Language):/i.test(line)) {
      i += 1;
      continue;
    }

    if (/^(?:NOTE|STYLE|REGION)\b/i.test(line)) {
      i += 1;
      while (i < lines.length && lines[i].trim() !== "") {
        i += 1;
      }
      continue;
    }

    let timeMatch = line.match(timeRangeRegex);
    if (!timeMatch && /^\d+$/.test(line) && i + 1 < lines.length) {
      i += 1;
      timeMatch = lines[i].trim().match(timeRangeRegex);
    }

    if (timeMatch) {
      const startSeconds = parseTimestampToSeconds(timeMatch[1]);
      const endSeconds = parseTimestampToSeconds(timeMatch[2]);
      i += 1;
      const cueLines: string[] = [];
      while (i < lines.length && lines[i].trim() !== "") {
        const cleaned = cleanSubtitleTextLine(lines[i]);
        if (cleaned) {
          cueLines.push(cleaned);
        }
        i += 1;
      }
      if (startSeconds !== undefined && cueLines.length > 0) {
        appendUniqueCue(cues, {
          startSeconds,
          ...(endSeconds !== undefined ? { endSeconds } : {}),
          text: cueLines.join(" ")
        });
      }
      continue;
    }

    i += 1;
  }

  return {
    text: cues.map((c) => c.text).join("\n"),
    cues
  };
}

function parseJsonSubtitle(rawContent: string): { text: string; cues: SubtitleCue[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed)) {
    return undefined;
  }

  const cues: SubtitleCue[] = [];

  if (Array.isArray(parsed.events)) {
    for (const event of parsed.events) {
      if (!isRecord(event) || !Array.isArray(event.segs)) {
        continue;
      }
      const startMs = toFiniteNumber(event.tStartMs);
      if (startMs === undefined) {
        continue;
      }
      const durationMs = toFiniteNumber(event.dDurationMs);
      const text = event.segs
        .map((seg) => (isRecord(seg) && typeof seg.utf8 === "string" ? seg.utf8 : ""))
        .join("")
        .replace(/\r?\n+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) {
        continue;
      }
      appendUniqueCue(cues, {
        startSeconds: Number((startMs / 1000).toFixed(3)),
        ...(durationMs !== undefined
          ? { endSeconds: Number(((startMs + durationMs) / 1000).toFixed(3)) }
          : {}),
        text
      });
    }
    return {
      text: cues.map((c) => c.text).join("\n"),
      cues
    };
  }

  if (Array.isArray(parsed.body)) {
    for (const item of parsed.body) {
      if (!isRecord(item)) {
        continue;
      }
      const startSeconds = toFiniteNumber(item.from);
      const endSeconds = toFiniteNumber(item.to);
      const content = toNonEmptyString(item.content);
      if (startSeconds === undefined || !content) {
        continue;
      }
      appendUniqueCue(cues, {
        startSeconds,
        ...(endSeconds !== undefined ? { endSeconds } : {}),
        text: content.replace(/\s+/g, " ")
      });
    }
    return {
      text: cues.map((c) => c.text).join("\n"),
      cues
    };
  }

  return undefined;
}

/** Parses srt, vtt, json3, or Bilibili native JSON subtitles into clean text and timestamped cues. */
export function parseSubtitleContent(
  rawContent: string,
  ext?: string
): { text: string; cues: SubtitleCue[] } {
  const trimmed = rawContent.trim();
  if (!trimmed) {
    return { text: "", cues: [] };
  }

  const normalizedExt = ext?.toLowerCase().trim();
  if (
    normalizedExt === "json3" ||
    normalizedExt === "json" ||
    trimmed.startsWith("{")
  ) {
    const jsonParsed = parseJsonSubtitle(trimmed);
    if (jsonParsed) {
      return jsonParsed;
    }
  }

  return parseSrtOrVtt(trimmed);
}

function isDanmakuTrack(track: BilibiliSubtitleTrack): boolean {
  return (
    track.lang.toLowerCase() === "danmaku" ||
    track.ext.toLowerCase() === "xml"
  );
}

function scoreSubtitleTrack(track: BilibiliSubtitleTrack): number {
  const lang = track.lang.toLowerCase();
  const isAi = track.isAuto === true || lang.startsWith("ai-");
  const isZh =
    lang === "zh" ||
    lang === "zh-cn" ||
    lang === "zh-hans" ||
    lang === "zh-hant" ||
    lang === "zh-tw" ||
    lang === "zh-hk" ||
    lang === "ai-zh" ||
    lang.startsWith("zh-") ||
    lang.startsWith("cmn");
  const isEn = lang === "en" || lang === "ai-en" || lang.startsWith("en-");

  let score = 0;
  if (isZh && !isAi) {
    score += 100;
  } else if (isZh) {
    score += 80;
  } else if (isEn && !isAi) {
    score += 60;
  } else if (isEn) {
    score += 40;
  } else if (!isAi) {
    score += 20;
  } else {
    score += 10;
  }

  if (track.data && track.data.trim().length > 0) {
    score += 5;
  }
  const ext = track.ext.toLowerCase();
  if (ext === "json3" || ext === "srt" || ext === "vtt") {
    score += 2;
  }
  return score;
}

/** Selects the highest-priority non-danmaku subtitle track (official zh > ai-zh > en > others). */
export function selectBestSubtitleTrack(
  tracks: BilibiliSubtitleTrack[]
): BilibiliSubtitleTrack | undefined {
  const eligible = tracks.filter((track) => !isDanmakuTrack(track));
  if (eligible.length === 0) {
    return undefined;
  }
  return [...eligible].sort(
    (a, b) => scoreSubtitleTrack(b) - scoreSubtitleTrack(a)
  )[0];
}

/** Sorts candidate non-danmaku subtitle tracks from best to worst priority. */
export function rankSubtitleTracks(
  tracks: BilibiliSubtitleTrack[]
): BilibiliSubtitleTrack[] {
  return tracks
    .filter((track) => !isDanmakuTrack(track))
    .sort((a, b) => scoreSubtitleTrack(b) - scoreSubtitleTrack(a));
}

function collectSubtitleTracks(
  container: unknown,
  defaultIsAuto: boolean
): BilibiliSubtitleTrack[] {
  if (!isRecord(container)) {
    return [];
  }
  const tracks: BilibiliSubtitleTrack[] = [];
  for (const [lang, entries] of Object.entries(container)) {
    if (!Array.isArray(entries)) {
      continue;
    }
    const isAuto = defaultIsAuto || lang.toLowerCase().startsWith("ai-");
    for (const entry of entries) {
      if (!isRecord(entry)) {
        continue;
      }
      const ext = toNonEmptyString(entry.ext) ?? "srt";
      const url = toNonEmptyString(entry.url);
      const data = typeof entry.data === "string" ? entry.data : undefined;
      if (!url && !data) {
        continue;
      }
      const track: BilibiliSubtitleTrack = {
        lang,
        ext,
        isAuto,
        ...(url ? { url } : {}),
        ...(data !== undefined ? { data } : {})
      };
      if (!isDanmakuTrack(track)) {
        tracks.push(track);
      }
    }
  }
  return tracks;
}

function parseComments(
  rawComments: unknown,
  maxComments = 15
): BilibiliComment[] {
  if (!Array.isArray(rawComments)) {
    return [];
  }
  const parsed: Array<{ comment: BilibiliComment; order: number }> = [];
  for (let i = 0; i < rawComments.length; i++) {
    const item = rawComments[i];
    if (!isRecord(item)) {
      continue;
    }
    const text = toNonEmptyString(item.text)?.replace(/\s+/g, " ");
    if (!text) {
      continue;
    }
    const id =
      typeof item.id === "number"
        ? String(item.id)
        : toNonEmptyString(item.id);
    const author = toNonEmptyString(item.author);
    const authorId =
      typeof item.author_id === "number"
        ? String(item.author_id)
        : toNonEmptyString(item.author_id);
    const likeCount = toFiniteNumber(item.like_count);
    const timestampSeconds = toFiniteNumber(item.timestamp);
    const parent =
      typeof item.parent === "number"
        ? String(item.parent)
        : toNonEmptyString(item.parent);

    parsed.push({
      order: i,
      comment: {
        ...(id ? { id } : {}),
        ...(author ? { author } : {}),
        ...(authorId ? { authorId } : {}),
        text,
        ...(likeCount !== undefined ? { likeCount } : {}),
        ...(timestampSeconds !== undefined ? { timestampSeconds } : {}),
        ...(parent ? { parent } : {})
      }
    });
  }

  parsed.sort((a, b) => {
    const diff = (b.comment.likeCount ?? 0) - (a.comment.likeCount ?? 0);
    if (diff !== 0) {
      return diff;
    }
    return a.order - b.order;
  });

  return parsed.slice(0, maxComments).map((entry) => entry.comment);
}

function parseRawJsonObject(rawOutput: string): Record<string, unknown> {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new Error("yt-dlp returned empty JSON output");
  }
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (isRecord(direct)) {
      return direct;
    }
  } catch {
    // Fall back to locating JSON object boundary if warnings preceded stdout JSON
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = trimmed.slice(firstBrace, lastBrace + 1);
    const recovered = JSON.parse(slice) as unknown;
    if (isRecord(recovered)) {
      return recovered;
    }
  }

  throw new Error("yt-dlp output did not contain a valid JSON object");
}

/** Parses yt-dlp --dump-single-json stdout into normalized Bilibili video metadata, tracks, and comments. */
export function parseYtdlpBilibiliJson(
  rawJsonOutput: string,
  fallbackUrl: string,
  options?: { maxComments?: number }
): BilibiliVideoProbeResult {
  const raw = parseRawJsonObject(rawJsonOutput);
  const url = toNonEmptyString(raw.webpage_url) ?? fallbackUrl;
  const videoId = toNonEmptyString(raw.id);
  const title = toNonEmptyString(raw.title);
  const description = toNonEmptyString(raw.description);
  const durationValue = toFiniteNumber(raw.duration);
  const durationSeconds =
    durationValue !== undefined && durationValue >= 0 ? durationValue : undefined;
  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .map((t) => toNonEmptyString(t))
        .filter((t): t is string => Boolean(t))
    : [];
  const uploader = toNonEmptyString(raw.uploader);
  const uploaderId = toNonEmptyString(raw.uploader_id);
  const thumbnailUrl = toNonEmptyString(raw.thumbnail);
  const viewCount = toFiniteNumber(raw.view_count);
  const likeCount = toFiniteNumber(raw.like_count);

  const subtitleTracks = rankSubtitleTracks([
    ...collectSubtitleTracks(raw.subtitles, false),
    ...collectSubtitleTracks(raw.automatic_captions, true)
  ]);

  let inlineSubtitlesText: string | undefined;
  let subtitleLanguage: string | undefined;
  let subtitleCues: SubtitleCue[] | undefined;

  for (const track of subtitleTracks) {
    if (!track.data) {
      continue;
    }
    const parsed = parseSubtitleContent(track.data, track.ext);
    if (parsed.text.trim().length > 0) {
      inlineSubtitlesText = parsed.text;
      subtitleLanguage = track.lang;
      subtitleCues = parsed.cues;
      break;
    }
  }

  const topComments = parseComments(raw.comments, options?.maxComments ?? 15);
  const subtitlesAvailable = subtitleTracks.length > 0;

  return {
    url,
    ...(videoId ? { videoId } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(uploader ? { uploader } : {}),
    ...(uploaderId ? { uploaderId } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(viewCount !== undefined ? { viewCount } : {}),
    ...(likeCount !== undefined ? { likeCount } : {}),
    subtitlesAvailable,
    ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
    ...(inlineSubtitlesText ? { inlineSubtitlesText } : {}),
    ...(subtitleLanguage ? { subtitleLanguage } : {}),
    ...(subtitleCues && subtitleCues.length > 0 ? { subtitleCues } : {}),
    ...(topComments.length > 0 ? { topComments } : {}),
    extractionStatus: "full"
  };
}

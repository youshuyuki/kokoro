const BILIBILI_VIDEO_PATH_REGEX = /^\/video\/(?:BV[0-9A-Za-z]+|av\d+)/i;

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

/** Splits a transcript along line boundaries into bounded chunks for Map-Reduce summarization. */
export function splitTranscriptIntoChunks(
  transcript: string,
  maxChunkChars = 6000
): string[] {
  const normalized = transcript.trim();
  if (!normalized) {
    return [];
  }
  const limit = Math.max(500, maxChunkChars);
  if (normalized.length <= limit) {
    return [normalized];
  }

  const lines = normalized.split(/\r?\n/);
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    if (current.length > 0 && current.length + 1 + line.length > limit) {
      chunks.push(current);
      current = "";
    }
    if (line.length > limit) {
      if (current.length > 0) {
        chunks.push(current);
        current = "";
      }
      for (let offset = 0; offset < line.length; offset += limit) {
        chunks.push(line.slice(offset, offset + limit));
      }
      continue;
    }
    current = current.length > 0 ? `${current}\n${line}` : line;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export interface VisualFindingInput {
  timestampSeconds?: number;
  description?: string;
  keyDetails?: string[];
  keyPoints?: string[];
  extractedText?: string;
  caption?: string;
}

/** Formats a single visual inspection observation with an optional timestamp prefix. */
export function formatVisualFindingLine(
  input: VisualFindingInput
): string | undefined {
  const tsPrefix =
    input.timestampSeconds !== undefined
      ? `[${formatTimestampLabel(input.timestampSeconds)}] `
      : "";
  const details = input.keyDetails ?? input.keyPoints ?? [];
  const parts = [
    input.description,
    ...details,
    input.extractedText ? `画面文字：${input.extractedText}` : "",
    !input.description && details.length === 0 && !input.extractedText
      ? input.caption ?? ""
      : ""
  ].filter((part): part is string => Boolean(part && part.trim().length > 0));

  if (parts.length === 0) {
    return undefined;
  }
  return `${tsPrefix}${parts.join("；")}`;
}

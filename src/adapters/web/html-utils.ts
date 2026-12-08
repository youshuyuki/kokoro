export const DEFAULT_WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Kokoro/0.1";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " "
};

/** Decodes common named and numeric HTML entities. */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[lower] ?? full;
  });
}

/** Strips HTML tags, decodes entities, and collapses inline whitespace. */
export function stripHtmlToSingleLine(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Reads an HTTP response body bounded by maxBodyBytes as UTF-8 text. */
export async function readBoundedResponseText(
  response: Response,
  maxBodyBytes: number
): Promise<string> {
  const rawBuffer = Buffer.from(await response.arrayBuffer());
  const boundedBuffer =
    rawBuffer.byteLength > maxBodyBytes
      ? rawBuffer.subarray(0, maxBodyBytes)
      : rawBuffer;
  return boundedBuffer.toString("utf8");
}

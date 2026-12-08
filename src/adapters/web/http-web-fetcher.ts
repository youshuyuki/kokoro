import type {
  ExternalToolsPort,
  WebPageContent
} from "../../ports/external-tools.js";
import {
  createYtdlpExternalTools,
  type YtdlpToolsOptions
} from "../bilibili/ytdlp-tools.js";

export interface HttpWebFetcherOptions {
  timeoutMs?: number;
  maxTextLength?: number;
  maxBodyBytes?: number;
  userAgent?: string;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TEXT_LENGTH = 12_000;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Kokoro/0.1";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " "
};

function decodeHtmlEntities(input: string): string {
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

function parseMetaTags(html: string): Map<string, string> {
  const metaMap = new Map<string, string>();
  const metaRegex = /<meta\b[^>]*>/gi;

  for (const match of html.matchAll(metaRegex)) {
    const tag = match[0];
    const attrs = new Map<string, string>();
    const attrRegex = /([a-z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
    for (const attrMatch of tag.matchAll(attrRegex)) {
      const name = attrMatch[1]?.toLowerCase();
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
      if (name) {
        attrs.set(name, decodeHtmlEntities(value).trim());
      }
    }

    const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
    const content = attrs.get("content");
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  return metaMap;
}

function extractTagText(html: string, tagName: string): string | undefined {
  const regex = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = html.match(regex);
  if (!match?.[1]) {
    return undefined;
  }
  const cleaned = decodeHtmlEntities(
    match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
  ).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function stripNonContentBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
}

function htmlToReadableText(fragment: string): string {
  const withBreaks = fragment
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|blockquote|tr|section|article|pre)>/gi, "\n");
  const withoutTags = withBreaks.replace(/<[^>]+>/g, " ");
  const decoded = decodeHtmlEntities(withoutTags);
  return decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function extractPrimaryHtmlBody(html: string): string {
  const cleaned = stripNonContentBlocks(html);

  const articleMatch = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch?.[1]) {
    const articleText = htmlToReadableText(articleMatch[1]);
    if (articleText.length >= 20) {
      return articleText;
    }
  }

  const mainMatch = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch?.[1]) {
    const mainText = htmlToReadableText(mainMatch[1]);
    if (mainText.length >= 20) {
      return mainText;
    }
  }

  const bodyMatch = cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  return htmlToReadableText(bodyMatch?.[1] ?? cleaned);
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function resolveMaybeRelativeUrl(
  candidate: string | undefined,
  baseUrl: string
): string | undefined {
  if (!candidate) {
    return undefined;
  }
  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return candidate;
  }
}

export class HttpWebFetcher {
  private readonly timeoutMs: number;
  private readonly maxTextLength: number;
  private readonly maxBodyBytes: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options?: HttpWebFetcherOptions) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxTextLength = options?.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
    this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
  }

  async fetchWebPage(url: string): Promise<WebPageContent> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return {
        url,
        extractionStatus: "limited",
        errorReason: "无效的网页链接格式"
      };
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return {
        url,
        extractionStatus: "limited",
        errorReason: `不支持的协议: ${parsedUrl.protocol}`
      };
    }

    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": this.userAgent,
          Accept:
            "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5"
        },
        signal: AbortSignal.timeout(this.timeoutMs)
      });

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const rawBuffer = Buffer.from(await response.arrayBuffer());
      const boundedBuffer =
        rawBuffer.byteLength > this.maxBodyBytes
          ? rawBuffer.subarray(0, this.maxBodyBytes)
          : rawBuffer;
      const bodyText = boundedBuffer.toString("utf8");

      const looksLikeHtml =
        contentType.includes("html") ||
        /^\s*(?:<!doctype\s+html|<html\b)/i.test(bodyText);

      const meta = looksLikeHtml ? parseMetaTags(bodyText) : new Map<string, string>();
      const title = looksLikeHtml
        ? meta.get("og:title") ??
          meta.get("twitter:title") ??
          extractTagText(bodyText, "title")
        : undefined;
      const summary = looksLikeHtml
        ? meta.get("description") ??
          meta.get("og:description") ??
          meta.get("twitter:description")
        : undefined;
      const coverImageUrl = looksLikeHtml
        ? resolveMaybeRelativeUrl(
            meta.get("og:image") ?? meta.get("twitter:image"),
            response.url || url
          )
        : undefined;

      if (!response.ok) {
        const statusLabel = response.statusText
          ? `HTTP ${response.status} ${response.statusText}`
          : `HTTP ${response.status}`;
        return {
          url,
          ...(title ? { title } : {}),
          ...(summary ? { summary } : {}),
          ...(coverImageUrl ? { coverImageUrl } : {}),
          extractionStatus: "limited",
          errorReason: statusLabel
        };
      }

      if (looksLikeHtml) {
        const extractedBody = truncateText(
          extractPrimaryHtmlBody(bodyText),
          this.maxTextLength
        );
        if (!extractedBody) {
          return {
            url,
            ...(title ? { title } : {}),
            ...(summary ? { summary } : {}),
            ...(coverImageUrl ? { coverImageUrl } : {}),
            extractionStatus: "limited",
            errorReason: "页面正文为空或需要客户端渲染"
          };
        }

        return {
          url,
          ...(title ? { title } : {}),
          ...(summary ? { summary } : {}),
          ...(coverImageUrl ? { coverImageUrl } : {}),
          textContent: extractedBody,
          extractionStatus: "full"
        };
      }

      const normalizedPlain = truncateText(
        bodyText.replace(/\r\n/g, "\n").trim(),
        this.maxTextLength
      );
      if (!normalizedPlain) {
        return {
          url,
          extractionStatus: "limited",
          errorReason: "响应正文为空"
        };
      }

      return {
        url,
        textContent: normalizedPlain,
        extractionStatus: "full"
      };
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : String(error);
      return {
        url,
        extractionStatus: "limited",
        errorReason: reason || "网页抓取失败"
      };
    }
  }
}

export interface DefaultExternalToolsOptions extends HttpWebFetcherOptions {
  ytdlp?: YtdlpToolsOptions;
}

export function createDefaultExternalTools(
  options?: DefaultExternalToolsOptions
): ExternalToolsPort {
  const fetcher = new HttpWebFetcher(options);
  const ytdlp = createYtdlpExternalTools(options?.ytdlp);
  return {
    fetchWebPage: (url) => fetcher.fetchWebPage(url),
    ...ytdlp
  };
}

import type { WebSearchResultItem } from "../../ports/external-tools.js";
import {
  decodeHtmlEntities,
  DEFAULT_WEB_USER_AGENT,
  readBoundedResponseText,
  stripHtmlToSingleLine
} from "./html-utils.js";

export interface HttpWebSearcherOptions {
  searchUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  maxResults?: number;
  maxBodyBytes?: number;
  userAgent?: string;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESULTS = 8;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DUCKDUCKGO_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Resolves DuckDuckGo redirect links (`uddg=...`) and normalizes direct http(s) URLs. */
export function resolveSearchResultUrl(rawHref: string): string | undefined {
  const decodedHref = decodeHtmlEntities(rawHref).trim();
  if (!decodedHref) {
    return undefined;
  }
  const normalizedHref = decodedHref.startsWith("//")
    ? `https:${decodedHref}`
    : decodedHref;

  let parsed: URL;
  try {
    parsed = new URL(normalizedHref, DUCKDUCKGO_HTML_ENDPOINT);
  } catch {
    return undefined;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host.endsWith("duckduckgo.com") &&
    (parsed.pathname.startsWith("/y.js") || parsed.searchParams.has("ad_domain"))
  ) {
    return undefined;
  }

  if (host.endsWith("duckduckgo.com") && parsed.pathname.startsWith("/l/")) {
    const target = parsed.searchParams.get("uddg") ?? parsed.searchParams.get("u");
    if (!target) {
      return undefined;
    }
    const trimmedTarget = target.trim();
    return isValidHttpUrl(trimmedTarget) ? trimmedTarget : undefined;
  }

  const resolved = parsed.toString();
  return isValidHttpUrl(resolved) ? resolved : undefined;
}

function parseAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrRegex = /([a-z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  for (const match of tag.matchAll(attrRegex)) {
    const key = match[1]?.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    if (key) {
      attrs.set(key, decodeHtmlEntities(val).trim());
    }
  }
  return attrs;
}

function hasClassName(classAttr: string | undefined, target: string): boolean {
  if (!classAttr) {
    return false;
  }
  return classAttr.split(/\s+/).includes(target);
}

/** Parses DuckDuckGo HTML results into normalized WebSearchResultItem objects. */
export function parseDuckDuckGoHtmlResults(
  html: string,
  maxResults: number
): WebSearchResultItem[] {
  const anchorMatches: Array<{
    index: number;
    endIndex: number;
    href: string;
    title: string;
  }> = [];

  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRegex)) {
    const attrs = parseAttributes(match[1] ?? "");
    if (!hasClassName(attrs.get("class"), "result__a")) {
      continue;
    }
    const href = attrs.get("href");
    if (!href) {
      continue;
    }
    const resolvedUrl = resolveSearchResultUrl(href);
    if (!resolvedUrl) {
      continue;
    }
    const title = stripHtmlToSingleLine(match[2] ?? "");
    if (!title) {
      continue;
    }
    const startIndex = match.index ?? 0;
    anchorMatches.push({
      index: startIndex,
      endIndex: startIndex + match[0].length,
      href: resolvedUrl,
      title
    });
  }

  const results: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();
  const snippetRegex =
    /<(?:a|div|span)\b[^>]*class\s*=\s*(?:"[^"]*\bresult__snippet\b[^"]*"|'[^']*\bresult__snippet\b[^']*')[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i;

  for (let i = 0; i < anchorMatches.length; i++) {
    const current = anchorMatches[i];
    if (seenUrls.has(current.href)) {
      continue;
    }
    seenUrls.add(current.href);

    const nextStart =
      i + 1 < anchorMatches.length ? anchorMatches[i + 1].index : html.length;
    const blockSlice = html.slice(current.endIndex, nextStart);
    const snippetMatch = blockSlice.match(snippetRegex);
    const snippet = snippetMatch?.[1]
      ? stripHtmlToSingleLine(snippetMatch[1])
      : "";

    results.push({
      title: current.title,
      url: current.href,
      snippet
    });
    if (results.length >= maxResults) {
      break;
    }
  }

  return results;
}

function extractJsonResultArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!isRecord(payload)) {
    return [];
  }
  if (Array.isArray(payload.results)) {
    return payload.results;
  }
  if (Array.isArray(payload.items)) {
    return payload.items;
  }
  if (Array.isArray(payload.organic)) {
    return payload.organic;
  }
  if (isRecord(payload.webPages) && Array.isArray(payload.webPages.value)) {
    return payload.webPages.value;
  }
  return [];
}

function parseJsonSearchResults(
  payload: unknown,
  maxResults: number
): WebSearchResultItem[] {
  const rawItems = extractJsonResultArray(payload);
  const results: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  for (const item of rawItems) {
    if (!isRecord(item)) {
      continue;
    }
    const rawUrl =
      typeof item.url === "string"
        ? item.url
        : typeof item.link === "string"
          ? item.link
          : "";
    const url = rawUrl.trim();
    if (!url || !isValidHttpUrl(url) || seenUrls.has(url)) {
      continue;
    }
    seenUrls.add(url);

    const rawTitle =
      typeof item.title === "string"
        ? item.title
        : typeof item.name === "string"
          ? item.name
          : url;
    const title = stripHtmlToSingleLine(rawTitle) || url;

    const rawSnippet =
      typeof item.snippet === "string"
        ? item.snippet
        : typeof item.content === "string"
          ? item.content
          : typeof item.description === "string"
            ? item.description
            : "";
    const snippet = stripHtmlToSingleLine(rawSnippet);

    results.push({ title, url, snippet });
    if (results.length >= maxResults) {
      break;
    }
  }

  return results;
}

export class HttpWebSearcher {
  private readonly searchUrl?: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxResults: number;
  private readonly maxBodyBytes: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options?: HttpWebSearcherOptions) {
    this.searchUrl = options?.searchUrl?.trim() || undefined;
    this.apiKey = options?.apiKey?.trim() || undefined;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResults = options?.maxResults ?? DEFAULT_MAX_RESULTS;
    this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.userAgent = options?.userAgent ?? DEFAULT_WEB_USER_AGENT;
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
  }

  async webSearch(query: string): Promise<WebSearchResultItem[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }

    if (this.searchUrl) {
      return this.searchConfiguredEndpoint(trimmed, this.searchUrl);
    }

    return this.searchDuckDuckGoHtml(trimmed);
  }

  private async searchConfiguredEndpoint(
    query: string,
    configuredUrl: string
  ): Promise<WebSearchResultItem[]> {
    let parsed: URL;
    const usesQueryPlaceholder = configuredUrl.includes("{query}");
    const resolvedInput = usesQueryPlaceholder
      ? configuredUrl.replace(/\{query\}/g, encodeURIComponent(query))
      : configuredUrl;
    try {
      parsed = new URL(resolvedInput);
    } catch {
      throw new Error(`Invalid KOKORO_WEB_SEARCH_URL: ${configuredUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported web search protocol: ${parsed.protocol}`);
    }

    const isTavily = parsed.hostname.toLowerCase().includes("tavily.com");
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      Accept: "application/json, text/html;q=0.5"
    };
    if (this.apiKey && !isTavily) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let requestUrl = parsed.toString();
    let requestInit: RequestInit;
    if (isTavily) {
      headers["Content-Type"] = "application/json";
      requestInit = {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...(this.apiKey ? { api_key: this.apiKey } : {}),
          query,
          max_results: this.maxResults
        }),
        signal: AbortSignal.timeout(this.timeoutMs)
      };
    } else {
      if (!usesQueryPlaceholder) {
        parsed.searchParams.set("q", query);
        if (!parsed.searchParams.has("format")) {
          parsed.searchParams.set("format", "json");
        }
        requestUrl = parsed.toString();
      }
      requestInit = {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs)
      };
    }

    const response = await this.executeFetch(requestUrl, requestInit, parsed.hostname);
    const bodyText = await readBoundedResponseText(response, this.maxBodyBytes);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      throw new Error(
        `Web search endpoint ${parsed.hostname} returned non-JSON response`
      );
    }

    return parseJsonSearchResults(parsedJson, this.maxResults);
  }

  private async searchDuckDuckGoHtml(
    query: string
  ): Promise<WebSearchResultItem[]> {
    const url = `${DUCKDUCKGO_HTML_ENDPOINT}?q=${encodeURIComponent(query)}`;
    const response = await this.executeFetch(
      url,
      {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": this.userAgent,
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5"
        },
        signal: AbortSignal.timeout(this.timeoutMs)
      },
      "duckduckgo"
    );

    const html = await readBoundedResponseText(response, this.maxBodyBytes);
    const results = parseDuckDuckGoHtmlResults(html, this.maxResults);
    if (
      results.length === 0 &&
      /(?:anomaly-modal|cc=bot|Please complete the following challenge)/i.test(html)
    ) {
      throw new Error("DuckDuckGo search returned a bot challenge or blocked page");
    }

    return results;
  }

  private async executeFetch(
    url: string,
    init: RequestInit,
    backendLabel: string
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Web search request failed (${backendLabel}): ${reason}`);
    }

    if (!response.ok) {
      const statusLabel = response.statusText
        ? `HTTP ${response.status} ${response.statusText}`
        : `HTTP ${response.status}`;
      throw new Error(`Web search ${statusLabel} (${backendLabel})`);
    }

    return response;
  }
}

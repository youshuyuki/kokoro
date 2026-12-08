import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import type { AddressInfo } from "node:net";
import type {
  CaptureLink,
  CaptureRecord,
  RelatedCaptureReference,
  TaskRecord,
  WebConsoleOptions,
  WebServerAddress
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import { toLocalTimeParts } from "../time/local-time.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import type { KnowledgeIndex } from "../workspace/knowledge-index.js";
import type { MarkdownArchive } from "../workspace/markdown-archive.js";
import {
  ProfileValidationError,
  type ProfileStore
} from "../workspace/profile-store.js";
import { renderWebConsoleHtml } from "./console-html.js";
import type {
  ApiErrorResponse,
  ArchiveSearchResponse,
  ArchiveTimelineItem,
  CaptureDetailDto,
  CapturePipelineSummaryItem,
  ObservabilityResponse,
  ProfileResponse,
  ProfileUpdateRequest,
  TaskWithStepsDto
} from "./types.js";

export interface WebApiServerDeps {
  db: WorkspaceDatabase;
  archive: MarkdownArchive;
  profileStore: ProfileStore;
  knowledgeIndex: KnowledgeIndex;
  clock: Clock;
  timezoneOffsetMinutes: number;
}

const DEFAULT_ARCHIVE_LIMIT = 50;
const MAX_ARCHIVE_LIMIT = 500;

function sendJson<T>(
  res: ServerResponse,
  statusCode: number,
  payload: T
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

class HttpBodyError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 512 * 1024
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new HttpBodyError(413, "Request body too large");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new HttpBodyError(400, "Empty JSON request body");
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpBodyError(400, "Invalid JSON request body");
  }
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  const payload: ApiErrorResponse = { error: message };
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(body);
}

function parsePositiveIntParam(
  raw: string | null,
  defaultValue: number,
  maxValue: number,
  paramName: string
): number {
  if (raw === null || raw.trim() === "") {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`Invalid ${paramName} parameter: ${raw}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new RangeError(`Invalid ${paramName} parameter: ${raw}`);
  }
  return Math.min(parsed, maxValue);
}

function parseDayKeyParam(
  raw: string | null,
  clock: Clock,
  timezoneOffsetMinutes: number
): string {
  if (raw === null || raw.trim() === "") {
    return toLocalTimeParts(clock.now().getTime(), timezoneOffsetMinutes).dayKey;
  }
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new RangeError(`Invalid day parameter (expected YYYY-MM-DD): ${raw}`);
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar date for day parameter: ${raw}`);
  }
  return trimmed;
}

function mapTaskWithSteps(task: TaskRecord, db: WorkspaceDatabase): TaskWithStepsDto {
  const steps = db.listTaskSteps(task.id);
  return {
    ...task,
    steps,
    ...(task.kind === "soft_intent"
      ? { decayState: task.status === "decayed" ? "decayed" : "active" }
      : {})
  };
}

function mapCapturePipelineSummary(
  capture: CaptureRecord
): CapturePipelineSummaryItem {
  return {
    id: capture.id,
    title:
      capture.title ??
      capture.originalLinks[0]?.title ??
      capture.rawAnnotations[0]?.slice(0, 60) ??
      capture.id,
    digestionStatus: capture.digestionStatus,
    extractionQuality: capture.extractionQuality,
    extractionMethod: capture.extractionMethod,
    extractionError: capture.extractionError,
    markdownPath: capture.markdownPath,
    sourceItemCount: capture.sourceItems.length,
    linkCount: capture.originalLinks.length,
    createdAtMs: capture.createdAtMs,
    updatedAtMs: capture.updatedAtMs,
    digestedAtMs: capture.digestedAtMs
  };
}

function extractResearchTitle(task: TaskRecord): string {
  const firstLine = task.resultText
    ?.split(/\r?\n/)[0]
    ?.replace(/\s*\[部分结果\]$/, "")
    .trim();
  return firstLine || task.title || task.payloadText;
}

function extractResearchSummary(resultText: string | undefined): string | undefined {
  if (!resultText) {
    return undefined;
  }
  const match = resultText.match(/(?:^|\n)结论：([\s\S]*?)(?:\n(?:关键发现|未尽之处|来源)：|$)/);
  if (match && match[1].trim()) {
    return match[1].trim();
  }
  return resultText.trim();
}

function extractResearchLinks(metadata: Record<string, unknown>): CaptureLink[] {
  const linkMap = new Map<string, CaptureLink>();

  const addLink = (url: string, title?: string) => {
    const trimmed = url.trim();
    if (!trimmed) {
      return;
    }
    const existing = linkMap.get(trimmed);
    if (!existing) {
      linkMap.set(trimmed, title ? { url: trimmed, title } : { url: trimmed });
    } else if (!existing.title && title) {
      existing.title = title;
    }
  };

  if (Array.isArray(metadata.sources)) {
    for (const item of metadata.sources) {
      if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
        const src = item as { url: string; title?: unknown };
        addLink(src.url, typeof src.title === "string" ? src.title : undefined);
      }
    }
  }

  if (Array.isArray(metadata.seedLinks)) {
    for (const rawUrl of metadata.seedLinks) {
      if (typeof rawUrl === "string") {
        addLink(rawUrl);
      }
    }
  }

  return Array.from(linkMap.values());
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function mapCaptureToTimelineItem(
  capture: CaptureRecord,
  scores?: {
    score: number;
    lexicalScore: number;
    semanticScore: number;
    matchedTerms: string[];
  }
): ArchiveTimelineItem {
  const title =
    capture.title ??
    capture.originalLinks[0]?.title ??
    capture.rawAnnotations[0]?.slice(0, 60) ??
    capture.id;
  const summary =
    capture.summary ??
    (capture.digestionStatus !== "completed"
      ? "正在后台消化提取中..."
      : capture.rawText.slice(0, 140) || undefined);

  return {
    id: capture.id,
    entryKind: "capture",
    timestampMs: capture.createdAtMs,
    title,
    summary,
    keyPoints: [...capture.keyPoints],
    tags: [...capture.tags],
    worthWatching: capture.worthWatching,
    originalLinks: capture.originalLinks.map((link) => ({ ...link })),
    rawAnnotations: [...capture.rawAnnotations],
    relatedCaptures: capture.relatedCaptures.map((rel) => ({ ...rel })),
    digestionStatus: capture.digestionStatus,
    extractionQuality: capture.extractionQuality,
    extractionMethod: capture.extractionMethod,
    extractionError: capture.extractionError,
    markdownPath: capture.markdownPath,
    ...(scores
      ? {
          score: scores.score,
          lexicalScore: scores.lexicalScore,
          semanticScore: scores.semanticScore,
          matchedTerms: scores.matchedTerms
        }
      : {}),
    createdAtMs: capture.createdAtMs,
    updatedAtMs: capture.updatedAtMs,
    completedAtMs: capture.digestedAtMs
  };
}

function mapResearchTaskToTimelineItem(
  task: TaskRecord,
  db: WorkspaceDatabase,
  scores?: { score: number; matchedTerms: string[] }
): ArchiveTimelineItem {
  const meta = task.metadata ?? {};
  const relatedCaptures: RelatedCaptureReference[] = [];
  if (typeof meta.captureId === "string" && meta.captureId.trim()) {
    const linked = db.getCaptureById(meta.captureId.trim());
    relatedCaptures.push({
      captureId: meta.captureId.trim(),
      title: linked?.title,
      relation: "continuation",
      reason: "基于历史 Capture 发起的后台深度调研",
      score: 1,
      createdAtMs: linked?.createdAtMs
    });
  }

  return {
    id: task.id,
    entryKind: "research_task",
    timestampMs: task.completedAtMs ?? task.createdAtMs,
    title: extractResearchTitle(task),
    summary: extractResearchSummary(task.resultText),
    keyPoints: readStringArray(meta.keyFindings),
    tags: ["deep_research"],
    originalLinks: extractResearchLinks(meta),
    rawAnnotations: [],
    relatedCaptures,
    markdownPath: typeof meta.markdownPath === "string" ? meta.markdownPath : undefined,
    query: task.payloadText,
    taskStatus: task.status,
    isPartial: typeof meta.isPartial === "boolean" ? meta.isPartial : undefined,
    terminationReason:
      typeof meta.terminationReason === "string" ? meta.terminationReason : undefined,
    gaps: readStringArray(meta.gaps),
    stepsExecuted:
      typeof meta.stepsExecuted === "number" ? meta.stepsExecuted : undefined,
    ...(scores
      ? {
          score: scores.score,
          matchedTerms: scores.matchedTerms
        }
      : {}),
    createdAtMs: task.createdAtMs,
    updatedAtMs: task.updatedAtMs,
    completedAtMs: task.completedAtMs
  };
}

const RESEARCH_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "with",
  "this",
  "from",
  "are",
  "was",
  "were",
  "的",
  "了",
  "和",
  "与",
  "在",
  "是",
  "我",
  "关于"
]);

function extractQueryTermsForTasks(queryText: string): string[] {
  const terms = new Set<string>();
  const asciiMatches = queryText.match(/[a-z0-9][a-z0-9._+-]*/gi) ?? [];
  for (const raw of asciiMatches) {
    const token = raw.toLowerCase();
    if (token.length >= 2 && !RESEARCH_STOP_WORDS.has(token)) {
      terms.add(token);
    }
  }

  const cjkRuns = queryText.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 6 && !RESEARCH_STOP_WORDS.has(run)) {
      terms.add(run);
    }
    for (let i = 0; i <= run.length - 2; i++) {
      const bi = run.slice(i, i + 2);
      if (!RESEARCH_STOP_WORDS.has(bi)) {
        terms.add(bi);
      }
    }
    for (let i = 0; i <= run.length - 3; i++) {
      const tri = run.slice(i, i + 3);
      if (!RESEARCH_STOP_WORDS.has(tri)) {
        terms.add(tri);
      }
    }
  }

  return Array.from(terms);
}

function searchCompletedResearchTasks(
  query: string,
  tasks: TaskRecord[],
  db: WorkspaceDatabase
): ArchiveTimelineItem[] {
  const terms = extractQueryTermsForTasks(query);
  const queryLower = query.trim().toLowerCase();
  if (terms.length === 0 && !queryLower) {
    return [];
  }

  const hits: ArchiveTimelineItem[] = [];
  for (const task of tasks) {
    const meta = task.metadata ?? {};
    const links = extractResearchLinks(meta);
    const haystack = [
      extractResearchTitle(task),
      task.payloadText,
      task.resultText ?? "",
      ...readStringArray(meta.keyFindings),
      ...readStringArray(meta.gaps),
      ...links.flatMap((l) => [l.title ?? "", l.url])
    ]
      .join("\n")
      .toLowerCase();

    const matchedTerms = terms.filter((term) => haystack.includes(term));
    const exactPhraseHit = queryLower.length >= 2 && haystack.includes(queryLower);
    if (matchedTerms.length === 0 && !exactPhraseHit) {
      continue;
    }

    const coverage =
      terms.length > 0 ? matchedTerms.length / terms.length : 1;
    const score = Number(
      Math.min(1, 0.32 + coverage * 0.52 + (exactPhraseHit ? 0.16 : 0)).toFixed(4)
    );
    hits.push(
      mapResearchTaskToTimelineItem(task, db, {
        score,
        matchedTerms:
          matchedTerms.length > 0 ? matchedTerms.slice(0, 6) : [query.trim()]
      })
    );
  }

  return hits;
}

export function createWebApiHandler(
  deps: WebApiServerDeps
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/" || pathname === "/index.html") {
        if (method !== "GET") {
          sendError(res, 405, "Method not allowed", { Allow: "GET" });
          return;
        }
        const html = renderWebConsoleHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(html);
        return;
      }

      if (pathname === "/api/archive") {
        if (method !== "GET") {
          sendError(res, 405, "Method not allowed", { Allow: "GET" });
          return;
        }
        let limit: number;
        try {
          limit = parsePositiveIntParam(
            url.searchParams.get("limit"),
            DEFAULT_ARCHIVE_LIMIT,
            MAX_ARCHIVE_LIMIT,
            "limit"
          );
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid limit");
          return;
        }

        const query = (url.searchParams.get("q") ?? "").trim();
        let items: ArchiveTimelineItem[];

        if (query.length > 0) {
          deps.knowledgeIndex.syncMissingVectors();
          const captureHits = deps.knowledgeIndex.search(query, {
            limit,
            minScore: 0.05
          });
          const completedResearch = deps.db.listTasks({
            kind: "deep_research",
            status: "completed",
            limit: MAX_ARCHIVE_LIMIT
          });
          const researchHits = searchCompletedResearchTasks(
            query,
            completedResearch,
            deps.db
          );

          items = [
            ...captureHits.map((hit) =>
              mapCaptureToTimelineItem(hit.capture, {
                score: hit.score,
                lexicalScore: hit.lexicalScore,
                semanticScore: hit.semanticScore,
                matchedTerms: hit.matchedTerms
              })
            ),
            ...researchHits
          ];
          items.sort(
            (a, b) =>
              (b.score ?? 0) - (a.score ?? 0) ||
              b.timestampMs - a.timestampMs ||
              b.id.localeCompare(a.id)
          );
        } else {
          const captures = deps.db.listAllCaptures(limit);
          const researchTasks = deps.db.listTasks({
            kind: "deep_research",
            status: "completed",
            limit
          });

          items = [
            ...captures.map((capture) => mapCaptureToTimelineItem(capture)),
            ...researchTasks.map((task) => mapResearchTaskToTimelineItem(task, deps.db))
          ];
          items.sort(
            (a, b) => b.timestampMs - a.timestampMs || b.id.localeCompare(a.id)
          );
        }

        const sliced = items.slice(0, limit);
        const response: ArchiveSearchResponse = {
          query,
          total: sliced.length,
          items: sliced
        };
        sendJson(res, 200, response);
        return;
      }

      const captureMatch = pathname.match(/^\/api\/captures\/([^/]+)$/);
      if (captureMatch) {
        if (method !== "GET") {
          sendError(res, 405, "Method not allowed", { Allow: "GET" });
          return;
        }
        let captureId: string;
        try {
          captureId = decodeURIComponent(captureMatch[1]).trim();
        } catch {
          sendError(res, 400, "Invalid capture ID encoding");
          return;
        }
        if (!captureId) {
          sendError(res, 400, "Missing capture ID");
          return;
        }
        const capture = deps.db.getCaptureById(captureId);
        if (!capture) {
          sendError(res, 404, `Capture not found: ${captureId}`);
          return;
        }
        const detail: CaptureDetailDto = {
          ...capture,
          markdownContent: deps.archive.readCapture(capture)
        };
        sendJson(res, 200, detail);
        return;
      }

      if (pathname === "/api/observability") {
        if (method !== "GET") {
          sendError(res, 405, "Method not allowed", { Allow: "GET" });
          return;
        }
        let dayKey: string;
        let limit: number;
        try {
          dayKey = parseDayKeyParam(
            url.searchParams.get("day"),
            deps.clock,
            deps.timezoneOffsetMinutes
          );
          limit = parsePositiveIntParam(
            url.searchParams.get("limit"),
            100,
            MAX_ARCHIVE_LIMIT,
            "limit"
          );
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid query parameters");
          return;
        }

        const attentionGateLogs = deps.db.listAttentionGateLogs(limit);
        const tasks = deps.db
          .listTasks({ limit })
          .map((task) => mapTaskWithSteps(task, deps.db));
        const tokenSpend = deps.db.getDailyTokenSpend(
          dayKey,
          deps.timezoneOffsetMinutes
        );
        const counts = deps.db.getCapturePipelineCounts();
        const recentCaptures = deps.db
          .listAllCaptures(limit)
          .map(mapCapturePipelineSummary);

        const response: ObservabilityResponse = {
          dayKey,
          timezoneOffsetMinutes: deps.timezoneOffsetMinutes,
          attentionGateLogs,
          tasks,
          tokenSpend,
          capturePipeline: {
            counts,
            recent: recentCaptures
          }
        };
        sendJson(res, 200, response);
        return;
      }

      const taskStepsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/steps$/);
      if (taskStepsMatch) {
        if (method !== "GET") {
          sendError(res, 405, "Method not allowed", { Allow: "GET" });
          return;
        }
        let taskId: string;
        try {
          taskId = decodeURIComponent(taskStepsMatch[1]).trim();
        } catch {
          sendError(res, 400, "Invalid task ID encoding");
          return;
        }
        if (!taskId) {
          sendError(res, 400, "Missing task ID");
          return;
        }
        const task = deps.db.getTaskById(taskId);
        if (!task) {
          sendError(res, 404, `Task not found: ${taskId}`);
          return;
        }
        sendJson(res, 200, mapTaskWithSteps(task, deps.db));
        return;
      }

      if (pathname === "/api/profile") {
        if (method === "GET") {
          const result: ProfileResponse = deps.profileStore.readMarkdownAndProfile();
          sendJson(res, 200, result);
          return;
        }
        if (method === "PUT") {
          let rawBody: unknown;
          try {
            rawBody = await readJsonBody(req);
          } catch (err) {
            if (err instanceof HttpBodyError) {
              sendError(res, err.statusCode, err.message);
              return;
            }
            sendError(res, 400, "Invalid request body");
            return;
          }

          if (
            !rawBody ||
            typeof rawBody !== "object" ||
            Array.isArray(rawBody) ||
            typeof (rawBody as Partial<ProfileUpdateRequest>).markdown !== "string"
          ) {
            sendError(res, 400, "Request body must be a JSON object with string field 'markdown'");
            return;
          }

          const body = rawBody as ProfileUpdateRequest;
          try {
            const updated: ProfileResponse = deps.profileStore.writeRawMarkdown(
              body.markdown
            );
            sendJson(res, 200, updated);
          } catch (err) {
            if (err instanceof ProfileValidationError) {
              sendError(res, 400, err.message);
              return;
            }
            throw err;
          }
          return;
        }

        sendError(res, 405, "Method not allowed", { Allow: "GET, PUT" });
        return;
      }

      sendError(res, 404, `Not found: ${pathname}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal server error";
      if (!res.headersSent) {
        sendError(res, 500, message);
      } else {
        res.end();
      }
    }
  };
}

function formatServerUrl(host: string, port: number): string {
  const formattedHost = host.includes(":") && !host.startsWith("[")
    ? `[${host}]`
    : host;
  return `http://${formattedHost}:${port}`;
}

export class KokoroWebServer {
  private readonly handler: (
    req: IncomingMessage,
    res: ServerResponse
  ) => Promise<void>;
  private server: Server | undefined;
  private address: WebServerAddress | undefined;
  private startingPromise: Promise<WebServerAddress> | undefined;

  constructor(deps: WebApiServerDeps) {
    this.handler = createWebApiHandler(deps);
  }

  getAddress(): WebServerAddress | undefined {
    return this.address;
  }

  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    return this.handler(req, res);
  }

  async start(
    options?: Omit<WebConsoleOptions, "enabled">
  ): Promise<WebServerAddress> {
    if (this.address) {
      return this.address;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    const startPromise = (async () => {
      const host = options?.host?.trim() || "127.0.0.1";
      const port = options?.port ?? 3210;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new RangeError(`Invalid web server port: ${port}`);
      }

      const server = createServer((req, res) => {
        void this.handler(req, res);
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });

      const bound = server.address() as AddressInfo | null;
      const resolvedPort = bound?.port ?? port;
      const resolvedHost =
        bound?.address && bound.address !== "0.0.0.0" && bound.address !== "::"
          ? bound.address
          : host;

      this.server = server;
      this.address = {
        host: resolvedHost,
        port: resolvedPort,
        url: formatServerUrl(resolvedHost, resolvedPort)
      };
      return this.address;
    })();

    this.startingPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.startingPromise === startPromise) {
        this.startingPromise = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    if (this.startingPromise) {
      await this.startingPromise.catch(() => undefined);
    }
    const server = this.server;
    this.server = undefined;
    this.address = undefined;
    if (!server) {
      return;
    }
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

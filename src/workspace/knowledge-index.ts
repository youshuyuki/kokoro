import type {
  CaptureRecord,
  RelatedCaptureCandidate,
  RelatedCaptureReference
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { WorkspaceDatabase } from "./database.js";

const URL_REGEX = /https?:\/\/[^\s<>"')\]\}]+/gi;

const STOP_WORDS = new Set([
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
  "have",
  "has",
  "had",
  "not",
  "but",
  "you",
  "your",
  "into",
  "about",
  "what",
  "when",
  "where",
  "which",
  "http",
  "https",
  "www",
  "com",
  "org",
  "net",
  "example",
  "html",
  "的",
  "了",
  "和",
  "与",
  "在",
  "是",
  "我",
  "你",
  "他",
  "她",
  "它",
  "也",
  "都",
  "就",
  "而",
  "被",
  "把",
  "给",
  "让",
  "对",
  "为",
  "以",
  "之",
  "有",
  "没有",
  "可以",
  "应该",
  "什么",
  "怎么",
  "为什么",
  "之前",
  "以前",
  "关于",
  "请问",
  "说了啥",
  "看看",
  "那个",
  "这个",
  "一个",
  "一些",
  "或者",
  "以及",
  "还是",
  "但是",
  "如果",
  "因为",
  "所以",
  "不是",
  "而是",
  "而不是",
  "采用",
  "使用",
  "笔记",
  "文章",
  "内容",
  "记录"
]);

const CJK_FILLER_CHARS = new Set([
  "的",
  "了",
  "是",
  "在",
  "有",
  "和",
  "与",
  "及",
  "也",
  "都",
  "很",
  "吗",
  "呢",
  "吧",
  "啊",
  "把",
  "被",
  "给",
  "让",
  "对",
  "为",
  "之",
  "而",
  "且",
  "或",
  "就",
  "还",
  "又",
  "更",
  "最",
  "这",
  "那",
  "个",
  "些",
  "么",
  "啥",
  "谁",
  "哪"
]);

const POSITIVE_PREFIX_REGEX =
  /(?:支持|强烈推荐|推荐|提倡|主张|赞同|看好|优先采用|优先使用|值得|适合|首选)/g;
const POSITIVE_SUFFIX_REGEX =
  /(?:最佳选择|更好|更优|实用|可靠|很强|很有用|值得用|首选)/g;
const NEGATIVE_PREFIX_REGEX =
  /(?:反对|不支持|不推荐|不建议|不值得|不看好|不赞同|质疑|反驳|否定|拒绝|弃用|慎用|避免|放弃|别用|不要用)/g;
const NEGATIVE_SUFFIX_REGEX =
  /(?:不可取|没必要|有弊端|太重|过时|不如|是错的|不适用|不适合|弊大于利|问题很大)/g;
const EXPLICIT_CONTRADICTION_REGEX =
  /(?:观点冲突|截然相反|正好相反|恰好相反|直接反驳|推翻了|打脸)/;

function stripUrls(text: string): string {
  return text.replace(URL_REGEX, " ").trim();
}

function addTermWeight(
  map: Map<string, number>,
  term: string,
  weight: number
): void {
  const normalized = term.trim().toLowerCase();
  if (!normalized || STOP_WORDS.has(normalized)) {
    return;
  }
  map.set(normalized, (map.get(normalized) ?? 0) + weight);
}

function extractTextFeatures(
  text: string,
  fieldWeight: number,
  target: Map<string, number>
): void {
  const cleaned = stripUrls(text);
  if (!cleaned) {
    return;
  }

  const asciiMatches = cleaned.match(/[a-z0-9][a-z0-9._+-]*/gi) ?? [];
  for (const raw of asciiMatches) {
    const token = raw.toLowerCase();
    if (token.length >= 2) {
      addTermWeight(target, token, fieldWeight * 1.1);
    }
    const parts = token.split(/[._+-]+/).filter((p) => p.length >= 2);
    if (parts.length > 1) {
      for (const part of parts) {
        addTermWeight(target, part, fieldWeight * 0.9);
      }
    }
  }

  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!CJK_FILLER_CHARS.has(run)) {
        addTermWeight(target, run, fieldWeight * 0.35);
      }
      continue;
    }

    for (let i = 0; i < run.length; i++) {
      const ch = run[i];
      if (!CJK_FILLER_CHARS.has(ch)) {
        addTermWeight(target, ch, fieldWeight * 0.18);
      }
      if (i + 2 <= run.length) {
        const bigram = run.slice(i, i + 2);
        if (!CJK_FILLER_CHARS.has(bigram[0]) || !CJK_FILLER_CHARS.has(bigram[1])) {
          addTermWeight(target, bigram, fieldWeight * 1.0);
        }
      }
      if (i + 3 <= run.length) {
        const trigram = run.slice(i, i + 3);
        addTermWeight(target, trigram, fieldWeight * 1.2);
      }
    }
  }
}

function buildSublinearTfVector(rawCounts: Map<string, number>): {
  vector: Record<string, number>;
  norm: number;
  docLength: number;
} {
  const vector: Record<string, number> = {};
  let sumSquares = 0;
  let docLength = 0;
  for (const [term, count] of rawCounts.entries()) {
    if (count <= 0) {
      continue;
    }
    const tf = 1 + Math.log(count);
    vector[term] = tf;
    sumSquares += tf * tf;
    docLength += 1;
  }
  return {
    vector,
    norm: Math.sqrt(sumSquares),
    docLength
  };
}

function buildCaptureRawCounts(fields: {
  title?: string;
  summary?: string;
  keyPoints?: string[];
  extractedContent?: string;
  tags?: string[];
  rawAnnotations?: string[];
  rawText?: string;
}): Map<string, number> {
  const counts = new Map<string, number>();
  if (fields.title) {
    extractTextFeatures(fields.title, 2.2, counts);
  }
  if (fields.tags && fields.tags.length > 0) {
    extractTextFeatures(fields.tags.join(" "), 2.2, counts);
  }
  if (fields.summary) {
    extractTextFeatures(fields.summary, 1.5, counts);
  }
  if (fields.keyPoints && fields.keyPoints.length > 0) {
    extractTextFeatures(fields.keyPoints.join(" "), 1.3, counts);
  }
  if (fields.extractedContent) {
    extractTextFeatures(fields.extractedContent, 1.1, counts);
  }
  if (fields.rawAnnotations && fields.rawAnnotations.length > 0) {
    extractTextFeatures(fields.rawAnnotations.join(" "), 1.2, counts);
  }
  if (fields.rawText) {
    extractTextFeatures(fields.rawText, 0.9, counts);
  }
  return counts;
}

function extractSearchPhrases(queryText: string): {
  trigramTerms: string[];
  likeTerms: string[];
} {
  const cleaned = stripUrls(queryText);
  const trigramSet = new Set<string>();
  const likeSet = new Set<string>();

  const asciiTokens = cleaned.match(/[a-z0-9][a-z0-9._+-]*/gi) ?? [];
  for (const raw of asciiTokens) {
    const token = raw.toLowerCase();
    if (STOP_WORDS.has(token)) {
      continue;
    }
    if (token.length >= 3) {
      trigramSet.add(token);
      likeSet.add(token);
    } else if (token.length >= 1) {
      likeSet.add(token);
    }
  }

  let cjkSource = cleaned;
  for (const stop of STOP_WORDS) {
    if (/[\u4e00-\u9fff]/.test(stop) && stop.length >= 2) {
      cjkSource = cjkSource.split(stop).join(" ");
    }
  }

  const cjkSegments = cjkSource.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const rawSeg of cjkSegments) {
    // Trim leading/trailing single filler characters
    let seg = rawSeg;
    while (seg.length > 0 && CJK_FILLER_CHARS.has(seg[0])) {
      seg = seg.slice(1);
    }
    while (seg.length > 0 && CJK_FILLER_CHARS.has(seg[seg.length - 1])) {
      seg = seg.slice(0, -1);
    }
    if (!seg || STOP_WORDS.has(seg)) {
      continue;
    }

    if (seg.length <= 2) {
      likeSet.add(seg);
      continue;
    }

    if (seg.length <= 6) {
      trigramSet.add(seg);
      likeSet.add(seg);
    }

    // Add sliding 3-char and 2-char phrases for longer CJK clauses
    for (let i = 0; i <= seg.length - 3; i++) {
      const sub = seg.slice(i, i + 3);
      if (!STOP_WORDS.has(sub)) {
        trigramSet.add(sub);
      }
    }
    for (let i = 0; i <= seg.length - 2; i++) {
      const bi = seg.slice(i, i + 2);
      if (!STOP_WORDS.has(bi) && !CJK_FILLER_CHARS.has(bi[0]) && !CJK_FILLER_CHARS.has(bi[1])) {
        likeSet.add(bi);
      }
    }
  }

  return {
    trigramTerms: Array.from(trigramSet).slice(0, 16),
    likeTerms: Array.from(likeSet).slice(0, 16)
  };
}

function buildFtsMatchExpression(terms: string[]): string | undefined {
  if (terms.length === 0) {
    return undefined;
  }
  return terms
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(" OR ");
}

function getCaptureSemanticText(capture: {
  title?: string;
  summary?: string;
  keyPoints: string[];
  tags: string[];
  rawAnnotations: string[];
  rawText: string;
}): string {
  return [
    capture.title ?? "",
    capture.summary ?? "",
    capture.keyPoints.join("。"),
    capture.tags.join(" "),
    capture.rawAnnotations.join("。"),
    stripUrls(capture.rawText)
  ]
    .filter(Boolean)
    .join("\n");
}

function extractTopicTerms(text: string): string[] {
  const counts = new Map<string, number>();
  extractTextFeatures(text, 1, counts);
  return Array.from(counts.keys()).filter((term) => term.length >= 2);
}

type Stance = "positive" | "negative" | "neutral";

function detectTopicStance(text: string, sharedTopics: string[]): Stance {
  if (sharedTopics.length === 0) {
    return "neutral";
  }
  const clauses = text
    .split(/[。！？；\n,，]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  let posHits = 0;
  let negHits = 0;

  for (const clause of clauses) {
    const lowerClause = clause.toLowerCase();
    const clauseTopics = sharedTopics.filter((t) => lowerClause.includes(t));
    if (clauseTopics.length === 0) {
      continue;
    }

    for (const negPrefixMatch of clause.matchAll(NEGATIVE_PREFIX_REGEX)) {
      if (negPrefixMatch.index !== undefined) {
        const afterText = clause
          .slice(negPrefixMatch.index + negPrefixMatch[0].length)
          .toLowerCase();
        if (clauseTopics.some((t) => afterText.includes(t))) {
          negHits += 1;
        }
      }
    }

    for (const negSuffixMatch of clause.matchAll(NEGATIVE_SUFFIX_REGEX)) {
      if (negSuffixMatch.index !== undefined) {
        const beforeText = clause.slice(0, negSuffixMatch.index).toLowerCase();
        if (clauseTopics.some((t) => beforeText.includes(t))) {
          negHits += 1;
        }
      }
    }

    for (const posPrefixMatch of clause.matchAll(POSITIVE_PREFIX_REGEX)) {
      if (posPrefixMatch.index !== undefined) {
        const prevChar = clause[posPrefixMatch.index - 1] ?? "";
        if (/[不没非无]/.test(prevChar)) {
          continue;
        }
        const afterText = clause
          .slice(posPrefixMatch.index + posPrefixMatch[0].length)
          .toLowerCase();
        if (clauseTopics.some((t) => afterText.includes(t))) {
          posHits += 1;
        }
      }
    }

    for (const posSuffixMatch of clause.matchAll(POSITIVE_SUFFIX_REGEX)) {
      if (posSuffixMatch.index !== undefined) {
        const prevChar = clause[posSuffixMatch.index - 1] ?? "";
        if (/[不没非无]/.test(prevChar)) {
          continue;
        }
        const beforeText = clause.slice(0, posSuffixMatch.index).toLowerCase();
        if (clauseTopics.some((t) => beforeText.includes(t))) {
          posHits += 1;
        }
      }
    }
  }

  if (negHits > posHits) {
    return "negative";
  }
  if (posHits > negHits) {
    return "positive";
  }
  return "neutral";
}

export interface KnowledgeSearchResult {
  capture: CaptureRecord;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  matchedTerms: string[];
}

export class KnowledgeIndex {
  private readonly db: WorkspaceDatabase;
  private readonly clock: Clock;

  constructor(deps: { db: WorkspaceDatabase; clock: Clock }) {
    this.db = deps.db;
    this.clock = deps.clock;
  }

  indexCapture(capture: CaptureRecord): void {
    const rawCounts = buildCaptureRawCounts({
      title: capture.title,
      summary: capture.summary,
      keyPoints: capture.keyPoints,
      extractedContent: capture.extractedContent,
      tags: capture.tags,
      rawAnnotations: capture.rawAnnotations,
      rawText: capture.rawText
    });
    const { vector, norm, docLength } = buildSublinearTfVector(rawCounts);
    this.db.upsertCaptureVector(
      capture.id,
      JSON.stringify(vector),
      norm,
      docLength,
      this.clock.now().getTime()
    );
  }

  syncMissingVectors(): void {
    const existingIds = new Set(
      this.db.listCaptureVectors().map((row) => row.captureId)
    );
    const completed = this.db.listCompletedCaptures(1000);
    for (const capture of completed) {
      if (!existingIds.has(capture.id)) {
        this.indexCapture(capture);
      }
    }
  }

  search(
    queryText: string,
    options?: {
      excludeCaptureId?: string;
      limit?: number;
      minScore?: number;
    }
  ): KnowledgeSearchResult[] {
    const limit = options?.limit ?? 5;
    const minScore = options?.minScore ?? 0.08;
    const excludeId = options?.excludeCaptureId;

    const queryCounts = new Map<string, number>();
    extractTextFeatures(queryText, 1.0, queryCounts);
    if (queryCounts.size === 0) {
      return [];
    }

    const { trigramTerms, likeTerms } = extractSearchPhrases(queryText);
    const lexicalScores = new Map<string, number>();

    // 1. SQLite FTS5 trigram match
    const ftsExpr = buildFtsMatchExpression(trigramTerms);
    if (ftsExpr) {
      try {
        const ftsRows = this.db.searchCapturesFts(ftsExpr, limit * 5);
        for (const row of ftsRows) {
          if (row.captureId === excludeId) {
            continue;
          }
          // SQLite bm25() returns negative values where more negative = better match
          const normalized = 1 / (1 + Math.exp(row.rank * 0.35));
          lexicalScores.set(
            row.captureId,
            Math.max(lexicalScores.get(row.captureId) ?? 0, normalized)
          );
        }
      } catch {
        // Ignore FTS query syntax anomalies and continue with LIKE + semantic vectors
      }
    }

    // 2. Fallback SQL LIKE search (supports 1-2 char CJK & short ASCII terms)
    if (likeTerms.length > 0) {
      const likeRows = this.db.searchCapturesLike(likeTerms, limit * 5);
      for (const row of likeRows) {
        if (row.captureId === excludeId) {
          continue;
        }
        const coverage = Math.min(
          1,
          row.matchCount / Math.max(1, Math.min(likeTerms.length, 4))
        );
        const likeScore = 0.35 + 0.55 * coverage;
        lexicalScores.set(
          row.captureId,
          Math.max(lexicalScores.get(row.captureId) ?? 0, likeScore)
        );
      }
    }

    // 3. Lightweight TF-IDF cosine similarity over stored SQLite vectors
    const vectorRows = this.db.listCaptureVectors();
    const parsedVectors = new Map<string, Record<string, number>>();
    const docFreq = new Map<string, number>();
    const docCount = Math.max(1, vectorRows.length);

    for (const row of vectorRows) {
      const parsed = JSON.parse(row.vectorJson) as Record<string, number>;
      parsedVectors.set(row.captureId, parsed);
      for (const term of Object.keys(parsed)) {
        docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
      }
    }

    const queryTf = buildSublinearTfVector(queryCounts).vector;
    const queryWeighted = new Map<string, number>();
    let queryNormSq = 0;
    for (const [term, tf] of Object.entries(queryTf)) {
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log((docCount + 1) / (df + 1)) + 1;
      const w = tf * idf;
      queryWeighted.set(term, w);
      queryNormSq += w * w;
    }
    const queryNorm = Math.sqrt(queryNormSq);

    const semanticScores = new Map<string, number>();
    const matchedTermsMap = new Map<string, string[]>();

    if (queryNorm > 0) {
      for (const [captureId, docVec] of parsedVectors.entries()) {
        if (captureId === excludeId) {
          continue;
        }
        let dot = 0;
        let docNormSq = 0;
        const overlaps: string[] = [];

        for (const [term, tf] of Object.entries(docVec)) {
          const df = docFreq.get(term) ?? 0;
          const idf = Math.log((docCount + 1) / (df + 1)) + 1;
          const dw = tf * idf;
          docNormSq += dw * dw;
          const qw = queryWeighted.get(term);
          if (qw !== undefined) {
            dot += qw * dw;
            if (term.length >= 2) {
              overlaps.push(term);
            }
          }
        }

        const docNorm = Math.sqrt(docNormSq);
        if (dot > 0 && docNorm > 0) {
          const cosine = dot / (queryNorm * docNorm);
          semanticScores.set(captureId, cosine);
          if (overlaps.length > 0) {
            matchedTermsMap.set(
              captureId,
              Array.from(new Set(overlaps)).slice(0, 6)
            );
          }
        }
      }
    }

    const candidateIds = new Set<string>([
      ...lexicalScores.keys(),
      ...semanticScores.keys()
    ]);
    if (candidateIds.size === 0) {
      return [];
    }

    const captures = this.db.getCompletedCapturesByIds(Array.from(candidateIds));
    const captureById = new Map(captures.map((c) => [c.id, c]));

    const results: KnowledgeSearchResult[] = [];
    for (const captureId of candidateIds) {
      const capture = captureById.get(captureId);
      if (!capture) {
        continue;
      }
      const lexicalScore = lexicalScores.get(captureId) ?? 0;
      const semanticScore = semanticScores.get(captureId) ?? 0;
      const combined = Math.min(
        1,
        semanticScore * 0.72 + lexicalScore * 0.48
      );

      if (combined < minScore) {
        continue;
      }

      results.push({
        capture,
        score: Number(combined.toFixed(4)),
        lexicalScore: Number(lexicalScore.toFixed(4)),
        semanticScore: Number(semanticScore.toFixed(4)),
        matchedTerms: matchedTermsMap.get(captureId) ?? []
      });
    }

    results.sort((a, b) => b.score - a.score || b.capture.createdAtMs - a.capture.createdAtMs);
    return results.slice(0, limit);
  }

  findRelatedCandidates(
    queryFields: {
      excludeCaptureId?: string;
      title?: string;
      summary?: string;
      keyPoints?: string[];
      tags?: string[];
      rawAnnotations?: string[];
      rawText: string;
    },
    limit = 3
  ): RelatedCaptureCandidate[] {
    const queryText = [
      queryFields.title ?? "",
      queryFields.summary ?? "",
      (queryFields.keyPoints ?? []).join(" "),
      (queryFields.tags ?? []).join(" "),
      (queryFields.rawAnnotations ?? []).join(" "),
      stripUrls(queryFields.rawText)
    ]
      .filter(Boolean)
      .join("\n");

    const hits = this.search(queryText, {
      excludeCaptureId: queryFields.excludeCaptureId,
      limit,
      minScore: 0.16
    });

    return hits.map((hit) => ({
      captureId: hit.capture.id,
      title: hit.capture.title,
      summary: hit.capture.summary,
      keyPoints: hit.capture.keyPoints,
      tags: hit.capture.tags,
      rawAnnotations: hit.capture.rawAnnotations,
      score: hit.score,
      matchedTerms: hit.matchedTerms,
      createdAtMs: hit.capture.createdAtMs
    }));
  }

  discoverRelationsHeuristic(
    current: {
      title: string;
      summary: string;
      keyPoints: string[];
      tags: string[];
      rawAnnotations: string[];
      rawText: string;
    },
    candidates: RelatedCaptureCandidate[]
  ): RelatedCaptureReference[] {
    const currentText = getCaptureSemanticText(current);
    const currentTerms = new Set(extractTopicTerms(currentText));
    const references: RelatedCaptureReference[] = [];

    for (const candidate of candidates) {
      if (candidate.score < 0.16) {
        continue;
      }
      const candidateText = getCaptureSemanticText({
        title: candidate.title,
        summary: candidate.summary,
        keyPoints: candidate.keyPoints,
        tags: candidate.tags,
        rawAnnotations: candidate.rawAnnotations,
        rawText: ""
      });
      const candidateTerms = new Set(extractTopicTerms(candidateText));
      const sharedTopics = Array.from(currentTerms).filter((term) =>
        candidateTerms.has(term)
      );

      const topicLabel =
        (candidate.matchedTerms.length > 0
          ? candidate.matchedTerms
          : sharedTopics
        )
          .slice(0, 3)
          .join("、") || "主题相似";

      const currentStance = detectTopicStance(currentText, sharedTopics);
      const candidateStance = detectTopicStance(candidateText, sharedTopics);
      const isContradiction =
        EXPLICIT_CONTRADICTION_REGEX.test(currentText) ||
        (currentStance !== "neutral" &&
          candidateStance !== "neutral" &&
          currentStance !== candidateStance);

      references.push({
        captureId: candidate.captureId,
        title: candidate.title,
        relation: isContradiction ? "contradiction" : "related",
        reason: isContradiction
          ? `与历史观点存在冲突（聚焦：${topicLabel}）`
          : `主题关联（重合点：${topicLabel}）`,
        score: candidate.score,
        createdAtMs: candidate.createdAtMs
      });
    }

    return references;
  }

  formatHitsAsArchiveHints(hits: KnowledgeSearchResult[]): string[] {
    return hits.map((hit) => {
      const c = hit.capture;
      const title = c.title ?? c.id;
      const summary = c.summary ?? c.rawText.slice(0, 120);
      const tags = c.tags.length > 0 ? ` [${c.tags.join(", ")}]` : "";
      const timestamp = new Date(c.createdAtMs).toISOString();
      const links =
        c.originalLinks.length > 0
          ? c.originalLinks.map((l) => l.url).join(" | ")
          : "无";
      const keyPoints =
        c.keyPoints.length > 0 ? c.keyPoints.join("；") : "无";
      const annotations =
        c.rawAnnotations.length > 0 ? c.rawAnnotations.join(" / ") : "无";
      return `${title}${tags} (${timestamp})：摘要：${summary} | 要点：${keyPoints} | 原链：${links} | 当时批注：${annotations}`;
    });
  }

  formatArchiveHints(queryText: string, limit = 5): string[] {
    const hits = this.search(queryText, { limit, minScore: 0.08 });
    return this.formatHitsAsArchiveHints(hits);
  }
}

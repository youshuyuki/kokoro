import type {
  CaptureExtractMetadata,
  CaptureLink,
  CaptureRecord,
  CaptureSourceItem,
  ExtractionQuality,
  OwnerProfile
} from "../domain/types.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type { ExternalToolsPort } from "../ports/external-tools.js";
import type {
  DigestCaptureResult,
  ModelGateway,
  TokenUsage
} from "../ports/model-gateway.js";

export type ExtractorKind = "builtin" | "cli" | "mcp" | "custom";

export interface ExtractedPageInfo {
  url: string;
  title?: string;
  textContent?: string;
  coverImageUrl?: string;
  summary?: string;
  extractionStatus: "full" | "limited";
  errorReason?: string;
  extractorId?: string;
}

export interface ShareCardMetadata {
  url: string;
  title?: string;
  summary?: string;
  imageUrl?: string;
  app?: string;
}

export interface ExtractorContext {
  capture: CaptureRecord;
  links: CaptureLink[];
  sourceItems: CaptureSourceItem[];
  shareCards: ShareCardMetadata[];
  claimedUrls: ReadonlySet<string>;
  channel?: ChannelPort;
  modelGateway: ModelGateway;
  externalTools: ExternalToolsPort;
  profile?: OwnerProfile;
  profileContext?: string;
  recordUsage?: (operation: string, usage: TokenUsage) => void;
  clock?: Clock;
  maxForwardDepth?: number;
}

export interface ContentExtractionResult {
  method: string;
  extractedText?: string;
  extractedPages?: ExtractedPageInfo[];
  discoveredLinks?: CaptureLink[];
  quality: ExtractionQuality;
  error?: string;
  handledUrls?: string[];
  suggestedTitle?: string;
  extractMetadata?: CaptureExtractMetadata;
  precomputedDigest?: DigestCaptureResult;
}

export interface ContentExtractor {
  readonly id: string;
  readonly kind?: ExtractorKind;
  readonly priority?: number;
  readonly metadata?: Record<string, unknown>;
  canExtract(context: ExtractorContext): boolean;
  extract(context: ExtractorContext): Promise<ContentExtractionResult | undefined>;
}

export interface ExtractorRunSummary {
  extractorId: string;
  method: string;
  quality: ExtractionQuality;
  error?: string;
}

export interface AggregatedExtractionResult {
  extractionMethod?: string;
  extractedContent?: string;
  extractionQuality: ExtractionQuality;
  extractionError?: string;
  extractedPages: ExtractedPageInfo[];
  discoveredLinks: CaptureLink[];
  suggestedTitle?: string;
  extractMetadata?: CaptureExtractMetadata;
  precomputedDigest?: DigestCaptureResult;
  extractorRuns: ExtractorRunSummary[];
}

export function extractShareCardsFromSourceItems(
  sourceItems: CaptureSourceItem[]
): ShareCardMetadata[] {
  const byUrl = new Map<string, ShareCardMetadata>();
  for (const item of sourceItems) {
    for (const att of item.attachments ?? []) {
      if (att.kind !== "share" || !att.url) {
        continue;
      }
      const meta = att.metadata ?? {};
      const summary =
        typeof meta.summary === "string" && meta.summary.trim().length > 0
          ? meta.summary.trim()
          : undefined;
      const imageUrl =
        typeof meta.imageUrl === "string" && meta.imageUrl.trim().length > 0
          ? meta.imageUrl.trim()
          : undefined;
      const app =
        typeof meta.app === "string" && meta.app.trim().length > 0
          ? meta.app.trim()
          : undefined;
      const existing = byUrl.get(att.url);
      if (!existing) {
        byUrl.set(att.url, {
          url: att.url,
          ...(att.title ? { title: att.title } : {}),
          ...(summary ? { summary } : {}),
          ...(imageUrl ? { imageUrl } : {}),
          ...(app ? { app } : {})
        });
      } else {
        existing.title ??= att.title;
        existing.summary ??= summary;
        existing.imageUrl ??= imageUrl;
        existing.app ??= app;
      }
    }
  }
  return Array.from(byUrl.values());
}

interface RegisteredExtractor {
  extractor: ContentExtractor;
  order: number;
  effectivePriority: number;
}

export class ExtractorRegistry {
  private readonly entries: RegisteredExtractor[] = [];
  private nextOrder = 0;

  constructor(extractors: ContentExtractor[] = []) {
    for (const extractor of extractors) {
      this.register(extractor);
    }
  }

  register(extractor: ContentExtractor): this {
    const effectivePriority =
      extractor.priority ?? (extractor.kind === "builtin" ? 0 : 100);
    this.entries.push({
      extractor,
      order: this.nextOrder++,
      effectivePriority
    });
    this.entries.sort((a, b) => {
      if (b.effectivePriority !== a.effectivePriority) {
        return b.effectivePriority - a.effectivePriority;
      }
      return a.order - b.order;
    });
    return this;
  }

  getExtractors(): ReadonlyArray<ContentExtractor> {
    return this.entries.map((entry) => entry.extractor);
  }

  async extract(
    input: Omit<ExtractorContext, "claimedUrls">
  ): Promise<AggregatedExtractionResult> {
    const claimedUrls = new Set<string>();
    const methods: string[] = [];
    const textChunks: string[] = [];
    const extractedPages: ExtractedPageInfo[] = [];
    const discoveredLinks: CaptureLink[] = [];
    const errors: string[] = [];
    const extractorRuns: ExtractorRunSummary[] = [];
    let extractionQuality: ExtractionQuality = "full";
    let suggestedTitle: string | undefined;
    let mergedExtractMetadata: CaptureExtractMetadata | undefined;
    let precomputedDigest: DigestCaptureResult | undefined;

    for (const { extractor } of this.entries) {
      const ctx: ExtractorContext = {
        ...input,
        claimedUrls
      };

      let shouldRun = false;
      try {
        shouldRun = extractor.canExtract(ctx);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        extractionQuality = "limited";
        const formatted = `${extractor.id}: ${reason}`;
        errors.push(formatted);
        extractorRuns.push({
          extractorId: extractor.id,
          method: extractor.id,
          quality: "limited",
          error: formatted
        });
        continue;
      }

      if (!shouldRun) {
        continue;
      }

      try {
        const result = await extractor.extract(ctx);
        if (!result) {
          continue;
        }

        if (result.method && !methods.includes(result.method)) {
          methods.push(result.method);
        }
        if (result.extractedText && result.extractedText.trim().length > 0) {
          textChunks.push(result.extractedText.trim());
        }
        if (result.extractedPages && result.extractedPages.length > 0) {
          for (const page of result.extractedPages) {
            extractedPages.push({
              ...page,
              extractorId: page.extractorId ?? extractor.id
            });
            claimedUrls.add(page.url);
            if (page.extractionStatus === "limited") {
              extractionQuality = "limited";
              if (page.errorReason) {
                errors.push(page.errorReason);
              }
            }
          }
        }
        for (const url of result.handledUrls ?? []) {
          claimedUrls.add(url);
        }
        if (result.discoveredLinks && result.discoveredLinks.length > 0) {
          discoveredLinks.push(...result.discoveredLinks);
        }
        if (result.suggestedTitle && !suggestedTitle) {
          suggestedTitle = result.suggestedTitle;
        }
        if (result.extractMetadata) {
          mergedExtractMetadata = {
            ...(mergedExtractMetadata ?? {}),
            ...result.extractMetadata
          };
        }
        if (result.precomputedDigest && !precomputedDigest) {
          precomputedDigest = result.precomputedDigest;
        }
        if (result.quality === "limited") {
          extractionQuality = "limited";
        }
        if (result.error) {
          errors.push(result.error);
        }
        extractorRuns.push({
          extractorId: extractor.id,
          method: result.method,
          quality: result.quality,
          ...(result.error ? { error: result.error } : {})
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        extractionQuality = "limited";
        const formatted = `${extractor.id}: ${reason}`;
        errors.push(formatted);
        extractorRuns.push({
          extractorId: extractor.id,
          method: extractor.id,
          quality: "limited",
          error: formatted
        });
      }
    }

    const uniqueErrors = Array.from(
      new Set(errors.map((e) => e.trim()).filter((e) => e.length > 0))
    );

    return {
      ...(methods.length > 0 ? { extractionMethod: methods.join(" + ") } : {}),
      ...(textChunks.length > 0
        ? { extractedContent: textChunks.join("\n\n") }
        : {}),
      extractionQuality,
      ...(uniqueErrors.length > 0
        ? { extractionError: uniqueErrors.join("；") }
        : {}),
      extractedPages,
      discoveredLinks,
      ...(suggestedTitle ? { suggestedTitle } : {}),
      ...(mergedExtractMetadata ? { extractMetadata: mergedExtractMetadata } : {}),
      ...(precomputedDigest ? { precomputedDigest } : {}),
      extractorRuns
    };
  }
}

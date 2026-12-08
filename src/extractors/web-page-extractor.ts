import type { ExtractionQuality } from "../domain/types.js";
import type { WebPageContent } from "../ports/external-tools.js";
import type {
  ContentExtractionResult,
  ContentExtractor,
  ExtractedPageInfo,
  ExtractorContext
} from "./registry.js";

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

export class WebPageExtractor implements ContentExtractor {
  readonly id = "web-page";
  readonly kind = "builtin" as const;
  readonly priority = 10;

  canExtract(context: ExtractorContext): boolean {
    if (typeof context.externalTools.fetchWebPage !== "function") {
      return false;
    }
    return context.links.some(
      (link) => isHttpUrl(link.url) && !context.claimedUrls.has(link.url)
    );
  }

  async extract(
    context: ExtractorContext
  ): Promise<ContentExtractionResult | undefined> {
    if (typeof context.externalTools.fetchWebPage !== "function") {
      return undefined;
    }

    const targetLinks = context.links.filter(
      (link) => isHttpUrl(link.url) && !context.claimedUrls.has(link.url)
    );
    if (targetLinks.length === 0) {
      return undefined;
    }

    const shareByUrl = new Map(
      context.shareCards.map((card) => [card.url, card])
    );

    const extractedPages: ExtractedPageInfo[] = [];
    const handledUrls: string[] = [];
    const textSections: string[] = [];
    const errors: string[] = [];
    let quality: ExtractionQuality = "full";
    let suggestedTitle: string | undefined;

    for (const link of targetLinks) {
      const shareCard = shareByUrl.get(link.url);
      handledUrls.push(link.url);

      try {
        const page: WebPageContent | undefined =
          await context.externalTools.fetchWebPage(link.url);
        if (!page) {
          continue;
        }

        const resolvedTitle = page.title ?? link.title ?? shareCard?.title;
        const resolvedSummary = page.summary ?? shareCard?.summary;
        const resolvedCover = page.coverImageUrl ?? shareCard?.imageUrl;

        const info: ExtractedPageInfo = {
          url: page.url,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          ...(page.textContent ? { textContent: page.textContent } : {}),
          ...(resolvedCover ? { coverImageUrl: resolvedCover } : {}),
          ...(resolvedSummary ? { summary: resolvedSummary } : {}),
          extractionStatus: page.extractionStatus,
          ...(page.errorReason ? { errorReason: page.errorReason } : {}),
          extractorId: this.id
        };
        extractedPages.push(info);

        if (resolvedTitle && !suggestedTitle) {
          suggestedTitle = resolvedTitle;
        }

        const sectionLines = [
          resolvedTitle ? `网页标题：${resolvedTitle}` : undefined,
          resolvedSummary ? `网页简介：${resolvedSummary}` : undefined,
          page.textContent ? `网页正文：\n${page.textContent}` : undefined
        ].filter((item): item is string => Boolean(item));

        if (sectionLines.length > 0) {
          textSections.push(sectionLines.join("\n"));
        }

        if (page.extractionStatus === "limited") {
          quality = "limited";
          if (page.errorReason) {
            errors.push(page.errorReason);
          } else {
            errors.push(`网页提取受限 (${link.url})`);
          }
        }
      } catch (error) {
        quality = "limited";
        const reason = error instanceof Error ? error.message : String(error);
        errors.push(reason || `网页抓取失败 (${link.url})`);
        const resolvedTitle = link.title ?? shareCard?.title;
        if (resolvedTitle && !suggestedTitle) {
          suggestedTitle = resolvedTitle;
        }
        const fallbackSectionLines = [
          resolvedTitle ? `网页标题：${resolvedTitle}` : undefined,
          shareCard?.summary ? `卡片摘要：${shareCard.summary}` : undefined
        ].filter((item): item is string => Boolean(item));
        if (fallbackSectionLines.length > 0) {
          textSections.push(fallbackSectionLines.join("\n"));
        }
        extractedPages.push({
          url: link.url,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          ...(shareCard?.imageUrl ? { coverImageUrl: shareCard.imageUrl } : {}),
          ...(shareCard?.summary ? { summary: shareCard.summary } : {}),
          extractionStatus: "limited",
          errorReason: reason,
          extractorId: this.id
        });
      }
    }

    if (extractedPages.length === 0) {
      return undefined;
    }

    const uniqueErrors = Array.from(new Set(errors));

    return {
      method: "web_page",
      ...(textSections.length > 0
        ? { extractedText: textSections.join("\n\n") }
        : {}),
      extractedPages,
      handledUrls,
      quality,
      ...(uniqueErrors.length > 0
        ? { error: uniqueErrors.join("；") }
        : {}),
      ...(suggestedTitle ? { suggestedTitle } : {})
    };
  }
}

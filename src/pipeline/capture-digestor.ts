import { randomUUID } from "node:crypto";
import type {
  CaptureLink,
  CaptureRecord,
  CaptureSourceItem,
  ChannelInboundMessage,
  ExtractionQuality
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { ExternalToolsPort, WebPageContent } from "../ports/external-tools.js";
import type { ModelGateway } from "../ports/model-gateway.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import type { MarkdownArchive } from "../workspace/markdown-archive.js";

const URL_REGEX = /https?:\/\/[^\s<>"')\]\}]+/gi;
const TRAILING_PUNCT_REGEX = /[.,;!?，。！？；：）】》]+$/;

export function extractLinksFromMessage(message: ChannelInboundMessage): CaptureLink[] {
  const linkMap = new Map<string, CaptureLink>();

  const addLink = (url: string, title?: string) => {
    const normalized = url.replace(TRAILING_PUNCT_REGEX, "");
    if (!normalized) {
      return;
    }
    const existing = linkMap.get(normalized);
    if (!existing) {
      linkMap.set(normalized, { url: normalized, title });
    } else if (!existing.title && title) {
      existing.title = title;
    }
  };

  for (const segment of message.segments) {
    if (segment.type === "share") {
      addLink(segment.url, segment.title);
    }
  }

  for (const attachment of message.attachments ?? []) {
    if (attachment.url) {
      addLink(attachment.url, attachment.title);
    }
  }

  const matches = message.text.match(URL_REGEX) ?? [];
  for (const rawUrl of matches) {
    addLink(rawUrl);
  }

  return Array.from(linkMap.values());
}

export function extractAnnotationText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutUrls = trimmed.replace(URL_REGEX, "").trim();
  if (!withoutUrls) {
    return undefined;
  }
  return trimmed;
}

export function mergeLinks(
  existing: CaptureLink[],
  incoming: CaptureLink[]
): CaptureLink[] {
  const map = new Map<string, CaptureLink>();
  for (const link of [...existing, ...incoming]) {
    const prev = map.get(link.url);
    if (!prev) {
      map.set(link.url, { ...link });
    } else if (!prev.title && link.title) {
      prev.title = link.title;
    }
  }
  return Array.from(map.values());
}

export function toSourceItem(message: ChannelInboundMessage): CaptureSourceItem {
  return {
    messageId: message.messageId,
    timestampMs: message.timestampMs,
    text: message.text,
    replyToMessageId: message.replyToMessageId,
    attachments: message.attachments,
    rawMetadata: message.rawMetadata
  };
}

export class CaptureDigestor {
  private readonly db: WorkspaceDatabase;
  private readonly archive: MarkdownArchive;
  private readonly modelGateway: ModelGateway;
  private readonly externalTools: ExternalToolsPort;
  private readonly clock: Clock;
  private isStopped = false;

  constructor(deps: {
    db: WorkspaceDatabase;
    archive: MarkdownArchive;
    modelGateway: ModelGateway;
    externalTools: ExternalToolsPort;
    clock: Clock;
  }) {
    this.db = deps.db;
    this.archive = deps.archive;
    this.modelGateway = deps.modelGateway;
    this.externalTools = deps.externalTools;
    this.clock = deps.clock;
  }

  markStopped(): void {
    this.isStopped = true;
  }

  createCaptureSync(messages: ChannelInboundMessage[]): CaptureRecord {
    const first = messages[0];
    const captureId = `cap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAtMs = this.clock.now().getTime();
    const originalLinks = mergeLinks(
      [],
      messages.flatMap((m) => extractLinksFromMessage(m))
    );
    const rawAnnotations = messages
      .map((m) => extractAnnotationText(m.text))
      .filter((item): item is string => Boolean(item));
    const rawText = messages.map((m) => m.text.trim()).filter(Boolean).join("\n");
    const sourceItems = messages.map(toSourceItem);
    const markdownPath = this.archive.computeCaptureRelativePath(
      captureId,
      createdAtMs
    );

    const capture = this.db.createCapture({
      id: captureId,
      channelId: first.channelId,
      conversationId: first.conversationId,
      ownerId: first.senderId,
      originalLinks,
      rawAnnotations,
      rawText,
      sourceItems,
      markdownPath,
      createdAtMs
    });

    this.archive.writeCapture(capture);
    return capture;
  }

  appendMessagesToCapture(
    captureId: string,
    messages: ChannelInboundMessage[]
  ): CaptureRecord {
    const existing = this.db.getCaptureById(captureId);
    if (!existing) {
      throw new Error(`Cannot append to missing capture: ${captureId}`);
    }

    const existingIds = new Set(existing.sourceItems.map((i) => i.messageId));
    const novelMessages = messages.filter((m) => !existingIds.has(m.messageId));
    if (novelMessages.length === 0) {
      return existing;
    }

    const updatedLinks = mergeLinks(
      existing.originalLinks,
      novelMessages.flatMap((m) => extractLinksFromMessage(m))
    );
    const addedAnnotations = novelMessages
      .map((m) => extractAnnotationText(m.text))
      .filter((item): item is string => Boolean(item));
    const updatedAnnotations = [...existing.rawAnnotations, ...addedAnnotations];
    const updatedSourceItems = [
      ...existing.sourceItems,
      ...novelMessages.map(toSourceItem)
    ];
    const updatedRawText = updatedSourceItems
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join("\n");
    const updatedAtMs = this.clock.now().getTime();
    const markdownPath =
      existing.markdownPath ??
      this.archive.computeCaptureRelativePath(existing.id, existing.createdAtMs);

    const updated = this.db.appendCaptureItems({
      captureId: existing.id,
      originalLinks: updatedLinks,
      rawAnnotations: updatedAnnotations,
      rawText: updatedRawText,
      sourceItems: updatedSourceItems,
      markdownPath,
      updatedAtMs
    });

    this.archive.writeCapture(updated);
    return updated;
  }

  async digestCapture(captureId: string): Promise<CaptureRecord | undefined> {
    if (this.isStopped) {
      return undefined;
    }
    const current = this.db.getCaptureById(captureId);
    if (!current) {
      return undefined;
    }

    let extractionQuality: ExtractionQuality = "full";
    const extractedPages: Array<{
      url: string;
      title?: string;
      textContent?: string;
      extractionStatus: "full" | "limited";
    }> = [];

    if (this.externalTools.fetchWebPage && current.originalLinks.length > 0) {
      for (const link of current.originalLinks) {
        try {
          const page: WebPageContent | undefined =
            await this.externalTools.fetchWebPage(link.url);
          if (page) {
            extractedPages.push({
              url: page.url,
              title: page.title ?? link.title,
              textContent: page.textContent,
              extractionStatus: page.extractionStatus
            });
            if (page.extractionStatus === "limited") {
              extractionQuality = "limited";
            }
          }
        } catch {
          extractionQuality = "limited";
          extractedPages.push({
            url: link.url,
            title: link.title,
            extractionStatus: "limited"
          });
        }
      }
    }

    if (this.isStopped) {
      return undefined;
    }

    // Re-read in case late quote-reply annotations arrived while fetching links.
    const latest = this.db.getCaptureById(captureId);
    if (!latest) {
      return undefined;
    }

    let title =
      latest.originalLinks[0]?.title ??
      (latest.rawAnnotations[0]?.slice(0, 40) || "Untitled Capture");
    let summary =
      latest.rawAnnotations.join("；") ||
      latest.originalLinks.map((l) => l.url).join(", ") ||
      latest.rawText;
    let keyPoints: string[] = [...latest.rawAnnotations];
    let tags: string[] = [];
    let worthWatching: string | undefined;

    try {
      const response = await this.modelGateway.digestCapture({
        captureId: latest.id,
        rawText: latest.rawText,
        annotations: latest.rawAnnotations,
        links: latest.originalLinks,
        extractedPages: extractedPages.length > 0 ? extractedPages : undefined,
        sourceItems: latest.sourceItems
      });

      if (this.isStopped) {
        return undefined;
      }

      this.db.recordUsage("digestCapture", response.usage, this.clock.now().getTime());
      title = response.data.title || title;
      summary = response.data.summary || summary;
      keyPoints = response.data.keyPoints ?? keyPoints;
      tags = response.data.tags ?? [];
      worthWatching = response.data.worthWatching;
    } catch {
      if (this.isStopped) {
        return undefined;
      }
      extractionQuality = "limited";
    }

    const markdownPath =
      latest.markdownPath ??
      this.archive.computeCaptureRelativePath(latest.id, latest.createdAtMs);

    const completed = this.db.completeCapture({
      captureId: latest.id,
      extractionQuality,
      title,
      summary,
      keyPoints,
      tags,
      worthWatching,
      markdownPath,
      digestedAtMs: this.clock.now().getTime()
    });

    this.archive.writeCapture(completed);
    return completed;
  }
}

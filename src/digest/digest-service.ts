import { randomUUID } from "node:crypto";
import type {
  CaptureRecord,
  ChannelTarget,
  DigestDeferredNotification,
  DigestEntryPayload,
  DigestForwardPayload,
  DigestInProgressItem
} from "../domain/types.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import { formatInProgressFooter, renderDigestText } from "./digest-formatter.js";

function buildInProgressPreview(capture: CaptureRecord): string {
  const candidate =
    capture.title ??
    capture.rawAnnotations[0] ??
    capture.originalLinks[0]?.url ??
    capture.rawText;
  const normalized = candidate.replace(/\s+/g, " ").trim();
  if (normalized.length <= 60) {
    return normalized || capture.id;
  }
  return `${normalized.slice(0, 57)}...`;
}

export class DigestService {
  private readonly db: WorkspaceDatabase;
  private readonly channel: ChannelPort;
  private readonly clock: Clock;

  constructor(deps: {
    db: WorkspaceDatabase;
    channel: ChannelPort;
    clock: Clock;
  }) {
    this.db = deps.db;
    this.channel = deps.channel;
    this.clock = deps.clock;
  }

  async pullDigest(target: ChannelTarget): Promise<void> {
    const digestId = `dig_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const nowMs = this.clock.now().getTime();
    const bookmarkBeforeSeq = this.db.getDigestBookmarkSeq();
    const completedCaptures = this.db.listPendingDigestCaptures(bookmarkBeforeSeq);
    const deferredNotifications = this.db.listPendingDeferredNotifications();
    const inProgressCaptures = this.db.listInProgressCaptures();
    const inProgressItems: DigestInProgressItem[] = inProgressCaptures.map((c) => ({
      captureId: c.id,
      preview: buildInProgressPreview(c),
      createdAtMs: c.createdAtMs
    }));

    if (completedCaptures.length === 0 && deferredNotifications.length === 0) {
      const emptyLines = [
        "自上次查看以来暂时没有新的已消化内容，有新收获随时随手发过来就行。"
      ];
      emptyLines.push(...formatInProgressFooter(inProgressItems));
      const renderedText = emptyLines.join("\n");
      await this.channel.sendText(target, renderedText);
      this.db.recordDigestDelivery({
        digestId,
        channelId: target.channelId,
        conversationId: target.conversationId,
        bookmarkBeforeSeq,
        bookmarkAfterSeq: bookmarkBeforeSeq,
        deliveredVia: "empty_notice",
        renderedText,
        createdAtMs: nowMs,
        entries: []
      });
      return;
    }

    const entries: DigestEntryPayload[] = completedCaptures.map((capture, idx) => ({
      index: idx + 1,
      captureId: capture.id,
      title: capture.title,
      originalLinks: capture.originalLinks.map((l) => l.url),
      worthWatching: capture.worthWatching,
      summary:
        capture.summary ??
        (capture.rawAnnotations.join("；") || capture.rawText),
      keyPoints: capture.keyPoints,
      ...(capture.extractMetadata?.chapters &&
      capture.extractMetadata.chapters.length > 0
        ? { chapters: capture.extractMetadata.chapters }
        : {}),
      rawAnnotations: capture.rawAnnotations,
      relatedCaptures: capture.relatedCaptures,
      extractionQuality: capture.extractionQuality,
      ...(capture.extractionError
        ? { extractionError: capture.extractionError }
        : {}),
      createdAtMs: capture.createdAtMs
    }));

    const indexedDeferred: DigestDeferredNotification[] = deferredNotifications.map(
      (item, idx) => ({
        ...item,
        index: entries.length + 1 + idx
      })
    );

    const renderedText = renderDigestText(
      entries,
      inProgressItems,
      indexedDeferred
    );
    const payload: DigestForwardPayload = {
      digestId,
      generatedAtMs: nowMs,
      entries,
      inProgressItems,
      deferredNotifications: indexedDeferred,
      renderedText
    };

    let deliveredVia: "forward" | "text_fallback" = "forward";
    try {
      await this.channel.sendForwardDigest(target, payload);
    } catch {
      deliveredVia = "text_fallback";
      await this.channel.sendText(target, renderedText);
    }

    const maxDeliveredSeq = completedCaptures.reduce(
      (max, item) => Math.max(max, item.digestSeq ?? 0),
      bookmarkBeforeSeq
    );

    this.db.recordDigestDelivery({
      digestId,
      channelId: target.channelId,
      conversationId: target.conversationId,
      bookmarkBeforeSeq,
      bookmarkAfterSeq: maxDeliveredSeq,
      deliveredVia,
      renderedText,
      createdAtMs: nowMs,
      entries: entries.map((entry, idx) => ({
        index: entry.index,
        captureId: entry.captureId,
        digestSeq: completedCaptures[idx].digestSeq!,
        snapshot: entry
      })),
      deferredItems: indexedDeferred.map((item) => ({
        index: item.index!,
        deferredNotification: item
      })),
      deferredNotificationIds: indexedDeferred.map((item) => item.id)
    });
  }
}

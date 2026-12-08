import { randomUUID } from "node:crypto";
import type {
  AttentionSourceType,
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

function formatInProgressFooter(items: DigestInProgressItem[]): string[] {
  if (items.length === 0) {
    return [];
  }
  const lines = ["", "仍在处理中（完成后将自动归入下一次 Digest）："];
  for (const item of items) {
    lines.push(`- ${item.preview}`);
  }
  return lines;
}

function formatDeferredSourceLabel(sourceType: AttentionSourceType): string {
  switch (sourceType) {
    case "research_result":
      return "后台调研";
    case "task_blocked":
      return "待决策受阻";
    case "high_signal_alert":
      return "高信号提示";
    case "explicit_reminder":
      return "定时提醒";
  }
}

function formatDeferredNotificationsSection(
  items: DigestDeferredNotification[]
): string[] {
  if (items.length === 0) {
    return [];
  }
  const lines = ["", `后台 Task 静默汇入（${items.length} 条）：`];
  for (const item of items) {
    const label = formatDeferredSourceLabel(item.sourceType);
    const titlePart = item.title ? `${item.title}：` : "";
    lines.push(`- [${label}] ${titlePart}${item.summary}`);
  }
  return lines;
}

function renderDigestText(
  entries: DigestEntryPayload[],
  inProgressItems: DigestInProgressItem[],
  deferredNotifications: DigestDeferredNotification[]
): string {
  const header =
    entries.length === 0 && deferredNotifications.length > 0
      ? `Kokoro Digest（后台 Task 汇入 ${deferredNotifications.length} 条）`
      : `Kokoro Digest（本次新增 ${entries.length} 条）`;
  const lines: string[] = [header];

  for (const entry of entries) {
    lines.push("");
    const titlePart = entry.title ? ` ${entry.title}` : "";
    lines.push(`#${entry.index}${titlePart}`);
    lines.push(
      `原链：${entry.originalLinks.length > 0 ? entry.originalLinks.join(" | ") : "无（纯文本记录）"}`
    );
    if (entry.worthWatching) {
      lines.push(`值不值得看：${entry.worthWatching}`);
    }
    const qualityTag =
      entry.extractionQuality === "limited"
        ? entry.extractionError
          ? ` [提取受限（${entry.extractionError}），已保留原链与批注]`
          : " [提取受限，已保留原链与批注]"
        : "";
    lines.push(`核心摘要：${entry.summary}${qualityTag}`);
    if (entry.chapters && entry.chapters.length > 0) {
      lines.push("章节要点：");
      for (const ch of entry.chapters) {
        const ts = ch.startTime ? `[${ch.startTime}] ` : "";
        const sum = ch.summary ? `：${ch.summary}` : "";
        lines.push(`  - ${ts}${ch.title}${sum}`);
      }
    }
    lines.push(
      `原始批注：${entry.rawAnnotations.length > 0 ? entry.rawAnnotations.join(" / ") : "无"}`
    );
    if (entry.relatedCaptures.length > 0) {
      const relatedSummary = entry.relatedCaptures
        .map((rel) => {
          const prefix =
            rel.relation === "contradiction"
              ? "[观点冲突] "
              : rel.relation === "continuation"
                ? "[延伸关联] "
                : "";
          const label = rel.title ?? rel.captureId;
          return `${prefix}${label}（${rel.reason}）`;
        })
        .join("；");
      lines.push(`历史关联：${relatedSummary}`);
    }
  }

  lines.push(...formatDeferredNotificationsSection(deferredNotifications));
  lines.push(...formatInProgressFooter(inProgressItems));
  return lines.join("\n");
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

    const renderedText = renderDigestText(
      entries,
      inProgressItems,
      deferredNotifications
    );
    const payload: DigestForwardPayload = {
      digestId,
      generatedAtMs: nowMs,
      entries,
      inProgressItems,
      deferredNotifications,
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
      deferredNotificationIds: deferredNotifications.map((item) => item.id)
    });
  }
}

import type {
  AttentionSourceType,
  DigestDeferredNotification,
  DigestEntryPayload,
  DigestInProgressItem
} from "../domain/types.js";

/** Maps an Attention Gate source type to its human-readable Chinese badge label. */
export function formatDeferredSourceLabel(sourceType: AttentionSourceType): string {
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

/** Formats the Digest header line shared between text fallback and OneBot forward nodes. */
export function formatDigestHeader(
  entriesCount: number,
  deferredCount: number
): string {
  if (entriesCount === 0 && deferredCount > 0) {
    return `Kokoro Digest（后台 Task 汇入 ${deferredCount} 条）`;
  }
  if (entriesCount > 0 && deferredCount > 0) {
    return `Kokoro Digest（本次新增 ${entriesCount} 条，后台 Task 汇入 ${deferredCount} 条）`;
  }
  return `Kokoro Digest（本次新增 ${entriesCount} 条）`;
}

/** Formats a single Digest Capture entry identically for text fallback and forward nodes. */
export function formatDigestEntryText(entry: DigestEntryPayload): string {
  const titlePart = entry.title ? ` ${entry.title}` : "";
  const lines: string[] = [
    `#${entry.index}${titlePart}`,
    `原链：${entry.originalLinks.length > 0 ? entry.originalLinks.join(" | ") : "无（纯文本记录）"}`
  ];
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

  if (entry.keyPoints.length > 0) {
    lines.push("核心要点：");
    for (const point of entry.keyPoints) {
      lines.push(`- ${point}`);
    }
  }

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

  return lines.join("\n");
}

/** Formats one deferred background Task/notification line for the Digest summary text. */
export function formatDeferredNotificationLine(
  item: DigestDeferredNotification,
  fallbackIndex?: number
): string {
  const idx = item.index ?? fallbackIndex;
  const indexPrefix = idx !== undefined ? `#${idx} ` : "";
  const label = formatDeferredSourceLabel(item.sourceType);
  const titlePart = item.title ? `${item.title}：` : "";
  return `- ${indexPrefix}[${label}] ${titlePart}${item.summary}`;
}

/** Formats one deferred background Task/notification as an independent OneBot forward node. */
export function formatDeferredNotificationNodeText(
  item: DigestDeferredNotification,
  fallbackIndex?: number
): string {
  const idx = item.index ?? fallbackIndex;
  const indexPrefix = idx !== undefined ? `#${idx} ` : "";
  const label = formatDeferredSourceLabel(item.sourceType);
  const titlePart = item.title ? ` ${item.title}` : "";
  const lines = [
    `${indexPrefix}[${label}]${titlePart}`,
    `摘要：${item.summary}`
  ];
  const payloadTrimmed = item.payloadText.trim();
  if (payloadTrimmed && payloadTrimmed !== item.summary.trim()) {
    lines.push(`详情：${payloadTrimmed}`);
  }
  if (item.reason.trim()) {
    lines.push(`转入原因：${item.reason.trim()}`);
  }
  return lines.join("\n");
}

/** Formats the deferred background notifications section for text Digest rendering. */
export function formatDeferredNotificationsSection(
  items: DigestDeferredNotification[],
  startIndex = 1
): string[] {
  if (items.length === 0) {
    return [];
  }
  const lines = ["", `后台 Task 静默汇入（${items.length} 条）：`];
  for (let i = 0; i < items.length; i++) {
    lines.push(formatDeferredNotificationLine(items[i], startIndex + i));
  }
  return lines;
}

/** Formats the in-progress Captures footer lines. */
export function formatInProgressFooter(items: DigestInProgressItem[]): string[] {
  if (items.length === 0) {
    return [];
  }
  const lines = ["", "仍在处理中（完成后将自动归入下一次 Digest）："];
  for (const item of items) {
    lines.push(`- ${item.preview}`);
  }
  return lines;
}

/** Renders the full plain-text Digest shared across fallback delivery and archival records. */
export function renderDigestText(
  entries: DigestEntryPayload[],
  inProgressItems: DigestInProgressItem[],
  deferredNotifications: DigestDeferredNotification[]
): string {
  const lines: string[] = [
    formatDigestHeader(entries.length, deferredNotifications.length)
  ];

  for (const entry of entries) {
    lines.push("");
    lines.push(formatDigestEntryText(entry));
  }

  lines.push(
    ...formatDeferredNotificationsSection(
      deferredNotifications,
      entries.length + 1
    )
  );
  lines.push(...formatInProgressFooter(inProgressItems));
  return lines.join("\n");
}

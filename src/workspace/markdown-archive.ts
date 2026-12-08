import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CaptureRecord } from "../domain/types.js";

function formatYearMonthUtc(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

function formatDateUtc(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function formatHeadingText(value: string): string {
  return value.replace(/\r?\n/g, " ").trim();
}

export class MarkdownArchive {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  computeCaptureRelativePath(captureId: string, createdAtMs: number): string {
    const yearMonth = formatYearMonthUtc(createdAtMs);
    const datePrefix = formatDateUtc(createdAtMs);
    return path.posix.join("captures", yearMonth, `${datePrefix}-${captureId}.md`);
  }

  writeCapture(capture: CaptureRecord): string {
    const relPath =
      capture.markdownPath ??
      this.computeCaptureRelativePath(capture.id, capture.createdAtMs);
    const absolutePath = path.join(this.workspaceDir, ...relPath.split("/"));
    mkdirSync(path.dirname(absolutePath), { recursive: true });

    const lines: string[] = [
      "---",
      `id: ${capture.id}`,
      `created_at: ${new Date(capture.createdAtMs).toISOString()}`,
      `updated_at: ${new Date(capture.updatedAtMs).toISOString()}`,
      `digestion_status: ${capture.digestionStatus}`,
      `extraction_quality: ${capture.extractionQuality}`,
      `digest_seq: ${capture.digestSeq ?? "null"}`,
      `links: ${JSON.stringify(capture.originalLinks.map((l) => l.url))}`,
      `tags: ${JSON.stringify(capture.tags)}`,
      "---",
      "",
      `# ${formatHeadingText(capture.title ?? capture.rawAnnotations[0] ?? capture.id)}`,
      ""
    ];

    if (capture.worthWatching) {
      lines.push("## 推荐判断", "", capture.worthWatching, "");
    }

    lines.push("## 核心摘要", "", capture.summary ?? "（后台消化中）", "");

    if (capture.keyPoints.length > 0) {
      lines.push("## 核心要点", "");
      for (const point of capture.keyPoints) {
        lines.push(`- ${point}`);
      }
      lines.push("");
    }

    if (capture.relatedCaptures.length > 0) {
      lines.push("## 历史关联", "");
      for (const rel of capture.relatedCaptures) {
        const tag =
          rel.relation === "contradiction"
            ? "[观点冲突] "
            : rel.relation === "continuation"
              ? "[延伸关联] "
              : "";
        const label = rel.title ? `${rel.title} (${rel.captureId})` : rel.captureId;
        lines.push(`- ${tag}${label}：${rel.reason}`);
      }
      lines.push("");
    }

    if (capture.originalLinks.length > 0) {
      lines.push("## 原始链接", "");
      for (const link of capture.originalLinks) {
        lines.push(
          link.title ? `- [${link.title}](${link.url})` : `- ${link.url}`
        );
      }
      lines.push("");
    }

    lines.push("## Owner 原始批注", "");
    if (capture.rawAnnotations.length > 0) {
      for (const annotation of capture.rawAnnotations) {
        lines.push(`> ${annotation.replace(/\r?\n/g, "\n> ")}`);
      }
    } else {
      lines.push("（无额外批注）");
    }
    lines.push("");

    lines.push("## 原始输入记录", "");
    for (const item of capture.sourceItems) {
      const ts = new Date(item.timestampMs).toISOString();
      const replySuffix = item.replyToMessageId
        ? ` [reply:${item.replyToMessageId}]`
        : "";
      lines.push(`- [${ts}] (${item.messageId})${replySuffix} ${item.text}`);
    }
    lines.push("");

    writeFileSync(absolutePath, lines.join("\n"), "utf8");
    return relPath;
  }
}

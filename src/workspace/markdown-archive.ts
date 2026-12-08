import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CaptureRecord, TaskRecord, TaskStepRecord } from "../domain/types.js";
import { extractShareCardsFromSourceItems } from "../extractors/registry.js";
import type { ResearchSourceRef, ResearchTerminationReason } from "../ports/model-gateway.js";

export interface WriteResearchReportParams {
  task: TaskRecord;
  title: string;
  query: string;
  summary: string;
  keyFindings: string[];
  gaps: string[];
  sources: ResearchSourceRef[];
  terminationReason: ResearchTerminationReason;
  isPartial: boolean;
  stepsExecuted: number;
  steps: TaskStepRecord[];
  completedAtMs: number;
}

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

  computeTaskRelativePath(taskId: string, createdAtMs: number): string {
    const yearMonth = formatYearMonthUtc(createdAtMs);
    const datePrefix = formatDateUtc(createdAtMs);
    return path.posix.join("tasks", yearMonth, `${datePrefix}-${taskId}.md`);
  }

  readCapture(capture: CaptureRecord): string | undefined {
    const relPath =
      capture.markdownPath ??
      this.computeCaptureRelativePath(capture.id, capture.createdAtMs);
    const absolutePath = path.join(this.workspaceDir, ...relPath.split("/"));
    if (!existsSync(absolutePath)) {
      return undefined;
    }
    return readFileSync(absolutePath, "utf8");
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
      `extraction_method: ${capture.extractionMethod ?? "null"}`,
      ...(capture.extractionError
        ? [`extraction_error: ${JSON.stringify(capture.extractionError)}`]
        : []),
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

    if (capture.extractionQuality === "limited" || capture.extractionError) {
      const reason = capture.extractionError
        ? `：${capture.extractionError}`
        : "";
      lines.push(
        "## 提取状态",
        "",
        `提取受限${reason}（已保留原始链接、分享卡片元数据与 Owner 批注）`,
        ""
      );
    }

    if (capture.keyPoints.length > 0) {
      lines.push("## 核心要点", "");
      for (const point of capture.keyPoints) {
        lines.push(`- ${point}`);
      }
      lines.push("");
    }

    if (capture.extractedContent && capture.extractedContent.trim().length > 0) {
      lines.push("## 提取内容", "", capture.extractedContent.trim(), "");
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

    if (capture.extractMetadata?.visualFindings && capture.extractMetadata.visualFindings.length > 0) {
      lines.push("## 画面核实发现", "");
      for (const finding of capture.extractMetadata.visualFindings) {
        lines.push(`- ${finding}`);
      }
      lines.push("");
    }

    if (capture.extractMetadata?.chapters && capture.extractMetadata.chapters.length > 0) {
      lines.push("## 章节拆解", "");
      for (const chapter of capture.extractMetadata.chapters) {
        const timePrefix = chapter.startTime ? `[${chapter.startTime}] ` : "";
        const summaryPart = chapter.summary ? `：${chapter.summary}` : "";
        lines.push(`- ${timePrefix}${chapter.title}${summaryPart}`);
      }
      lines.push("");
    }

    const transcriptText =
      capture.extractMetadata?.transcript ??
      capture.extractMetadata?.subtitles ??
      capture.extractMetadata?.asrTranscript ??
      capture.extractMetadata?.forwardTranscript;
    if (transcriptText && transcriptText !== capture.extractedContent?.trim()) {
      lines.push("## 字幕与转写原文", "", transcriptText, "");
    }

    if (capture.extractMetadata?.extractedPages && capture.extractMetadata.extractedPages.length > 0) {
      lines.push("## 网页抓取详情", "");
      for (const page of capture.extractMetadata.extractedPages) {
        const heading = page.title ? `${page.title} (${page.url})` : page.url;
        lines.push(`### ${heading}`, "");
        lines.push(page.textContent ? page.textContent : `（抓取状态：${page.extractionStatus}）`, "");
      }
    }

    const shareCards = extractShareCardsFromSourceItems(capture.sourceItems);
    if (capture.originalLinks.length > 0 || shareCards.length > 0) {
      const shareByUrl = new Map(shareCards.map((card) => [card.url, card]));
      lines.push("## 原始链接", "");
      for (const link of capture.originalLinks) {
        const card = shareByUrl.get(link.url);
        const resolvedTitle = link.title ?? card?.title;
        lines.push(
          resolvedTitle ? `- [${resolvedTitle}](${link.url})` : `- ${link.url}`
        );
        if (card?.summary) {
          lines.push(`  - 卡片摘要：${card.summary}`);
        }
        if (card?.imageUrl) {
          lines.push(`  - 卡片封面：${card.imageUrl}`);
        }
      }
      lines.push("");
    }

    const imageAttachments = capture.sourceItems.flatMap((item) =>
      (item.attachments ?? []).filter((att) => att.kind === "image")
    );
    if (imageAttachments.length > 0) {
      lines.push("## 原始图片", "");
      for (const img of imageAttachments) {
        const label = img.title ?? (typeof img.metadata?.file === "string" ? img.metadata.file : "图片");
        lines.push(img.url ? `- [${label}](${img.url})` : `- ${label}`);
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

  writeResearchReport(params: WriteResearchReportParams): string {
    const relPath = this.computeTaskRelativePath(
      params.task.id,
      params.task.createdAtMs
    );
    const absolutePath = path.join(this.workspaceDir, ...relPath.split("/"));
    mkdirSync(path.dirname(absolutePath), { recursive: true });

    const lines: string[] = [
      "---",
      `id: ${params.task.id}`,
      `kind: ${params.task.kind}`,
      `status: ${params.task.status}`,
      `termination_reason: ${params.terminationReason}`,
      `is_partial: ${params.isPartial ? "true" : "false"}`,
      `steps_executed: ${params.stepsExecuted}`,
      `created_at: ${new Date(params.task.createdAtMs).toISOString()}`,
      `completed_at: ${new Date(params.completedAtMs).toISOString()}`,
      `sources: ${JSON.stringify(params.sources.map((s) => s.url))}`,
      "---",
      "",
      `# ${formatHeadingText(params.title)}`,
      "",
      "## 调研目标",
      "",
      params.query,
      "",
      "## 核心结论",
      "",
      params.summary,
      ""
    ];

    if (params.keyFindings.length > 0) {
      lines.push("## 关键发现", "");
      for (const finding of params.keyFindings) {
        lines.push(`- ${finding}`);
      }
      lines.push("");
    }

    if (params.isPartial || params.gaps.length > 0) {
      lines.push("## 未尽之处", "");
      if (params.gaps.length > 0) {
        for (const gap of params.gaps) {
          lines.push(`- ${gap}`);
        }
      } else {
        lines.push(`- 调研因 ${params.terminationReason} 提前收敛，部分细节尚未充分验证。`);
      }
      lines.push("");
    }

    if (params.sources.length > 0) {
      lines.push("## 参考来源", "");
      for (const source of params.sources) {
        lines.push(
          source.title ? `- [${source.title}](${source.url})` : `- ${source.url}`
        );
      }
      lines.push("");
    }

    if (params.steps.length > 0) {
      lines.push("## 执行轨迹", "");
      for (const step of params.steps) {
        const toolLabel = step.toolName ? ` (${step.toolName})` : "";
        lines.push(
          `- Step ${step.stepIndex} [${step.stepType}${toolLabel}] (${step.outcomeStatus}, tokens=${step.tokenUsageTotal}): ${step.outputSummary}`
        );
      }
      lines.push("");
    }

    writeFileSync(absolutePath, lines.join("\n"), "utf8");
    return relPath;
  }
}

import type { CaptureSourceItem, ExtractionQuality } from "../domain/types.js";
import type { AnalyzeImageImage } from "../ports/model-gateway.js";
import type {
  ContentExtractionResult,
  ContentExtractor,
  ExtractorContext
} from "./registry.js";

interface CollectedImages {
  analyzable: AnalyzeImageImage[];
  missingUrlCount: number;
}

function resolveImageUrl(
  urlCandidate?: string,
  fileCandidate?: unknown
): string | undefined {
  if (
    typeof urlCandidate === "string" &&
    /^(?:https?:\/\/|data:image\/)/i.test(urlCandidate.trim())
  ) {
    return urlCandidate.trim();
  }
  if (typeof fileCandidate === "string" && fileCandidate.startsWith("base64://")) {
    const b64 = fileCandidate.slice("base64://".length).trim();
    if (b64.length > 0) {
      return `data:image/jpeg;base64,${b64}`;
    }
  }
  return undefined;
}

function collectImagesFromSourceItems(
  sourceItems: CaptureSourceItem[]
): CollectedImages {
  const seenUrls = new Set<string>();
  const analyzable: AnalyzeImageImage[] = [];
  let missingUrlCount = 0;

  for (const item of sourceItems) {
    for (const att of item.attachments ?? []) {
      if (att.kind !== "image") {
        continue;
      }
      const resolvedUrl = resolveImageUrl(att.url, att.metadata?.file);
      if (resolvedUrl) {
        if (!seenUrls.has(resolvedUrl)) {
          seenUrls.add(resolvedUrl);
          analyzable.push({
            url: resolvedUrl,
            detail: "auto",
            ...(att.title ? { title: att.title } : {})
          });
        }
      } else {
        missingUrlCount += 1;
      }
    }
  }

  return { analyzable, missingUrlCount };
}

export class ImageExtractor implements ContentExtractor {
  readonly id = "image-vision";
  readonly kind = "builtin" as const;
  readonly priority = 50;

  canExtract(context: ExtractorContext): boolean {
    const { analyzable, missingUrlCount } = collectImagesFromSourceItems(
      context.sourceItems
    );
    return analyzable.length > 0 || missingUrlCount > 0;
  }

  async extract(
    context: ExtractorContext
  ): Promise<ContentExtractionResult | undefined> {
    const { analyzable, missingUrlCount } = collectImagesFromSourceItems(
      context.sourceItems
    );
    if (analyzable.length === 0 && missingUrlCount === 0) {
      return undefined;
    }

    if (analyzable.length === 0) {
      return {
        method: "vision_image",
        quality: "limited",
        error: "图片缺少可用 URL，无法进行视觉分析"
      };
    }

    if (!context.modelGateway.analyzeImage) {
      return undefined;
    }

    try {
      const response = await context.modelGateway.analyzeImage({
        captureId: context.capture.id,
        images: analyzable,
        annotations: context.capture.rawAnnotations,
        rawText: context.capture.rawText
      });
      context.recordUsage?.("analyzeImage", response.usage);

      const lines: string[] = [];
      if (response.data.title) {
        lines.push(`图片主题：${response.data.title}`);
      }
      if (response.data.description) {
        lines.push(`视觉描述：${response.data.description}`);
      }
      if (response.data.extractedText) {
        lines.push(`图中文本：\n${response.data.extractedText}`);
      }
      const keyPoints = response.data.keyPoints ?? response.data.keyDetails ?? [];
      if (keyPoints.length > 0) {
        lines.push(
          `视觉要点：\n${keyPoints.map((p) => `- ${p}`).join("\n")}`
        );
      }

      const quality: ExtractionQuality =
        missingUrlCount > 0 ? "limited" : "full";

      return {
        method: "vision_image",
        extractedText: lines.join("\n\n"),
        quality,
        ...(missingUrlCount > 0
          ? { error: `有 ${missingUrlCount} 张图片缺少可用 URL` }
          : {}),
        ...(response.data.title ? { suggestedTitle: response.data.title } : {})
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        method: "vision_image",
        quality: "limited",
        error: `视觉解析失败: ${reason}`
      };
    }
  }
}

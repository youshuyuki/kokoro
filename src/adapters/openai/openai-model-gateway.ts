import type {
  AnalyzeImageInput,
  AnalyzeImageResult,
  DigestCaptureInput,
  DigestCaptureResult,
  IntentClassificationInput,
  IntentClassificationResult,
  ModelGateway,
  ModelResponse,
  ReplyDirectiveInput,
  ReplyDirectiveResult,
  TokenUsage
} from "../../ports/model-gateway.js";

export type ModelTier = "router" | "main";

export interface OpenAIEndpointConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
}

export interface OpenAIModelGatewayConfig {
  router: OpenAIEndpointConfig;
  main: OpenAIEndpointConfig;
  fetch?: typeof globalThis.fetch;
}

export type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } };

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant";
  content: string | OpenAIContentPart[];
}

interface RawChatCompletionResponse {
  model?: unknown;
  choices?: Array<{
    message?: {
      content?: unknown;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (isRecord(part) && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function parseJsonObjectFromContent(rawContent: string): Record<string, unknown> {
  const trimmed = rawContent.trim();
  const candidates = [trimmed];
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }
  throw new Error(`Model did not return a valid JSON object: ${trimmed.slice(0, 200)}`);
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return fallback;
}

function extractTokenUsage(
  raw: RawChatCompletionResponse,
  fallbackModel: string
): TokenUsage {
  const inputTokens = toFiniteNumber(raw.usage?.prompt_tokens, 0);
  const outputTokens = toFiniteNumber(raw.usage?.completion_tokens, 0);
  const totalTokens = toFiniteNumber(
    raw.usage?.total_tokens,
    inputTokens + outputTokens
  );
  const model =
    typeof raw.model === "string" && raw.model.trim().length > 0
      ? raw.model.trim()
      : fallbackModel;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    model
  };
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

export class OpenAIModelGateway implements ModelGateway {
  private readonly config: OpenAIModelGatewayConfig;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(config: OpenAIModelGatewayConfig) {
    this.config = config;
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  async completeJson<T>(
    tier: ModelTier,
    messages: OpenAIChatMessage[],
    options?: {
      temperature?: number;
      allowRawTextFallback?: boolean;
      parse?: (parsed: Record<string, unknown>, rawText: string) => T;
    }
  ): Promise<ModelResponse<T>> {
    const endpoint = this.config[tier];
    const url = resolveChatCompletionsUrl(endpoint.baseUrl);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${endpoint.apiKey}`,
      ...endpoint.extraHeaders
    };

    const body: Record<string, unknown> = {
      model: endpoint.model,
      messages,
      response_format: { type: "json_object" }
    };
    if (options?.temperature !== undefined) {
      body.temperature = options.temperature;
    }

    const signal =
      endpoint.timeoutMs !== undefined && endpoint.timeoutMs > 0
        ? AbortSignal.timeout(endpoint.timeoutMs)
        : undefined;

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `OpenAI API error (${response.status}) on ${tier} tier (${endpoint.model}): ${errorText.slice(0, 300)}`
      );
    }

    const json = (await response.json()) as RawChatCompletionResponse;
    const rawContent = extractMessageText(json.choices?.[0]?.message?.content);
    const usage = extractTokenUsage(json, endpoint.model);

    if (options?.parse) {
      let parsedObj: Record<string, unknown>;
      try {
        parsedObj = parseJsonObjectFromContent(rawContent);
      } catch (err) {
        if (options.allowRawTextFallback && rawContent.trim().length > 0) {
          return {
            data: options.parse({}, rawContent),
            usage
          };
        }
        throw err;
      }
      return {
        data: options.parse(parsedObj, rawContent),
        usage
      };
    }

    const parsedObj = parseJsonObjectFromContent(rawContent);
    return {
      data: parsedObj as T,
      usage
    };
  }

  async classifyIntent(
    input: IntentClassificationInput
  ): Promise<ModelResponse<IntentClassificationResult>> {
    const messages: OpenAIChatMessage[] = [
      {
        role: "system",
        content: [
          "You are Kokoro's quiet-by-default intent classifier.",
          "Classify the Owner's private message into either 'capture' (notes, links, thoughts, forwards to quietly save) or 'directive' (explicit question, command, or immediate request).",
          "Default strongly to 'capture' whenever ambiguous.",
          'Respond strictly as a JSON object: {"intent":"capture"|"directive","confidence":0.0-1.0,"reason":"..."}.'
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({
          text: input.text,
          hasLinks: input.hasLinks,
          hasAttachments: input.hasAttachments,
          recentContext: input.recentContext ?? []
        })
      }
    ];

    return this.completeJson<IntentClassificationResult>("router", messages, {
      temperature: 0,
      parse: (parsed) => {
        const intent = parsed.intent === "directive" ? "directive" : "capture";
        const rawConfidence = toFiniteNumber(parsed.confidence, 0);
        const confidence = Math.max(0, Math.min(1, rawConfidence));
        const reason = typeof parsed.reason === "string" ? parsed.reason : "";
        return { intent, confidence, reason };
      }
    });
  }

  async digestCapture(
    input: DigestCaptureInput
  ): Promise<ModelResponse<DigestCaptureResult>> {
    const promptPayload: Record<string, unknown> = {
      captureId: input.captureId,
      rawText: input.rawText,
      annotations: input.annotations,
      links: input.links,
      extractedPages: input.extractedPages ?? [],
      ...(input.extractedContent ? { extractedContent: input.extractedContent } : {}),
      ...(input.extractionMethod ? { extractionMethod: input.extractionMethod } : {}),
      ...(input.extractionQuality ? { extractionQuality: input.extractionQuality } : {}),
      ...(input.extractionError ? { extractionError: input.extractionError } : {}),
      ...(input.shareCards && input.shareCards.length > 0
        ? { shareCards: input.shareCards }
        : {}),
      profileContext: input.profileContext,
      profile: input.profile,
      relatedCandidates: input.relatedCandidates
    };
    if (input.forceVisualInspection !== undefined) {
      promptPayload.forceVisualInspection = input.forceVisualInspection;
    }
    if (input.reinspectionInstruction !== undefined) {
      promptPayload.reinspectionInstruction = input.reinspectionInstruction;
    }
    if (input.visualFindings !== undefined) {
      promptPayload.visualFindings = input.visualFindings;
    }
    if (input.extractMetadata !== undefined) {
      promptPayload.extractMetadata = input.extractMetadata;
    }

    const imageParts: OpenAIContentPart[] = [];
    for (const item of input.sourceItems) {
      for (const att of item.attachments ?? []) {
        if (att.kind === "image" && att.url && /^https?:\/\//i.test(att.url)) {
          imageParts.push({
            type: "image_url",
            image_url: { url: att.url, detail: "auto" }
          });
        }
      }
    }
    for (const frame of input.visualKeyframes ?? []) {
      const frameUrl =
        frame.dataUrl ??
        (frame.base64
          ? `data:${frame.mimeType ?? "image/jpeg"};base64,${frame.base64}`
          : frame.url);
      if (frameUrl && /^(?:https?:\/\/|data:image\/)/i.test(frameUrl)) {
        imageParts.push({
          type: "image_url",
          image_url: { url: frameUrl, detail: "auto" }
        });
      }
    }

    const promptText = JSON.stringify(promptPayload);
    const userContent: string | OpenAIContentPart[] =
      imageParts.length > 0
        ? [{ type: "text", text: promptText }, ...imageParts]
        : promptText;

    const messages: OpenAIChatMessage[] = [
      {
        role: "system",
        content: [
          "You are Kokoro's capture digestor.",
          "Synthesize the Owner's captured links, annotations, extracted page content, and images into a concise structured knowledge card.",
          'Respond strictly as a JSON object: {"title":"...","summary":"...","keyPoints":["..."],"tags":["..."],"worthWatching":"optional string"}.'
        ].join(" ")
      },
      {
        role: "user",
        content: userContent
      }
    ];

    return this.completeJson<DigestCaptureResult>("main", messages, {
      parse: (parsed) => {
        const fallbackTitle =
          input.links[0]?.title ??
          (input.annotations[0]?.slice(0, 40) || "Untitled Capture");
        const title =
          typeof parsed.title === "string" && parsed.title.trim().length > 0
            ? parsed.title.trim()
            : fallbackTitle;
        const summary =
          typeof parsed.summary === "string" && parsed.summary.trim().length > 0
            ? parsed.summary.trim()
            : input.rawText;
        const keyPoints = toStringArray(parsed.keyPoints);
        const tags = toStringArray(parsed.tags);
        const worthWatching =
          typeof parsed.worthWatching === "string" &&
          parsed.worthWatching.trim().length > 0
            ? parsed.worthWatching.trim()
            : undefined;

        return {
          title,
          summary,
          keyPoints,
          tags,
          ...(worthWatching ? { worthWatching } : {})
        };
      }
    });
  }

  async analyzeImage(
    input: AnalyzeImageInput
  ): Promise<ModelResponse<AnalyzeImageResult>> {
    const isBatchImages = input.images !== undefined;
    const resolvedImages: Array<{
      url: string;
      detail: "low" | "high" | "auto";
      title?: string;
    }> = [];

    if (input.images) {
      for (const img of input.images) {
        if (
          typeof img.url === "string" &&
          /^(?:https?:\/\/|data:image\/)/i.test(img.url.trim())
        ) {
          resolvedImages.push({
            url: img.url.trim(),
            detail: img.detail ?? "auto",
            ...(img.title ? { title: img.title } : {})
          });
        }
      }
      if (resolvedImages.length === 0) {
        throw new Error(
          `analyzeImage requires at least one http(s) or data:image URL (capture ${input.captureId ?? "unknown"})`
        );
      }
    } else {
      const singleUrl =
        input.dataUrl ??
        (input.base64
          ? `data:${input.mimeType ?? "image/jpeg"};base64,${input.base64}`
          : input.imageUrl);
      if (singleUrl && /^(?:https?:\/\/|data:image\/)/i.test(singleUrl)) {
        resolvedImages.push({
          url: singleUrl.trim(),
          detail: "high"
        });
      }
    }

    const metaText = JSON.stringify({
      captureId: input.captureId,
      prompt: input.prompt,
      contextText: input.contextText,
      annotations: input.annotations,
      rawText: input.rawText,
      imageTitles: resolvedImages.map((img) => img.title).filter(Boolean),
      profileContext: input.profileContext,
      timestampSeconds: input.timestampSeconds
    });

    const userContent: string | OpenAIContentPart[] =
      resolvedImages.length > 0
        ? [
            { type: "text", text: metaText },
            ...resolvedImages.map((img) => ({
              type: "image_url" as const,
              image_url: { url: img.url, detail: img.detail }
            }))
          ]
        : metaText;

    const messages: OpenAIChatMessage[] = [
      {
        role: "system",
        content: [
          "You are Kokoro's multimodal visual analyst.",
          "Inspect the screenshot, image(s), or video frame carefully together with any Owner annotations without fabricating unseen details.",
          "Transcribe visible text, code, quotes, or chart labels into extractedText, summarize what is shown into description, and list concise keyPoints/keyDetails.",
          'Respond strictly as a JSON object: {"title":"optional string","description":"...","extractedText":"optional string","keyPoints":["..."],"keyDetails":["..."],"tags":["optional"]}.'
        ].join(" ")
      },
      {
        role: "user",
        content: userContent
      }
    ];

    return this.completeJson<AnalyzeImageResult>("main", messages, {
      allowRawTextFallback: isBatchImages,
      parse: (parsed, rawText) => {
        const title =
          typeof parsed.title === "string" && parsed.title.trim().length > 0
            ? parsed.title.trim()
            : undefined;
        const description =
          typeof parsed.description === "string" && parsed.description.trim().length > 0
            ? parsed.description.trim()
            : rawText.trim() ||
              (input.annotations?.join(" / ") ?? "") ||
              "图片内容分析";
        const keyPoints = toStringArray(parsed.keyPoints);
        const keyDetails = toStringArray(parsed.keyDetails);
        const extractedText =
          typeof parsed.extractedText === "string" &&
          parsed.extractedText.trim().length > 0
            ? parsed.extractedText.trim()
            : undefined;
        const tags = toStringArray(parsed.tags);

        return {
          ...(title ? { title } : {}),
          description,
          ...(isBatchImages || keyPoints.length > 0 ? { keyPoints } : {}),
          ...(keyDetails.length > 0 ? { keyDetails } : {}),
          ...(extractedText ? { extractedText } : {}),
          ...(tags.length > 0 ? { tags } : {})
        };
      }
    });
  }

  async replyDirective(
    input: ReplyDirectiveInput
  ): Promise<ModelResponse<ReplyDirectiveResult>> {
    const payload: Record<string, unknown> = {
      text: input.text,
      recentDigestEntries: input.recentDigestEntries ?? [],
      archiveHints: input.archiveHints ?? [],
      profileContext: input.profileContext
    };
    if (input.targetDigestEntry !== undefined) {
      payload.targetDigestEntry = input.targetDigestEntry;
    }
    if (input.targetCapture !== undefined) {
      payload.targetCapture = input.targetCapture;
    }
    if (input.archiveMatches !== undefined) {
      payload.archiveMatches = input.archiveMatches;
    }
    if (input.noArchiveMatch !== undefined) {
      payload.noArchiveMatch = input.noArchiveMatch;
    }

    const messages: OpenAIChatMessage[] = [
      {
        role: "system",
        content: [
          "You are Kokoro answering an explicit Directive from the Owner.",
          "Be concise, helpful, and grounded in any provided digest entries, targetCapture details, or archive hints.",
          "If noArchiveMatch is true for a historical recall question, honestly state that no matching record was found and never fabricate memories.",
          'Respond strictly as a JSON object: {"replyText":"..."}.'
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify(payload)
      }
    ];

    return this.completeJson<ReplyDirectiveResult>("main", messages, {
      allowRawTextFallback: true,
      parse: (parsed, rawText) => {
        const replyText =
          typeof parsed.replyText === "string" && parsed.replyText.trim().length > 0
            ? parsed.replyText.trim()
            : rawText.trim();
        return { replyText };
      }
    });
  }
}

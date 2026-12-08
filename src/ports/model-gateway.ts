import type {
  CaptureLink,
  CaptureSourceItem,
  DigestEntryPayload
} from "../domain/types.js";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  model?: string;
}

export interface ModelResponse<T> {
  data: T;
  usage: TokenUsage;
}

export interface IntentClassificationInput {
  text: string;
  hasLinks: boolean;
  hasAttachments: boolean;
  recentContext?: string[];
}

export interface IntentClassificationResult {
  intent: "capture" | "directive";
  confidence: number;
  reason: string;
}

export interface DigestCaptureInput {
  captureId: string;
  rawText: string;
  annotations: string[];
  links: CaptureLink[];
  extractedPages?: Array<{
    url: string;
    title?: string;
    textContent?: string;
    extractionStatus: "full" | "limited";
  }>;
  sourceItems: CaptureSourceItem[];
  profileContext?: string;
}

export interface DigestCaptureResult {
  title: string;
  summary: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
}

export interface ReplyDirectiveInput {
  text: string;
  channelId: string;
  conversationId: string;
  recentDigestEntries?: DigestEntryPayload[];
  archiveHints?: string[];
}

export interface ReplyDirectiveResult {
  replyText: string;
}

export interface ModelGateway {
  classifyIntent(
    input: IntentClassificationInput
  ): Promise<ModelResponse<IntentClassificationResult>>;
  digestCapture(
    input: DigestCaptureInput
  ): Promise<ModelResponse<DigestCaptureResult>>;
  replyDirective(
    input: ReplyDirectiveInput
  ): Promise<ModelResponse<ReplyDirectiveResult>>;
}

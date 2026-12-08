import type {
  CaptureLink,
  CaptureSourceItem,
  DigestEntryPayload,
  ExtractionQuality,
  OwnerProfile,
  RelatedCaptureCandidate,
  RelatedCaptureReference
} from "../domain/types.js";
import type {
  ExtractedPageInfo,
  ShareCardMetadata
} from "../extractors/registry.js";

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
  extractedPages?: ExtractedPageInfo[];
  extractedContent?: string;
  extractionMethod?: string;
  extractionQuality?: ExtractionQuality;
  extractionError?: string;
  shareCards?: ShareCardMetadata[];
  sourceItems: CaptureSourceItem[];
  profileContext?: string;
  profile?: OwnerProfile;
  relatedCandidates?: RelatedCaptureCandidate[];
}

export interface DigestCaptureResult {
  title: string;
  summary: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
  relatedCaptures?: RelatedCaptureReference[];
}

export interface EvaluateRelatedCapturesInput {
  captureId: string;
  title: string;
  summary: string;
  keyPoints: string[];
  tags: string[];
  annotations: string[];
  candidates: RelatedCaptureCandidate[];
}

export interface EvaluateRelatedCapturesResult {
  relatedCaptures: RelatedCaptureReference[];
}

export interface ProfileUpdateCandidate {
  field: "interests" | "activeProjects" | "summaryStylePreferences";
  action: "add";
  value: string;
  confidence: number;
  reason: string;
}

export interface ExtractProfileUpdatesInput {
  captureId: string;
  rawText: string;
  annotations: string[];
  title?: string;
  summary?: string;
  tags: string[];
  currentProfile: OwnerProfile;
  recentCaptures: Array<{
    id: string;
    title?: string;
    tags: string[];
    rawAnnotations: string[];
  }>;
}

export interface ExtractProfileUpdatesResult {
  candidates: ProfileUpdateCandidate[];
}

export interface ReplyDirectiveInput {
  text: string;
  channelId: string;
  conversationId: string;
  recentDigestEntries?: DigestEntryPayload[];
  archiveHints?: string[];
  profileContext?: string;
}

export interface ReplyDirectiveResult {
  replyText: string;
}

export interface AnalyzeImageImage {
  url: string;
  detail?: "low" | "high" | "auto";
  title?: string;
}

export interface AnalyzeImageInput {
  captureId: string;
  images: AnalyzeImageImage[];
  annotations: string[];
  rawText?: string;
  profileContext?: string;
}

export interface AnalyzeImageResult {
  title?: string;
  description: string;
  extractedText?: string;
  keyPoints: string[];
  tags?: string[];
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
  analyzeImage?(
    input: AnalyzeImageInput
  ): Promise<ModelResponse<AnalyzeImageResult>>;
  evaluateRelatedCaptures?(
    input: EvaluateRelatedCapturesInput
  ): Promise<ModelResponse<EvaluateRelatedCapturesResult>>;
  extractProfileUpdates?(
    input: ExtractProfileUpdatesInput
  ): Promise<ModelResponse<ExtractProfileUpdatesResult>>;
}

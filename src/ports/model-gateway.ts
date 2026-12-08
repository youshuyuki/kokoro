import type {
  AttentionSourceType,
  CaptureExtractMetadata,
  CaptureLink,
  CaptureRecord,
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
import type { ExtractedKeyframe, SubtitleCue } from "./external-tools.js";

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

export interface BurstGroupingMessageInput {
  messageId: string;
  text: string;
  hasLinks: boolean;
  hasAttachments: boolean;
  timestampMs: number;
}

export interface GroupBurstMessagesInput {
  messages: BurstGroupingMessageInput[];
}

export interface BurstMessageGroup {
  messageIds: string[];
  reason?: string;
}

export interface GroupBurstMessagesResult {
  groups: BurstMessageGroup[];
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
  forceVisualInspection?: boolean;
  reinspectionInstruction?: string;
  visualFindings?: string[];
  visualKeyframes?: ExtractedKeyframe[];
  extractMetadata?: CaptureExtractMetadata;
}

export interface DigestCaptureResult {
  title: string;
  summary: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
  relatedCaptures?: RelatedCaptureReference[];
  extractMetadata?: CaptureExtractMetadata;
}

export interface AnalyzeImageImage {
  url: string;
  detail?: "low" | "high" | "auto";
  title?: string;
}

export interface AnalyzeImageInput {
  captureId?: string;
  images?: AnalyzeImageImage[];
  imageUrl?: string;
  filePath?: string;
  dataUrl?: string;
  base64?: string;
  mimeType?: string;
  prompt?: string;
  contextText?: string;
  annotations?: string[];
  rawText?: string;
  profileContext?: string;
  timestampSeconds?: number;
}

export interface AnalyzeImageResult {
  title?: string;
  description: string;
  keyPoints?: string[];
  keyDetails?: string[];
  extractedText?: string;
  tags?: string[];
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

export interface ArchiveMatchSummary {
  captureId: string;
  title?: string;
  originalLinks: string[];
  summary?: string;
  keyPoints: string[];
  rawAnnotations: string[];
  tags: string[];
  createdAtMs: number;
  score: number;
}

export interface ReplyDirectiveInput {
  text: string;
  channelId: string;
  conversationId: string;
  recentDigestEntries?: DigestEntryPayload[];
  targetDigestEntry?: DigestEntryPayload;
  targetCapture?: CaptureRecord & { markdownContent?: string };
  archiveHints?: string[];
  archiveMatches?: ArchiveMatchSummary[];
  noArchiveMatch?: boolean;
  profileContext?: string;
}

export interface ReplyDirectiveResult {
  replyText: string;
}

export interface EvaluateAttentionInput {
  sourceType: AttentionSourceType;
  taskId?: string;
  title?: string;
  messageText: string;
  highSignal?: boolean;
  requiresOwnerDecision?: boolean;
  profileContext?: string;
}

export interface EvaluateAttentionResult {
  shouldNotify: boolean;
  urgency: "low" | "normal" | "high";
  reason: string;
}

export interface ParseReminderInput {
  text: string;
  nowMs: number;
  timezoneOffsetMinutes: number;
  localNowText: string;
}

export interface ParseReminderResult {
  isReminder: boolean;
  triggerAtMs?: number;
  reminderText?: string;
  reason?: string;
}

export interface TranscribeAudioInput {
  captureId?: string;
  url?: string;
  filePath?: string;
  audioBuffer?: Uint8Array;
  fileName?: string;
  mimeType?: string;
  durationSeconds?: number;
  language?: string;
  responseFormat?: "json" | "verbose_json" | "text" | "srt" | "vtt";
  model?: string;
}

export interface TranscribeAudioSegment {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface TranscribeAudioResult {
  text: string;
  language?: string;
  durationSeconds?: number;
  segments?: TranscribeAudioSegment[];
}

export interface PodcastChapterItem {
  title: string;
  startTime?: string;
  summary?: string;
}

export interface SummarizePodcastChaptersInput {
  captureId?: string;
  title?: string;
  durationSeconds: number;
  transcript: string;
  topComments?: string[];
  annotations?: string[];
  visualFindings?: string[];
  profileContext?: string;
  profile?: OwnerProfile;
  cues?: SubtitleCue[];
  maxChunkChars?: number;
}

export interface SummarizePodcastChaptersResult {
  title?: string;
  summary: string;
  chapters: PodcastChapterItem[];
  keyPoints: string[];
  tags?: string[];
  worthWatching?: string;
}

export interface ResearchToolCall {
  id: string;
  toolName: "web_search" | "fetch_web_page" | (string & {});
  args: Record<string, unknown>;
}

export interface ResearchToolObservation {
  stepIndex: number;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "ok" | "error";
  outputSummary: string;
  content: string;
  errorMessage?: string;
}

export interface ResearchStepHistoryItem {
  stepIndex: number;
  assistantContent?: string;
  toolCalls: ResearchToolCall[];
  results: Array<{
    toolCallId: string;
    toolName: string;
    status: "ok" | "error";
    content: string;
  }>;
}

export interface ResearchSourceRef {
  title?: string;
  url: string;
}

export interface ResearchDigestContext {
  index: number;
  captureId: string;
  title?: string;
  summary: string;
  originalLinks: string[];
  rawAnnotations: string[];
  keyPoints: string[];
}

export type ResearchTerminationReason =
  | "completed"
  | "max_steps"
  | "repeated_failure_breaker"
  | "daily_token_budget_exceeded"
  | "tool_unavailable"
  | "error";

export interface PlanResearchStepInput {
  taskId: string;
  query: string;
  stepIndex: number;
  maxSteps: number;
  digestContext?: ResearchDigestContext;
  profileContext?: string;
  observations: ResearchToolObservation[];
  history: ResearchStepHistoryItem[];
}

export interface PlanResearchStepResult {
  action: "tool_calls" | "finish";
  thought?: string;
  toolCalls?: ResearchToolCall[];
  summary?: string;
  keyFindings?: string[];
  gaps?: string[];
  sources?: ResearchSourceRef[];
  highSignal?: boolean;
  requiresOwnerDecision?: boolean;
  decisionPrompt?: string;
}

export interface SynthesizeResearchInput {
  taskId: string;
  query: string;
  terminationReason: ResearchTerminationReason;
  isPartial: boolean;
  stepsExecuted: number;
  maxSteps: number;
  failureReason?: string;
  digestContext?: ResearchDigestContext;
  profileContext?: string;
  observations: ResearchToolObservation[];
  draftSummary?: string;
  draftKeyFindings?: string[];
  draftGaps?: string[];
}

export interface SynthesizeResearchResult {
  title: string;
  summary: string;
  keyFindings: string[];
  gaps: string[];
  sources: ResearchSourceRef[];
  highSignal?: boolean;
  requiresOwnerDecision?: boolean;
  decisionPrompt?: string;
}

export interface ModelGateway {
  classifyIntent(
    input: IntentClassificationInput
  ): Promise<ModelResponse<IntentClassificationResult>>;
  groupBurstMessages?(
    input: GroupBurstMessagesInput
  ): Promise<ModelResponse<GroupBurstMessagesResult>>;
  digestCapture(
    input: DigestCaptureInput
  ): Promise<ModelResponse<DigestCaptureResult>>;
  replyDirective(
    input: ReplyDirectiveInput
  ): Promise<ModelResponse<ReplyDirectiveResult>>;
  analyzeImage?(
    input: AnalyzeImageInput
  ): Promise<ModelResponse<AnalyzeImageResult>>;
  transcribeAudio?(
    input: TranscribeAudioInput
  ): Promise<ModelResponse<TranscribeAudioResult>>;
  summarizePodcastChapters?(
    input: SummarizePodcastChaptersInput
  ): Promise<ModelResponse<SummarizePodcastChaptersResult>>;
  evaluateRelatedCaptures?(
    input: EvaluateRelatedCapturesInput
  ): Promise<ModelResponse<EvaluateRelatedCapturesResult>>;
  extractProfileUpdates?(
    input: ExtractProfileUpdatesInput
  ): Promise<ModelResponse<ExtractProfileUpdatesResult>>;
  evaluateAttention?(
    input: EvaluateAttentionInput
  ): Promise<ModelResponse<EvaluateAttentionResult>>;
  parseReminder?(
    input: ParseReminderInput
  ): Promise<ModelResponse<ParseReminderResult>>;
  planResearchStep?(
    input: PlanResearchStepInput
  ): Promise<ModelResponse<PlanResearchStepResult>>;
  synthesizeResearch?(
    input: SynthesizeResearchInput
  ): Promise<ModelResponse<SynthesizeResearchResult>>;
}

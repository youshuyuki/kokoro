import type { IncomingMessage, ServerResponse } from "node:http";
import type { ContentExtractor } from "../extractors/registry.js";

export type ConversationType = "private" | "group" | (string & {});

export type ChannelMessageSegment =
  | { type: "text"; text: string }
  | { type: "reply"; messageId: string }
  | { type: "image"; url?: string; file?: string; summary?: string }
  | { type: "share"; url: string; title?: string; summary?: string; imageUrl?: string }
  | { type: "forward"; id: string }
  | { type: "other"; rawType: string; data: Record<string, unknown> };

export interface ChannelAttachment {
  kind: "image" | "video" | "file" | "share" | "forward" | (string & {});
  url?: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export interface ChannelInboundMessage {
  messageId: string;
  channelId: string;
  senderId: string;
  conversationType: ConversationType;
  conversationId: string;
  timestampMs: number;
  segments: ChannelMessageSegment[];
  text: string;
  replyToMessageId?: string;
  attachments?: ChannelAttachment[];
  rawMetadata?: Record<string, unknown>;
}

export interface ChannelTarget {
  channelId: string;
  conversationType: ConversationType;
  conversationId: string;
  recipientId: string;
}

export interface CaptureLink {
  url: string;
  title?: string;
}

export interface CaptureSourceItem {
  messageId: string;
  timestampMs: number;
  text: string;
  replyToMessageId?: string;
  attachments?: ChannelAttachment[];
  rawMetadata?: Record<string, unknown>;
}

export type CaptureDigestionStatus = "pending" | "digesting" | "completed";
export type ExtractionQuality = "full" | "limited";
export type RelatedCaptureRelation = "related" | "contradiction" | "continuation";

export interface RelatedCaptureReference {
  captureId: string;
  title?: string;
  relation: RelatedCaptureRelation;
  reason: string;
  score: number;
  createdAtMs?: number;
}

export interface RelatedCaptureCandidate {
  captureId: string;
  title?: string;
  summary?: string;
  keyPoints: string[];
  tags: string[];
  rawAnnotations: string[];
  score: number;
  matchedTerms: string[];
  createdAtMs: number;
}

export interface CaptureExtractMetadata {
  sourceKind?: "text" | "web" | "image" | "qq_forward" | "bilibili_video" | (string & {});
  durationSeconds?: number;
  transcript?: string;
  subtitles?: string;
  asrTranscript?: string;
  topComments?: string[];
  chapters?: Array<{
    title: string;
    startTime?: string;
    summary?: string;
  }>;
  visualFindings?: string[];
  keyframeCount?: number;
  extractedPages?: Array<{
    url: string;
    title?: string;
    textContent?: string;
    extractionStatus: "full" | "limited";
    errorReason?: string;
  }>;
  forwardTranscript?: string;
  imageDescriptions?: string[];
  forceVisualInspectedAtMs?: number;
  [key: string]: unknown;
}

export interface CaptureRecord {
  id: string;
  createdSeq: number;
  channelId: string;
  conversationId: string;
  ownerId: string;
  digestionStatus: CaptureDigestionStatus;
  extractionQuality: ExtractionQuality;
  extractionMethod?: string;
  extractedContent?: string;
  extractionError?: string;
  title?: string;
  summary?: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
  relatedCaptures: RelatedCaptureReference[];
  extractMetadata?: CaptureExtractMetadata;
  originalLinks: CaptureLink[];
  rawAnnotations: string[];
  rawText: string;
  sourceItems: CaptureSourceItem[];
  markdownPath?: string;
  digestSeq?: number;
  createdAtMs: number;
  updatedAtMs: number;
  digestedAtMs?: number;
}

export interface DigestEntryPayload {
  index: number;
  captureId: string;
  title?: string;
  originalLinks: string[];
  worthWatching?: string;
  summary: string;
  keyPoints: string[];
  chapters?: Array<{
    title: string;
    startTime?: string;
    summary?: string;
  }>;
  rawAnnotations: string[];
  relatedCaptures: RelatedCaptureReference[];
  extractionQuality: ExtractionQuality;
  extractionError?: string;
  createdAtMs: number;
}

export interface DigestDeferredNotification {
  index?: number;
  id: string;
  logId: string;
  sourceType: AttentionSourceType;
  taskId?: string;
  title?: string;
  summary: string;
  payloadText: string;
  reason: string;
  createdAtMs: number;
}

export type DigestSnapshotItemKind = "capture" | "deferred_notification";

export interface DigestDeferredSnapshotItem {
  kind: "deferred_notification";
  index: number;
  deferredNotificationId: string;
  logId: string;
  sourceType: AttentionSourceType;
  taskId?: string;
  title?: string;
  summary: string;
  payloadText: string;
  reason: string;
  createdAtMs: number;
}

export type DigestSnapshotItem =
  | ({ kind: "capture" } & DigestEntryPayload)
  | DigestDeferredSnapshotItem;

export interface DigestSnapshot {
  digestId: string;
  createdAtMs: number;
  entries: DigestEntryPayload[];
  items?: DigestSnapshotItem[];
}

export interface DigestInProgressItem {
  captureId: string;
  preview: string;
  createdAtMs: number;
}

export type AttentionSourceType =
  | "explicit_reminder"
  | "research_result"
  | "task_blocked"
  | "high_signal_alert";

export type AttentionDecision = "allowed" | "suppressed";

export interface AttentionGateLogRecord {
  id: string;
  sourceType: AttentionSourceType;
  taskId?: string;
  decision: AttentionDecision;
  reason: string;
  quietHoursActive: boolean;
  dailyCount: number;
  dailyBudget: number;
  deliveredToDigest: boolean;
  createdAtMs: number;
}

export interface AttentionGateDecision {
  log: AttentionGateLogRecord;
  deliveredNow: boolean;
  deferredNotificationId?: string;
}

export type TaskKind = "explicit_reminder" | "deep_research" | "soft_intent";
export type TaskStatus =
  | "scheduled"
  | "running"
  | "completed"
  | "cancelled"
  | "decayed"
  | "failed";

export interface TaskRecord {
  id: string;
  kind: TaskKind;
  status: TaskStatus;
  title?: string;
  payloadText: string;
  sourceMessageId?: string;
  triggerAtMs?: number;
  target: ChannelTarget;
  metadata: Record<string, unknown>;
  resultText?: string;
  createdAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
}

export interface TaskOutcomeInput {
  sourceType: AttentionSourceType;
  taskId?: string;
  title?: string;
  summary?: string;
  messageText: string;
  target?: ChannelTarget;
  highSignal?: boolean;
  requiresOwnerDecision?: boolean;
}

export interface DigestForwardPayload {
  digestId: string;
  generatedAtMs: number;
  entries: DigestEntryPayload[];
  inProgressItems: DigestInProgressItem[];
  deferredNotifications?: DigestDeferredNotification[];
  renderedText: string;
}

export interface QuietHoursConfig {
  start: string;
  end: string;
}

export interface ProfileChangeLogEntry {
  timestamp: string;
  reason: string;
  summary: string;
}

export interface OwnerProfile {
  interests: string[];
  activeProjects: string[];
  summaryStylePreferences: string[];
  quietHours: QuietHoursConfig;
  dailyInterruptBudget: number;
  changeLog: ProfileChangeLogEntry[];
}

export type TaskStepOutcomeStatus = "ok" | "error" | "skipped" | "aborted";

export interface TaskStepRecord {
  id: number;
  taskId: string;
  stepIndex: number;
  stepType: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  outcomeStatus: TaskStepOutcomeStatus;
  outputSummary: string;
  tokenUsageTotal: number;
  createdAtMs: number;
}

export interface TokenSpendTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  callCount: number;
}

export interface DailyTokenSpendSummary {
  dayKey: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  callCount: number;
  byOperation: Record<string, TokenSpendTotals>;
  byTier: Record<string, TokenSpendTotals>;
}

export interface WebConsoleOptions {
  enabled?: boolean;
  host?: string;
  port?: number;
}

export interface WebServerAddress {
  host: string;
  port: number;
  url: string;
}

export interface KokoroRuntimeOptions {
  ownerIds: string[];
  defaultChannelId?: string;
  dataDir?: string;
  sqlitePath?: string;
  workspaceDir?: string;
  debounceMs?: number;
  directiveConfidenceThreshold?: number;
  timezoneOffsetMinutes?: number;
  researchMaxSteps?: number;
  researchRepeatFailureLimit?: number;
  dailyTokenBudget?: number;
  softIntentDecayMs?: number;
  customExtractors?: ContentExtractor[];
  maxForwardDepth?: number;
  web?: WebConsoleOptions;
}

export interface KokoroRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
  whenIdle(): Promise<void>;
  submitTaskOutcome(input: TaskOutcomeInput): Promise<AttentionGateDecision>;
  listAttentionGateLogs(limit?: number): AttentionGateLogRecord[];
  listTasks(filter?: {
    kind?: TaskKind;
    status?: TaskStatus;
    limit?: number;
  }): TaskRecord[];
  listTaskSteps(taskId: string): TaskStepRecord[];
  getDailyTokenSpend(dayKey?: string): DailyTokenSpendSummary;
  getWebAddress(): WebServerAddress | undefined;
  startWebServer(options?: Omit<WebConsoleOptions, "enabled">): Promise<WebServerAddress>;
  handleWebRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

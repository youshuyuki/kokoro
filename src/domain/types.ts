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
  rawAnnotations: string[];
  relatedCaptures: RelatedCaptureReference[];
  extractionQuality: ExtractionQuality;
  extractionError?: string;
  createdAtMs: number;
}

export interface DigestInProgressItem {
  captureId: string;
  preview: string;
  createdAtMs: number;
}

export interface DigestForwardPayload {
  digestId: string;
  generatedAtMs: number;
  entries: DigestEntryPayload[];
  inProgressItems: DigestInProgressItem[];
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

export interface KokoroRuntimeOptions {
  ownerIds: string[];
  dataDir?: string;
  sqlitePath?: string;
  workspaceDir?: string;
  debounceMs?: number;
  directiveConfidenceThreshold?: number;
  customExtractors?: ContentExtractor[];
  maxForwardDepth?: number;
}

export interface KokoroRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
  whenIdle(): Promise<void>;
}

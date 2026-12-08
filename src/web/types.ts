import type {
  AttentionGateLogRecord,
  CaptureDigestionStatus,
  CaptureLink,
  CaptureRecord,
  DailyTokenSpendSummary,
  ExtractionQuality,
  OwnerProfile,
  RelatedCaptureReference,
  TaskRecord,
  TaskStatus,
  TaskStepRecord
} from "../domain/types.js";

export type ArchiveTimelineEntryKind = "capture" | "research_task";

export interface ArchiveTimelineItem {
  id: string;
  entryKind: ArchiveTimelineEntryKind;
  timestampMs: number;
  title: string;
  summary?: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
  originalLinks: CaptureLink[];
  rawAnnotations: string[];
  relatedCaptures: RelatedCaptureReference[];
  digestionStatus?: CaptureDigestionStatus;
  extractionQuality?: ExtractionQuality;
  extractionMethod?: string;
  extractionError?: string;
  markdownPath?: string;
  query?: string;
  taskStatus?: TaskStatus;
  isPartial?: boolean;
  terminationReason?: string;
  gaps?: string[];
  stepsExecuted?: number;
  score?: number;
  lexicalScore?: number;
  semanticScore?: number;
  matchedTerms?: string[];
  createdAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
}

export interface ArchiveSearchResponse {
  query: string;
  total: number;
  items: ArchiveTimelineItem[];
}

export interface CaptureDetailDto extends CaptureRecord {
  markdownContent?: string;
}

export interface TaskWithStepsDto extends TaskRecord {
  steps: TaskStepRecord[];
  decayState?: "active" | "decayed";
}

export interface CapturePipelineCounts {
  total: number;
  pending: number;
  digesting: number;
  completed: number;
  limited: number;
}

export interface CapturePipelineSummaryItem {
  id: string;
  title: string;
  digestionStatus: CaptureDigestionStatus;
  extractionQuality: ExtractionQuality;
  extractionMethod?: string;
  extractionError?: string;
  markdownPath?: string;
  sourceItemCount: number;
  linkCount: number;
  createdAtMs: number;
  updatedAtMs: number;
  digestedAtMs?: number;
}

export interface ObservabilityResponse {
  dayKey: string;
  timezoneOffsetMinutes: number;
  attentionGateLogs: AttentionGateLogRecord[];
  tasks: TaskWithStepsDto[];
  tokenSpend: DailyTokenSpendSummary;
  capturePipeline: {
    counts: CapturePipelineCounts;
    recent: CapturePipelineSummaryItem[];
  };
}

export interface ProfileResponse {
  filePath: string;
  markdown: string;
  profile: OwnerProfile;
}

export interface ProfileUpdateRequest {
  markdown: string;
}

export interface ApiErrorResponse {
  error: string;
}

export interface WebPageContent {
  url: string;
  title?: string;
  textContent?: string;
  coverImageUrl?: string;
  summary?: string;
  extractionStatus: "full" | "limited";
  errorReason?: string;
}

export interface VideoMetadata {
  url: string;
  title?: string;
  durationSeconds?: number;
  subtitlesAvailable?: boolean;
  extractionStatus: "full" | "limited";
}

export interface BilibiliSubtitleTrack {
  lang: string;
  ext: string;
  url?: string;
  data?: string;
  isAuto?: boolean;
}

export interface BilibiliComment {
  id?: string;
  author?: string;
  authorId?: string;
  text: string;
  likeCount?: number;
  timestampSeconds?: number;
  parent?: string;
}

export interface SubtitleCue {
  startSeconds: number;
  endSeconds?: number;
  text: string;
}

export interface BilibiliVideoProbeResult {
  url: string;
  videoId?: string;
  title?: string;
  description?: string;
  durationSeconds?: number;
  tags?: string[];
  uploader?: string;
  uploaderId?: string;
  thumbnailUrl?: string;
  viewCount?: number;
  likeCount?: number;
  subtitlesAvailable?: boolean;
  subtitleTracks?: BilibiliSubtitleTrack[];
  inlineSubtitlesText?: string;
  subtitleLanguage?: string;
  subtitleCues?: SubtitleCue[];
  topComments?: BilibiliComment[];
  extractionStatus: "full" | "limited";
  errorReason?: string;
}

export interface BilibiliSubtitlesResult {
  url: string;
  language?: string;
  ext?: string;
  text?: string;
  cues?: SubtitleCue[];
  topComments?: BilibiliComment[];
  extractionStatus: "full" | "limited";
  errorReason?: string;
}

export interface BilibiliAudioResult {
  url: string;
  filePath?: string;
  audioBuffer?: Uint8Array;
  mimeType?: string;
  fileName?: string;
  durationSeconds?: number;
  cleanup?: () => Promise<void> | void;
  extractionStatus: "full" | "limited";
  errorReason?: string;
}

export interface ExtractedKeyframe {
  timestampSeconds?: number;
  url?: string;
  filePath?: string;
  dataUrl?: string;
  base64?: string;
  mimeType?: string;
  caption?: string;
}

export interface ExtractVideoKeyframesResult {
  url: string;
  frames: ExtractedKeyframe[];
  extractionStatus: "full" | "limited";
  errorReason?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface ExternalToolsPort {
  fetchWebPage?(url: string): Promise<WebPageContent | undefined>;
  probeVideoMetadata?(url: string): Promise<VideoMetadata | undefined>;
  probeBilibiliVideo?(url: string): Promise<BilibiliVideoProbeResult | undefined>;
  fetchBilibiliSubtitles?(
    url: string,
    options?: { probe?: BilibiliVideoProbeResult }
  ): Promise<BilibiliSubtitlesResult | undefined>;
  extractBilibiliAudio?(url: string): Promise<BilibiliAudioResult | undefined>;
  extractBilibiliKeyframes?(
    url: string,
    options?: {
      maxFrames?: number;
      instruction?: string;
      durationSeconds?: number;
    }
  ): Promise<ExtractVideoKeyframesResult | undefined>;
  webSearch?(query: string): Promise<WebSearchResultItem[]>;
}

export function createNoopExternalTools(): ExternalToolsPort {
  return {};
}

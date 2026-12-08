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

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface ExternalToolsPort {
  fetchWebPage?(url: string): Promise<WebPageContent | undefined>;
  probeVideoMetadata?(url: string): Promise<VideoMetadata | undefined>;
  webSearch?(query: string): Promise<WebSearchResultItem[]>;
}

export function createNoopExternalTools(): ExternalToolsPort {
  return {};
}

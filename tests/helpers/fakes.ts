import type {
  ChannelInboundMessage,
  ChannelTarget,
  DigestForwardPayload
} from "../../src/domain/types.js";
import type {
  ChannelLifecycleHooks,
  ChannelPort,
  FetchForwardMessagesOptions,
  InboundMessageHandler
} from "../../src/ports/channel.js";
import type { Clock } from "../../src/ports/clock.js";
import type {
  BilibiliAudioResult,
  BilibiliSubtitlesResult,
  BilibiliVideoProbeResult,
  ExternalToolsPort,
  ExtractVideoKeyframesResult,
  WebPageContent,
  WebSearchResultItem
} from "../../src/ports/external-tools.js";
import type {
  AnalyzeImageInput,
  AnalyzeImageResult,
  DigestCaptureInput,
  DigestCaptureResult,
  GroupBurstMessagesInput,
  GroupBurstMessagesResult,
  IntentClassificationInput,
  IntentClassificationResult,
  ModelGateway,
  ModelResponse,
  PlanResearchStepInput,
  PlanResearchStepResult,
  ReplyDirectiveInput,
  ReplyDirectiveResult,
  SummarizePodcastChaptersInput,
  SummarizePodcastChaptersResult,
  SynthesizeResearchInput,
  SynthesizeResearchResult,
  TranscribeAudioInput,
  TranscribeAudioResult
} from "../../src/ports/model-gateway.js";

interface ScheduledTimer {
  id: number;
  runAtMs: number;
  fn: () => void;
}

export class VirtualClock implements Clock {
  private currentMs: number;
  private nextTimerId = 1;
  private timers = new Map<number, ScheduledTimer>();

  constructor(initialMs = Date.UTC(2026, 11, 8, 9, 0, 0)) {
    this.currentMs = initialMs;
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  setNow(value: Date | number): void {
    this.currentMs = typeof value === "number" ? value : value.getTime();
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextTimerId++;
    const delay = Math.max(0, ms);
    this.timers.set(id, {
      id,
      runAtMs: this.currentMs + delay,
      fn
    });
    return id;
  }

  clearTimeout(id: unknown): void {
    if (typeof id === "number") {
      this.timers.delete(id);
    }
  }

  advanceBy(ms: number): void {
    const targetMs = this.currentMs + Math.max(0, ms);
    while (true) {
      let earliest: ScheduledTimer | undefined;
      for (const timer of this.timers.values()) {
        if (timer.runAtMs <= targetMs) {
          if (!earliest || timer.runAtMs < earliest.runAtMs || (timer.runAtMs === earliest.runAtMs && timer.id < earliest.id)) {
            earliest = timer;
          }
        }
      }
      if (!earliest) {
        break;
      }
      this.timers.delete(earliest.id);
      this.currentMs = earliest.runAtMs;
      earliest.fn();
    }
    this.currentMs = targetMs;
  }

  async advanceByAsync(ms: number): Promise<void> {
    this.advanceBy(ms);
    await flushMicrotasks();
  }
}

export async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

export interface SentTextRecord {
  target: ChannelTarget;
  text: string;
}

export interface SentForwardDigestRecord {
  target: ChannelTarget;
  payload: DigestForwardPayload;
}

export class FakeChannelPort implements ChannelPort {
  private inboundHandler: InboundMessageHandler | undefined;
  private lifecycleHooks: ChannelLifecycleHooks | undefined;
  private nextMsgSeq = 1;
  private readonly clock: VirtualClock;
  private readonly privateHistory = new Map<string, ChannelInboundMessage[]>();
  private readonly forwardMessages = new Map<string, ChannelInboundMessage[]>();
  private readonly forwardErrors = new Map<string, Error>();

  readonly sentTexts: SentTextRecord[] = [];
  readonly sentForwardDigests: SentForwardDigestRecord[] = [];
  readonly fetchHistoryCalls: Array<{ conversationId: string; count?: number }> = [];
  readonly fetchForwardCalls: Array<{ forwardId: string; maxDepth?: number }> = [];
  forwardDigestError: Error | undefined;
  started = false;
  stopped = false;

  constructor(clock: VirtualClock) {
    this.clock = clock;
  }

  async start(
    onInbound: InboundMessageHandler,
    hooks?: ChannelLifecycleHooks
  ): Promise<void> {
    this.inboundHandler = onInbound;
    this.lifecycleHooks = hooks;
    this.started = true;
    this.stopped = false;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.inboundHandler = undefined;
    this.lifecycleHooks = undefined;
  }

  async sendText(target: ChannelTarget, text: string): Promise<void> {
    this.sentTexts.push({ target, text });
  }

  async sendForwardDigest(
    target: ChannelTarget,
    payload: DigestForwardPayload
  ): Promise<void> {
    if (this.forwardDigestError) {
      throw this.forwardDigestError;
    }
    this.sentForwardDigests.push({ target, payload });
  }

  setPrivateHistory(
    ownerId: string,
    messages: Array<Partial<ChannelInboundMessage> & Pick<ChannelInboundMessage, "text">>
  ): void {
    const key = ownerId.replace(/^private:/, "");
    const built = messages.map((partial) => this.buildInboundMessage(partial, key));
    this.privateHistory.set(key, built);
  }

  async fetchPrivateHistory(
    conversationId: string,
    options?: { count?: number }
  ): Promise<ChannelInboundMessage[]> {
    this.fetchHistoryCalls.push({ conversationId, count: options?.count });
    const key = conversationId.replace(/^private:/, "");
    return [...(this.privateHistory.get(key) ?? [])];
  }

  setForwardMessages(
    forwardId: string,
    messages: Array<
      Partial<ChannelInboundMessage> & {
        text: string;
        senderNickname?: string;
      }
    >
  ): void {
    const built = messages.map((partial) => {
      const msg = this.buildInboundMessage(partial, partial.senderId ?? "member-1");
      if (partial.senderNickname) {
        msg.rawMetadata = {
          ...(msg.rawMetadata ?? {}),
          senderNickname: partial.senderNickname
        };
      }
      return msg;
    });
    this.forwardMessages.set(forwardId, built);
  }

  setForwardError(forwardId: string, error: Error): void {
    this.forwardErrors.set(forwardId, error);
  }

  async fetchForwardMessages(
    forwardId: string,
    options?: FetchForwardMessagesOptions
  ): Promise<ChannelInboundMessage[]> {
    this.fetchForwardCalls.push({ forwardId, maxDepth: options?.maxDepth });
    const err = this.forwardErrors.get(forwardId);
    if (err) {
      throw err;
    }
    return [...(this.forwardMessages.get(forwardId) ?? [])];
  }

  async simulateReconnect(): Promise<void> {
    await this.lifecycleHooks?.onConnected?.();
  }

  private buildInboundMessage(
    partial: Partial<ChannelInboundMessage> & Pick<ChannelInboundMessage, "text">,
    defaultOwner = "owner-1"
  ): ChannelInboundMessage {
    const seq = this.nextMsgSeq++;
    const senderId = partial.senderId ?? defaultOwner;
    const conversationType = partial.conversationType ?? "private";
    return {
      messageId: partial.messageId ?? `msg-${seq}`,
      channelId: partial.channelId ?? "qq-personal",
      senderId,
      conversationType,
      conversationId:
        partial.conversationId ??
        (conversationType === "private" ? `private:${senderId}` : "group:1001"),
      timestampMs: partial.timestampMs ?? this.clock.nowMs(),
      segments: partial.segments ?? [{ type: "text", text: partial.text }],
      text: partial.text,
      replyToMessageId: partial.replyToMessageId,
      attachments: partial.attachments,
      rawMetadata: partial.rawMetadata
    };
  }

  async emitInbound(
    partial: Partial<ChannelInboundMessage> & Pick<ChannelInboundMessage, "text">
  ): Promise<ChannelInboundMessage> {
    if (!this.inboundHandler) {
      throw new Error("FakeChannelPort is not started");
    }
    const message = this.buildInboundMessage(partial);
    await this.inboundHandler(message);
    return message;
  }
}

export class FakeModelGateway implements ModelGateway {
  readonly classifyCalls: IntentClassificationInput[] = [];
  readonly groupBurstCalls: GroupBurstMessagesInput[] = [];
  readonly digestCalls: DigestCaptureInput[] = [];
  readonly replyCalls: ReplyDirectiveInput[] = [];
  readonly analyzeImageCalls: AnalyzeImageInput[] = [];
  readonly transcribeAudioCalls: TranscribeAudioInput[] = [];
  readonly summarizePodcastChaptersCalls: SummarizePodcastChaptersInput[] = [];
  readonly planResearchStepCalls: PlanResearchStepInput[] = [];
  readonly synthesizeResearchCalls: SynthesizeResearchInput[] = [];

  onClassifyIntent?: (
    input: IntentClassificationInput
  ) => Promise<IntentClassificationResult> | IntentClassificationResult;
  onGroupBurstMessages?: (
    input: GroupBurstMessagesInput
  ) => Promise<GroupBurstMessagesResult> | GroupBurstMessagesResult;
  onDigestCapture?: (
    input: DigestCaptureInput
  ) => Promise<DigestCaptureResult> | DigestCaptureResult;
  onReplyDirective?: (
    input: ReplyDirectiveInput
  ) => Promise<ReplyDirectiveResult> | ReplyDirectiveResult;
  onAnalyzeImage?: (
    input: AnalyzeImageInput
  ) => Promise<AnalyzeImageResult> | AnalyzeImageResult;
  onTranscribeAudio?: (
    input: TranscribeAudioInput
  ) => Promise<TranscribeAudioResult> | TranscribeAudioResult;
  onSummarizePodcastChapters?: (
    input: SummarizePodcastChaptersInput
  ) => Promise<SummarizePodcastChaptersResult> | SummarizePodcastChaptersResult;
  onPlanResearchStep?: (
    input: PlanResearchStepInput
  ) => Promise<PlanResearchStepResult> | PlanResearchStepResult;
  onSynthesizeResearch?: (
    input: SynthesizeResearchInput
  ) => Promise<SynthesizeResearchResult> | SynthesizeResearchResult;

  get groupBurstMessages(): ModelGateway["groupBurstMessages"] {
    const handler = this.onGroupBurstMessages;
    if (!handler) {
      return undefined;
    }
    return async (
      input: GroupBurstMessagesInput
    ): Promise<ModelResponse<GroupBurstMessagesResult>> => {
      this.groupBurstCalls.push(input);
      const data = await handler(input);
      return {
        data,
        usage: { inputTokens: 18, outputTokens: 12, totalTokens: 30, model: "fake-fast" }
      };
    };
  }

  get analyzeImage(): ModelGateway["analyzeImage"] {
    const handler = this.onAnalyzeImage;
    if (!handler) {
      return undefined;
    }
    return async (input: AnalyzeImageInput): Promise<ModelResponse<AnalyzeImageResult>> => {
      this.analyzeImageCalls.push(input);
      const data = await handler(input);
      return {
        data,
        usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165, model: "fake-vision" }
      };
    };
  }

  get transcribeAudio(): ModelGateway["transcribeAudio"] {
    const handler = this.onTranscribeAudio;
    if (!handler) {
      return undefined;
    }
    return async (
      input: TranscribeAudioInput
    ): Promise<ModelResponse<TranscribeAudioResult>> => {
      this.transcribeAudioCalls.push(input);
      const data = await handler(input);
      return {
        data,
        usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380, model: "fake-asr" }
      };
    };
  }

  get summarizePodcastChapters(): ModelGateway["summarizePodcastChapters"] {
    const handler = this.onSummarizePodcastChapters;
    if (!handler) {
      return undefined;
    }
    return async (
      input: SummarizePodcastChaptersInput
    ): Promise<ModelResponse<SummarizePodcastChaptersResult>> => {
      this.summarizePodcastChaptersCalls.push(input);
      const data = await handler(input);
      return {
        data,
        usage: { inputTokens: 600, outputTokens: 180, totalTokens: 780, model: "fake-main" }
      };
    };
  }

  get planResearchStep(): ModelGateway["planResearchStep"] {
    const handler = this.onPlanResearchStep;
    if (!handler) {
      return undefined;
    }
    return async (
      input: PlanResearchStepInput
    ): Promise<ModelResponse<PlanResearchStepResult>> => {
      this.planResearchStepCalls.push(input);
      const data = await handler(input);
      return {
        data,
        usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85, model: "fake-main" }
      };
    };
  }

  get synthesizeResearch(): ModelGateway["synthesizeResearch"] {
    const handler = this.onSynthesizeResearch;
    if (!handler) {
      return undefined;
    }
    return async (
      input: SynthesizeResearchInput
    ): Promise<ModelResponse<SynthesizeResearchResult>> => {
      this.synthesizeResearchCalls.push(input);
      const data = await handler(input);
      return {
        data,
        usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120, model: "fake-main" }
      };
    };
  }

  async classifyIntent(
    input: IntentClassificationInput
  ): Promise<ModelResponse<IntentClassificationResult>> {
    this.classifyCalls.push(input);
    const data = this.onClassifyIntent
      ? await this.onClassifyIntent(input)
      : {
          intent: "capture" as const,
          confidence: 0.9,
          reason: "default quiet capture"
        };
    return {
      data,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: "fake-fast" }
    };
  }

  async digestCapture(
    input: DigestCaptureInput
  ): Promise<ModelResponse<DigestCaptureResult>> {
    this.digestCalls.push(input);
    const data = this.onDigestCapture
      ? await this.onDigestCapture(input)
      : {
          title: input.links[0]?.title ?? (input.annotations[0]?.slice(0, 32) || "Untitled Capture"),
          summary: `核心摘要：${input.rawText.slice(0, 80)}`,
          keyPoints: input.annotations.length > 0 ? [...input.annotations] : [input.rawText],
          tags: ["capture"]
        };
    return {
      data,
      usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80, model: "fake-main" }
    };
  }

  async replyDirective(
    input: ReplyDirectiveInput
  ): Promise<ModelResponse<ReplyDirectiveResult>> {
    this.replyCalls.push(input);
    const data = this.onReplyDirective
      ? await this.onReplyDirective(input)
      : {
          replyText: `已收到指令：${input.text}`
        };
    return {
      data,
      usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50, model: "fake-main" }
    };
  }
}

export class FakeExternalToolsPort implements ExternalToolsPort {
  readonly fetchedUrls: string[] = [];
  readonly probedBilibiliUrls: string[] = [];
  readonly fetchedSubtitleUrls: string[] = [];
  readonly extractedAudioUrls: string[] = [];
  readonly webSearchQueries: string[] = [];
  readonly extractedKeyframeRequests: Array<{
    url: string;
    options?: { maxFrames?: number; instruction?: string; durationSeconds?: number };
  }> = [];
  onFetchWebPage?: (url: string) => Promise<WebPageContent | undefined>;
  onProbeBilibiliVideo?: (
    url: string
  ) => Promise<BilibiliVideoProbeResult | undefined>;
  onFetchBilibiliSubtitles?: (
    url: string,
    options?: { probe?: BilibiliVideoProbeResult }
  ) => Promise<BilibiliSubtitlesResult | undefined>;
  onExtractBilibiliAudio?: (url: string) => Promise<BilibiliAudioResult | undefined>;
  onWebSearch?: (query: string) => Promise<WebSearchResultItem[]>;
  onExtractBilibiliKeyframes?: (
    url: string,
    options?: { maxFrames?: number; instruction?: string; durationSeconds?: number }
  ) => Promise<ExtractVideoKeyframesResult | undefined>;

  async fetchWebPage(url: string): Promise<WebPageContent | undefined> {
    this.fetchedUrls.push(url);
    if (this.onFetchWebPage) {
      return this.onFetchWebPage(url);
    }
    return undefined;
  }

  get probeBilibiliVideo(): ExternalToolsPort["probeBilibiliVideo"] {
    const handler = this.onProbeBilibiliVideo;
    if (!handler) {
      return undefined;
    }
    return async (url: string): Promise<BilibiliVideoProbeResult | undefined> => {
      this.probedBilibiliUrls.push(url);
      return handler(url);
    };
  }

  get fetchBilibiliSubtitles(): ExternalToolsPort["fetchBilibiliSubtitles"] {
    const handler = this.onFetchBilibiliSubtitles;
    if (!handler) {
      return undefined;
    }
    return async (
      url: string,
      options?: { probe?: BilibiliVideoProbeResult }
    ): Promise<BilibiliSubtitlesResult | undefined> => {
      this.fetchedSubtitleUrls.push(url);
      return handler(url, options);
    };
  }

  get extractBilibiliAudio(): ExternalToolsPort["extractBilibiliAudio"] {
    const handler = this.onExtractBilibiliAudio;
    if (!handler) {
      return undefined;
    }
    return async (url: string): Promise<BilibiliAudioResult | undefined> => {
      this.extractedAudioUrls.push(url);
      return handler(url);
    };
  }

  async webSearch(query: string): Promise<WebSearchResultItem[]> {
    this.webSearchQueries.push(query);
    if (this.onWebSearch) {
      return this.onWebSearch(query);
    }
    return [];
  }

  get extractBilibiliKeyframes(): ExternalToolsPort["extractBilibiliKeyframes"] {
    const handler = this.onExtractBilibiliKeyframes;
    if (!handler) {
      return undefined;
    }
    return async (
      url: string,
      options?: { maxFrames?: number; instruction?: string; durationSeconds?: number }
    ): Promise<ExtractVideoKeyframesResult | undefined> => {
      this.extractedKeyframeRequests.push({ url, options });
      return handler(url, options);
    };
  }
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

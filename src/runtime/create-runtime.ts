import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { AttentionGate } from "../attention/attention-gate.js";
import { toChannelReplyTarget } from "../domain/channel-target.js";
import type {
  AttentionGateDecision,
  AttentionGateLogRecord,
  ChannelInboundMessage,
  ChannelTarget,
  DailyTokenSpendSummary,
  KokoroRuntime,
  KokoroRuntimeOptions,
  TaskKind,
  TaskOutcomeInput,
  TaskRecord,
  TaskStatus,
  TaskStepRecord,
  WebConsoleOptions,
  WebServerAddress
} from "../domain/types.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type { ExternalToolsPort } from "../ports/external-tools.js";
import type { ModelGateway } from "../ports/model-gateway.js";
import { DirectiveHandler } from "../directives/directive-handler.js";
import { DigestService } from "../digest/digest-service.js";
import { BilibiliExtractor } from "../extractors/bilibili-extractor.js";
import { ImageExtractor } from "../extractors/image-extractor.js";
import { QqForwardExtractor } from "../extractors/qq-forward-extractor.js";
import { ExtractorRegistry } from "../extractors/registry.js";
import { WebPageExtractor } from "../extractors/web-page-extractor.js";
import { CaptureDigestor, extractLinksFromMessage } from "../pipeline/capture-digestor.js";
import { InboundAggregator } from "../pipeline/inbound-aggregator.js";
import { IntentRouter } from "../pipeline/intent-router.js";
import { ReminderService } from "../tasks/reminder-service.js";
import { ResearchRunner } from "../tasks/research-runner.js";
import { SoftIntentService } from "../tasks/soft-intent-service.js";
import { resolveTimezoneOffsetMinutes, toLocalTimeParts } from "../time/local-time.js";
import { WorkspaceDatabase } from "../workspace/database.js";
import { KnowledgeIndex } from "../workspace/knowledge-index.js";
import { MarkdownArchive } from "../workspace/markdown-archive.js";
import { ProfileStore } from "../workspace/profile-store.js";
import { KokoroWebServer } from "../web/api-server.js";

export interface KokoroRuntimePorts {
  channel: ChannelPort;
  modelGateway: ModelGateway;
  externalTools: ExternalToolsPort;
  clock: Clock;
}

const DEFAULT_DEBOUNCE_MS = 45_000;

interface PartitionedCaptureBatch {
  appendGroups: Map<string, ChannelInboundMessage[]>;
  newCaptureGroups: ChannelInboundMessage[][];
}

function resolveInBatchRootId(
  message: ChannelInboundMessage,
  candidateById: Map<string, ChannelInboundMessage>
): string {
  let current = message;
  const visited = new Set<string>([current.messageId]);
  while (current.replyToMessageId) {
    const parent = candidateById.get(current.replyToMessageId);
    if (!parent || visited.has(parent.messageId)) {
      break;
    }
    visited.add(parent.messageId);
    current = parent;
  }
  return current.messageId;
}

async function partitionCaptureBatch(
  messages: ChannelInboundMessage[],
  db: WorkspaceDatabase,
  deps: {
    modelGateway: ModelGateway;
    clock: Clock;
    isStopped: () => boolean;
  }
): Promise<PartitionedCaptureBatch> {
  const newCaptureCandidates: ChannelInboundMessage[] = [];
  const appendGroups = new Map<string, ChannelInboundMessage[]>();
  const batchMsgTarget = new Map<string, string>();
  let firstMessageTargetCaptureId: string | undefined;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    let targetCaptureId: string | undefined;

    if (msg.replyToMessageId) {
      targetCaptureId =
        batchMsgTarget.get(msg.replyToMessageId) ??
        db.findCaptureIdBySourceMessage(msg.channelId, msg.replyToMessageId);
    } else if (i > 0 && firstMessageTargetCaptureId) {
      targetCaptureId = firstMessageTargetCaptureId;
    }

    if (targetCaptureId) {
      if (i === 0) {
        firstMessageTargetCaptureId = targetCaptureId;
      }
      batchMsgTarget.set(msg.messageId, targetCaptureId);
      const group = appendGroups.get(targetCaptureId) ?? [];
      group.push(msg);
      appendGroups.set(targetCaptureId, group);
    } else {
      newCaptureCandidates.push(msg);
    }
  }

  if (newCaptureCandidates.length === 0) {
    return { appendGroups, newCaptureGroups: [] };
  }

  const candidateById = new Map(
    newCaptureCandidates.map((msg) => [msg.messageId, msg])
  );
  const distinctRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const msg of newCaptureCandidates) {
    const rootId = resolveInBatchRootId(msg, candidateById);
    if (!seenRoots.has(rootId)) {
      seenRoots.add(rootId);
      distinctRoots.push(rootId);
    }
  }

  if (
    distinctRoots.length < 2 ||
    !deps.modelGateway.groupBurstMessages ||
    deps.isStopped()
  ) {
    return { appendGroups, newCaptureGroups: [newCaptureCandidates] };
  }

  try {
    const response = await deps.modelGateway.groupBurstMessages({
      messages: newCaptureCandidates.map((msg) => ({
        messageId: msg.messageId,
        text: msg.text,
        hasLinks: extractLinksFromMessage(msg).length > 0,
        hasAttachments: (msg.attachments?.length ?? 0) > 0,
        timestampMs: msg.timestampMs
      }))
    });
    if (deps.isStopped()) {
      return { appendGroups, newCaptureGroups: [] };
    }
    db.recordUsage(
      "groupBurstMessages",
      response.usage,
      deps.clock.now().getTime()
    );

    const rootToGroupIdx = new Map<string, number>();
    // First honor root message assignments so quote-reply children cannot override their parent's group.
    for (let gIdx = 0; gIdx < response.data.groups.length; gIdx++) {
      for (const rawId of response.data.groups[gIdx].messageIds) {
        if (seenRoots.has(rawId) && !rootToGroupIdx.has(rawId)) {
          rootToGroupIdx.set(rawId, gIdx);
        }
      }
    }
    for (let gIdx = 0; gIdx < response.data.groups.length; gIdx++) {
      for (const rawId of response.data.groups[gIdx].messageIds) {
        const msg = candidateById.get(rawId);
        if (!msg) {
          continue;
        }
        const rootId = resolveInBatchRootId(msg, candidateById);
        if (!rootToGroupIdx.has(rootId)) {
          rootToGroupIdx.set(rootId, gIdx);
        }
      }
    }

    if (rootToGroupIdx.size === 0) {
      return { appendGroups, newCaptureGroups: [newCaptureCandidates] };
    }

    const fallbackGroupIdx = response.data.groups.length;
    const buckets = new Map<number, ChannelInboundMessage[]>();
    for (const msg of newCaptureCandidates) {
      const rootId = resolveInBatchRootId(msg, candidateById);
      const bucketIdx = rootToGroupIdx.get(rootId) ?? fallbackGroupIdx;
      const bucket = buckets.get(bucketIdx) ?? [];
      bucket.push(msg);
      buckets.set(bucketIdx, bucket);
    }

    return {
      appendGroups,
      newCaptureGroups: [...buckets.values()].filter((g) => g.length > 0)
    };
  } catch {
    return { appendGroups, newCaptureGroups: [newCaptureCandidates] };
  }
}

export function createKokoroRuntime(
  ports: KokoroRuntimePorts,
  options: KokoroRuntimeOptions
): KokoroRuntime {
  const dataDir = options.dataDir ?? path.join(process.cwd(), "data");
  const sqlitePath = options.sqlitePath ?? path.join(dataDir, "kokoro.db");
  const workspaceDir = options.workspaceDir ?? dataDir;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  if (!Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new RangeError(`Invalid debounceMs: ${debounceMs}`);
  }
  if (
    options.researchMaxSteps !== undefined &&
    (!Number.isFinite(options.researchMaxSteps) || options.researchMaxSteps < 1)
  ) {
    throw new RangeError(`Invalid researchMaxSteps: ${options.researchMaxSteps}`);
  }
  if (
    options.researchRepeatFailureLimit !== undefined &&
    (!Number.isFinite(options.researchRepeatFailureLimit) ||
      options.researchRepeatFailureLimit < 1)
  ) {
    throw new RangeError(
      `Invalid researchRepeatFailureLimit: ${options.researchRepeatFailureLimit}`
    );
  }
  if (
    options.dailyTokenBudget !== undefined &&
    (!Number.isFinite(options.dailyTokenBudget) || options.dailyTokenBudget < 0)
  ) {
    throw new RangeError(`Invalid dailyTokenBudget: ${options.dailyTokenBudget}`);
  }
  if (
    options.softIntentDecayMs !== undefined &&
    (!Number.isFinite(options.softIntentDecayMs) || options.softIntentDecayMs < 0)
  ) {
    throw new RangeError(`Invalid softIntentDecayMs: ${options.softIntentDecayMs}`);
  }
  if (
    options.web?.port !== undefined &&
    (!Number.isInteger(options.web.port) ||
      options.web.port < 0 ||
      options.web.port > 65535)
  ) {
    throw new RangeError(`Invalid web.port: ${options.web.port}`);
  }
  const ownerSet = new Set(options.ownerIds);
  const timezoneOffsetMinutes = resolveTimezoneOffsetMinutes(
    ports.clock,
    options.timezoneOffsetMinutes
  );

  const db = new WorkspaceDatabase(sqlitePath);
  const archive = new MarkdownArchive(workspaceDir);
  const profileStore = new ProfileStore(workspaceDir, ports.clock);
  const knowledgeIndex = new KnowledgeIndex({ db, clock: ports.clock });
  const intentRouter = new IntentRouter({
    modelGateway: ports.modelGateway,
    db,
    clock: ports.clock,
    directiveConfidenceThreshold: options.directiveConfidenceThreshold,
    timezoneOffsetMinutes
  });
  const extractorRegistry = new ExtractorRegistry([
    new QqForwardExtractor(),
    new BilibiliExtractor(),
    new ImageExtractor(),
    new WebPageExtractor(),
    ...(options.customExtractors ?? [])
  ]);
  const digestor = new CaptureDigestor({
    db,
    archive,
    profileStore,
    knowledgeIndex,
    modelGateway: ports.modelGateway,
    externalTools: ports.externalTools,
    clock: ports.clock,
    channel: ports.channel,
    extractorRegistry,
    maxForwardDepth: options.maxForwardDepth
  });
  const digestService = new DigestService({
    db,
    channel: ports.channel,
    clock: ports.clock
  });
  const attentionGate = new AttentionGate({
    db,
    profileStore,
    channel: ports.channel,
    modelGateway: ports.modelGateway,
    clock: ports.clock,
    timezoneOffsetMinutes
  });
  const webServer = new KokoroWebServer({
    db,
    archive,
    profileStore,
    knowledgeIndex,
    clock: ports.clock,
    timezoneOffsetMinutes
  });

  const activeTasks = new Set<Promise<void>>();
  let catchUpChain: Promise<void> = Promise.resolve();
  let inFlightPrep: Promise<void> | undefined;
  const digestByCaptureId = new Map<string, Promise<void>>();
  let started = false;
  let stopped = false;

  function trackTask(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      activeTasks.delete(tracked);
    });
    activeTasks.add(tracked);
    return tracked;
  }

  const reminderService = new ReminderService({
    db,
    attentionGate,
    modelGateway: ports.modelGateway,
    clock: ports.clock,
    timezoneOffsetMinutes,
    trackTask
  });

  const softIntentService = new SoftIntentService({
    db,
    clock: ports.clock,
    decayMs: options.softIntentDecayMs
  });

  const researchRunner = new ResearchRunner({
    db,
    archive,
    profileStore,
    attentionGate,
    channel: ports.channel,
    modelGateway: ports.modelGateway,
    externalTools: ports.externalTools,
    clock: ports.clock,
    timezoneOffsetMinutes,
    maxSteps: options.researchMaxSteps,
    repeatFailureLimit: options.researchRepeatFailureLimit,
    dailyTokenBudget: options.dailyTokenBudget,
    trackTask,
    isStopped: () => stopped
  });

  const directiveHandler = new DirectiveHandler({
    db,
    archive,
    profileStore,
    knowledgeIndex,
    captureDigestor: digestor,
    researchRunner,
    channel: ports.channel,
    modelGateway: ports.modelGateway,
    clock: ports.clock,
    isStopped: () => stopped
  });

  function resolveDefaultOwnerTarget(): ChannelTarget {
    const latest = db.getLatestOwnerTarget(options.ownerIds);
    if (latest) {
      return latest;
    }
    const primaryOwner = options.ownerIds[0] ?? "owner";
    const resolvedChannelId =
      options.defaultChannelId?.trim() ||
      ports.channel.channelId?.trim() ||
      "default";
    return {
      channelId: resolvedChannelId,
      conversationType: "private",
      conversationId: `private:${primaryOwner}`,
      recipientId: primaryOwner
    };
  }

  async function handleDirective(
    sourceMessage: ChannelInboundMessage,
    directiveText: string
  ): Promise<void> {
    if (stopped) {
      return;
    }

    const replyTarget = toChannelReplyTarget(sourceMessage);
    const reminderResult = await reminderService.tryHandleReminderDirective(
      sourceMessage,
      directiveText,
      replyTarget
    );
    if (stopped) {
      return;
    }
    if (reminderResult.handled && reminderResult.replyText) {
      await ports.channel.sendText(replyTarget, reminderResult.replyText);
      return;
    }

    await directiveHandler.handle(sourceMessage, directiveText);
  }

  async function runOfflineCatchUp(): Promise<void> {
    if (stopped || !ports.channel.fetchPrivateHistory) {
      return;
    }

    const collected: ChannelInboundMessage[] = [];
    for (const ownerId of options.ownerIds) {
      if (stopped) {
        return;
      }
      try {
        const history = await ports.channel.fetchPrivateHistory(ownerId);
        collected.push(...history);
      } catch (err) {
        console.error(
          `[kokoro] Failed to fetch private history for owner ${ownerId}:`,
          err
        );
      }
    }

    collected.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) {
        return a.timestampMs - b.timestampMs;
      }
      return a.messageId.localeCompare(b.messageId);
    });

    for (const message of collected) {
      if (stopped) {
        return;
      }
      await handleInbound(message);
    }

    if (!stopped && collected.length > 0) {
      aggregator.flushExpired(ports.clock.now().getTime());
    }
  }

  function scheduleOfflineCatchUp(): Promise<void> {
    const next = catchUpChain
      .then(() => runOfflineCatchUp())
      .catch((err) => {
        console.error("[kokoro] Failed during offline catch-up:", err);
      });
    catchUpChain = next;
    return trackTask(next);
  }

  function enqueueCaptureDigest(captureId: string): Promise<void> {
    const prev = digestByCaptureId.get(captureId);
    const run = prev
      ? prev.then(() => digestor.digestCapture(captureId))
      : digestor.digestCapture(captureId);
    const next = run.then(() => undefined);
    digestByCaptureId.set(captureId, next);
    return next.finally(() => {
      if (digestByCaptureId.get(captureId) === next) {
        digestByCaptureId.delete(captureId);
      }
    });
  }

  async function prepareFlushBatch(
    messages: ChannelInboundMessage[]
  ): Promise<string[]> {
    if (stopped || messages.length === 0) {
      return [];
    }

    const batchQuotesExistingCapture = messages.some(
      (m) =>
        m.replyToMessageId &&
        db.findCaptureIdBySourceMessage(m.channelId, m.replyToMessageId) !== undefined
    );

    if (!batchQuotesExistingCapture) {
      const intent = await intentRouter.classifyBatch(messages);
      if (stopped) {
        return [];
      }
      if (intent === "directive") {
        const combinedText = messages
          .map((m) => m.text.trim())
          .filter(Boolean)
          .join("\n");
        db.updateMessagesClassification(
          messages[0].channelId,
          messages.map((m) => m.messageId),
          "directive"
        );
        await handleDirective(messages[messages.length - 1], combinedText);
        return [];
      }
    }

    const { appendGroups, newCaptureGroups } = await partitionCaptureBatch(
      messages,
      db,
      {
        modelGateway: ports.modelGateway,
        clock: ports.clock,
        isStopped: () => stopped
      }
    );
    if (stopped) {
      return [];
    }
    const ids = new Set<string>();

    for (const [captureId, groupedMessages] of appendGroups.entries()) {
      digestor.appendMessagesToCapture(captureId, groupedMessages);
      ids.add(captureId);
    }

    for (const groupMessages of newCaptureGroups) {
      if (groupMessages.length > 0) {
        const capture = digestor.createCaptureSync(groupMessages);
        ids.add(capture.id);
      }
    }

    return [...ids];
  }

  const aggregator = new InboundAggregator({
    clock: ports.clock,
    debounceMs,
    trackTask: (task) => {
      trackTask(task);
    },
    onFlush: async (messages) => {
      const previousPrep = inFlightPrep;
      const prepPromise = (
        previousPrep
          ? previousPrep.then(() => prepareFlushBatch(messages))
          : prepareFlushBatch(messages)
      );
      const settledPrep = prepPromise.then(
        () => undefined,
        () => undefined
      );
      inFlightPrep = settledPrep;
      let captureIdsToDigest: string[];
      try {
        captureIdsToDigest = await prepPromise;
      } finally {
        if (inFlightPrep === settledPrep) {
          inFlightPrep = undefined;
        }
      }

      if (stopped || captureIdsToDigest.length === 0) {
        return;
      }

      await Promise.all(captureIdsToDigest.map((id) => enqueueCaptureDigest(id)));
    }
  });

  async function handleInbound(message: ChannelInboundMessage): Promise<void> {
    if (stopped) {
      return;
    }

    if (
      message.conversationType !== "private" ||
      !ownerSet.has(message.senderId)
    ) {
      return;
    }

    if (
      db.hasInboundMessage(message.channelId, message.messageId) ||
      aggregator.hasPendingMessage(message.channelId, message.messageId)
    ) {
      return;
    }

    const nowMs = ports.clock.now().getTime();
    const action = intentRouter.detectImmediateAction(message);

    if (action.kind === "immediate_directive") {
      db.recordInboundMessage(message, "directive", nowMs);
      await handleDirective(message, action.text);
      return;
    }

    if (action.kind === "digest_pull") {
      db.recordInboundMessage(message, "digest_pull", nowMs);
      await digestService.pullDigest(toChannelReplyTarget(message));
      return;
    }

    if (action.kind === "soft_intent") {
      db.recordInboundMessage(message, "soft_intent", nowMs);
      softIntentService.recordSoftIntent(
        message,
        action.topic,
        toChannelReplyTarget(message)
      );
      return;
    }

    db.recordInboundMessage(message, "pending", nowMs);
    aggregator.enqueue(message);
  }

  return {
    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;
      profileStore.ensureInitialized();
      knowledgeIndex.syncMissingVectors();
      let starting = true;
      let connectedHookFiredDuringStart = false;

      await ports.channel.start(
        (message) => trackTask(handleInbound(message)),
        {
          onConnected: () => {
            if (starting) {
              connectedHookFiredDuringStart = true;
            }
            return scheduleOfflineCatchUp();
          }
        }
      );
      starting = false;
      reminderService.restorePendingReminders();
      softIntentService.restoreAndSweepSoftIntents();

      if (!connectedHookFiredDuringStart) {
        await scheduleOfflineCatchUp();
      }

      for (const pendingCapture of db.listInProgressCaptures()) {
        trackTask(
          digestor
            .digestCapture(pendingCapture.id)
            .then(() => undefined)
            .catch((err) => {
              console.error("[kokoro] Failed to resume pending capture:", err);
            })
        );
      }

      if (options.web?.enabled) {
        await webServer.start({
          host: options.web.host,
          port: options.web.port
        });
      }
    },

    async whenIdle(): Promise<void> {
      while (activeTasks.size > 0) {
        await Promise.all([...activeTasks]);
      }
    },

    submitTaskOutcome(
      input: TaskOutcomeInput
    ): Promise<AttentionGateDecision> {
      if (stopped) {
        return Promise.reject(new Error("KokoroRuntime has been stopped"));
      }
      const target = input.target ?? resolveDefaultOwnerTarget();
      const decisionPromise = attentionGate.submit({
        ...input,
        target
      });
      trackTask(
        decisionPromise.then(
          () => undefined,
          () => undefined
        )
      );
      return decisionPromise;
    },

    listAttentionGateLogs(limit?: number): AttentionGateLogRecord[] {
      return db.listAttentionGateLogs(limit);
    },

    listTasks(filter?: {
      kind?: TaskKind;
      status?: TaskStatus;
      limit?: number;
    }): TaskRecord[] {
      return db.listTasks(filter);
    },

    listTaskSteps(taskId: string): TaskStepRecord[] {
      return db.listTaskSteps(taskId);
    },

    getDailyTokenSpend(dayKey?: string): DailyTokenSpendSummary {
      const resolvedDayKey =
        dayKey?.trim() ||
        toLocalTimeParts(ports.clock.now().getTime(), timezoneOffsetMinutes).dayKey;
      return db.getDailyTokenSpend(resolvedDayKey, timezoneOffsetMinutes);
    },

    getWebAddress(): WebServerAddress | undefined {
      return webServer.getAddress();
    },

    startWebServer(
      overrideOptions?: Omit<WebConsoleOptions, "enabled">
    ): Promise<WebServerAddress> {
      if (stopped) {
        return Promise.reject(new Error("KokoroRuntime has been stopped"));
      }
      return webServer.start({
        host: overrideOptions?.host ?? options.web?.host,
        port: overrideOptions?.port ?? options.web?.port
      });
    },

    handleWebRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
      return webServer.handleRequest(req, res);
    },

    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      aggregator.dispose();
      reminderService.dispose();
      softIntentService.dispose();
      attentionGate.markStopped();
      digestor.markStopped();
      await webServer.stop();
      await ports.channel.stop();
      while (activeTasks.size > 0) {
        await Promise.all([...activeTasks]);
      }
      db.close();
    }
  };
}

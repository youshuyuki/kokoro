import path from "node:path";
import type {
  ChannelInboundMessage,
  ChannelTarget,
  KokoroRuntime,
  KokoroRuntimeOptions
} from "../domain/types.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type { ExternalToolsPort } from "../ports/external-tools.js";
import type { ModelGateway } from "../ports/model-gateway.js";
import { DigestService } from "../digest/digest-service.js";
import { CaptureDigestor } from "../pipeline/capture-digestor.js";
import { InboundAggregator } from "../pipeline/inbound-aggregator.js";
import { IntentRouter } from "../pipeline/intent-router.js";
import { WorkspaceDatabase } from "../workspace/database.js";
import { KnowledgeIndex } from "../workspace/knowledge-index.js";
import { MarkdownArchive } from "../workspace/markdown-archive.js";
import {
  formatProfileContext,
  ProfileStore
} from "../workspace/profile-store.js";

export interface KokoroRuntimePorts {
  channel: ChannelPort;
  modelGateway: ModelGateway;
  externalTools: ExternalToolsPort;
  clock: Clock;
}

const DEFAULT_DEBOUNCE_MS = 45_000;

interface PartitionedCaptureBatch {
  appendGroups: Map<string, ChannelInboundMessage[]>;
  newCaptureMessages: ChannelInboundMessage[];
}

function partitionCaptureBatch(
  messages: ChannelInboundMessage[],
  db: WorkspaceDatabase
): PartitionedCaptureBatch {
  const newCaptureMessages: ChannelInboundMessage[] = [];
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
      newCaptureMessages.push(msg);
    }
  }

  return { appendGroups, newCaptureMessages };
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
  const ownerSet = new Set(options.ownerIds);

  const db = new WorkspaceDatabase(sqlitePath);
  const archive = new MarkdownArchive(workspaceDir);
  const profileStore = new ProfileStore(workspaceDir, ports.clock);
  const knowledgeIndex = new KnowledgeIndex({ db, clock: ports.clock });
  const intentRouter = new IntentRouter({
    modelGateway: ports.modelGateway,
    db,
    clock: ports.clock,
    directiveConfidenceThreshold: options.directiveConfidenceThreshold
  });
  const digestor = new CaptureDigestor({
    db,
    archive,
    profileStore,
    knowledgeIndex,
    modelGateway: ports.modelGateway,
    externalTools: ports.externalTools,
    clock: ports.clock
  });
  const digestService = new DigestService({
    db,
    channel: ports.channel,
    clock: ports.clock
  });

  const activeTasks = new Set<Promise<void>>();
  let started = false;
  let stopped = false;

  function toReplyTarget(message: ChannelInboundMessage): ChannelTarget {
    return {
      channelId: message.channelId,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      recipientId: message.senderId
    };
  }

  async function handleDirective(
    sourceMessage: ChannelInboundMessage,
    directiveText: string
  ): Promise<void> {
    if (stopped) {
      return;
    }

    const profileEditResult = profileStore.applyDirectiveEdit(directiveText);
    if (profileEditResult.matched && profileEditResult.replyText) {
      await ports.channel.sendText(
        toReplyTarget(sourceMessage),
        profileEditResult.replyText
      );
      return;
    }

    const profileContext = formatProfileContext(profileStore.load());
    const archiveHints = knowledgeIndex.formatArchiveHints(directiveText, 5);
    const response = await ports.modelGateway.replyDirective({
      text: directiveText,
      channelId: sourceMessage.channelId,
      conversationId: sourceMessage.conversationId,
      archiveHints: archiveHints.length > 0 ? archiveHints : undefined,
      profileContext
    });
    if (stopped) {
      return;
    }
    db.recordUsage("replyDirective", response.usage, ports.clock.now().getTime());
    await ports.channel.sendText(toReplyTarget(sourceMessage), response.data.replyText);
  }

  function trackTask(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      activeTasks.delete(tracked);
    });
    activeTasks.add(tracked);
    return tracked;
  }

  const aggregator = new InboundAggregator({
    clock: ports.clock,
    debounceMs,
    trackTask: (task) => {
      trackTask(task);
    },
    onFlush: async (messages) => {
      if (stopped || messages.length === 0) {
        return;
      }

      const batchQuotesExistingCapture = messages.some(
        (m) =>
          m.replyToMessageId &&
          db.findCaptureIdBySourceMessage(m.channelId, m.replyToMessageId) !== undefined
      );

      if (!batchQuotesExistingCapture) {
        const intent = await intentRouter.classifyBatch(messages);
        if (stopped) {
          return;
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
          return;
        }
      }

      const { appendGroups, newCaptureMessages } = partitionCaptureBatch(messages, db);
      const captureIdsToDigest = new Set<string>();

      for (const [captureId, groupedMessages] of appendGroups.entries()) {
        digestor.appendMessagesToCapture(captureId, groupedMessages);
        captureIdsToDigest.add(captureId);
      }

      if (newCaptureMessages.length > 0) {
        const capture = digestor.createCaptureSync(newCaptureMessages);
        captureIdsToDigest.add(capture.id);
      }

      for (const captureId of captureIdsToDigest) {
        await digestor.digestCapture(captureId);
      }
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
      await digestService.pullDigest(toReplyTarget(message));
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
      await ports.channel.start((message) => trackTask(handleInbound(message)));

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
    },

    async whenIdle(): Promise<void> {
      while (activeTasks.size > 0) {
        await Promise.all([...activeTasks]);
      }
    },

    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      aggregator.dispose();
      digestor.markStopped();
      await ports.channel.stop();
      while (activeTasks.size > 0) {
        await Promise.all([...activeTasks]);
      }
      db.close();
    }
  };
}

import type { ChannelInboundMessage } from "../domain/types.js";
import type { Clock } from "../ports/clock.js";

export type BatchFlushHandler = (messages: ChannelInboundMessage[]) => Promise<void>;

interface PendingBatch {
  conversationKey: string;
  messages: ChannelInboundMessage[];
  timerId: unknown;
}

export class InboundAggregator {
  private readonly clock: Clock;
  private readonly debounceMs: number;
  private readonly onFlush: BatchFlushHandler;
  private readonly trackTask: (task: Promise<void>) => void;
  private readonly pendingByConversation = new Map<string, PendingBatch>();

  constructor(deps: {
    clock: Clock;
    debounceMs: number;
    onFlush: BatchFlushHandler;
    trackTask: (task: Promise<void>) => void;
  }) {
    this.clock = deps.clock;
    this.debounceMs = deps.debounceMs;
    this.onFlush = deps.onFlush;
    this.trackTask = deps.trackTask;
  }

  enqueue(message: ChannelInboundMessage): void {
    const conversationKey = `${message.channelId}::${message.conversationId}`;
    const existing = this.pendingByConversation.get(conversationKey);

    if (existing) {
      this.clock.clearTimeout(existing.timerId);
      existing.messages.push(message);
      existing.timerId = this.clock.setTimeout(() => {
        this.flushConversation(conversationKey);
      }, this.debounceMs);
      return;
    }

    const batch: PendingBatch = {
      conversationKey,
      messages: [message],
      timerId: this.clock.setTimeout(() => {
        this.flushConversation(conversationKey);
      }, this.debounceMs)
    };
    this.pendingByConversation.set(conversationKey, batch);
  }

  hasPendingMessage(channelId: string, messageId: string): boolean {
    for (const batch of this.pendingByConversation.values()) {
      if (
        batch.messages.some(
          (m) => m.channelId === channelId && m.messageId === messageId
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private flushConversation(conversationKey: string): void {
    const batch = this.pendingByConversation.get(conversationKey);
    if (!batch) {
      return;
    }
    this.pendingByConversation.delete(conversationKey);
    const task = this.onFlush(batch.messages).catch((err) => {
      // Keep timer callback safe; errors are logged or handled inside flush handler.
      console.error("[kokoro] Failed to flush capture batch:", err);
    });
    this.trackTask(task);
  }

  dispose(): void {
    for (const batch of this.pendingByConversation.values()) {
      this.clock.clearTimeout(batch.timerId);
    }
    this.pendingByConversation.clear();
  }
}

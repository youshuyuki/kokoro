import { randomUUID } from "node:crypto";
import type {
  ChannelInboundMessage,
  ChannelTarget,
  TaskRecord
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { WorkspaceDatabase } from "../workspace/database.js";

export const DEFAULT_SOFT_INTENT_DECAY_MS = 7 * 24 * 60 * 60 * 1000;

const SOFT_INTENT_REGEX =
  /^(?:回头|等回头|改天|以后|等以后|哪天|有空|有时间|等有空|抽空|找机会|找时间)(?:\s*(?:有空|有时间|找机会|找时间|再|去|顺便))*\s*(?:看看|看下|看一下|研究一下|研究下|研究|了解一下|了解下|了解|学学|学一下|试试|试一下|折腾下|折腾一下|翻翻|查查|调研下|调研一下)[：:\s]*(.+)$/;

export interface ParsedSoftIntent {
  topic: string;
}

export function parseSoftIntent(rawText: string): ParsedSoftIntent | undefined {
  const trimmed = rawText.trim();
  if (!trimmed || /^[?？/]/.test(trimmed)) {
    return undefined;
  }
  const match = trimmed.match(SOFT_INTENT_REGEX);
  if (!match) {
    return undefined;
  }
  const topic = match[1].replace(/[。.!！~～\s]+$/, "").trim();
  if (!topic) {
    return undefined;
  }
  return { topic };
}

export class SoftIntentService {
  private readonly db: WorkspaceDatabase;
  private readonly clock: Clock;
  private readonly decayMs: number;
  private readonly scheduledTimers = new Map<string, unknown>();
  private stopped = false;

  constructor(deps: {
    db: WorkspaceDatabase;
    clock: Clock;
    decayMs?: number;
  }) {
    this.db = deps.db;
    this.clock = deps.clock;
    this.decayMs = deps.decayMs ?? DEFAULT_SOFT_INTENT_DECAY_MS;
  }

  recordSoftIntent(
    sourceMessage: ChannelInboundMessage,
    topic: string,
    target: ChannelTarget
  ): TaskRecord {
    const nowMs = this.clock.now().getTime();
    const triggerAtMs = nowMs + this.decayMs;
    const taskId = `task_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const title = topic.length <= 48 ? topic : `${topic.slice(0, 45)}...`;

    const task = this.db.createTask({
      id: taskId,
      kind: "soft_intent",
      status: "scheduled",
      title,
      payloadText: topic,
      sourceMessageId: sourceMessage.messageId,
      triggerAtMs,
      target,
      metadata: {
        topic,
        rawText: sourceMessage.text,
        decayMs: this.decayMs
      },
      createdAtMs: nowMs
    });

    this.scheduleDecayTimer(task);
    return task;
  }

  restoreAndSweepSoftIntents(): number {
    if (this.stopped) {
      return 0;
    }
    const decayedCount = this.sweepExpiredSoftIntents();
    const remaining = this.db.listScheduledSoftIntents();
    for (const task of remaining) {
      this.scheduleDecayTimer(task);
    }
    return decayedCount;
  }

  sweepExpiredSoftIntents(): number {
    if (this.stopped) {
      return 0;
    }
    const nowMs = this.clock.now().getTime();
    const pending = this.db.listScheduledSoftIntents();
    let decayed = 0;
    for (const task of pending) {
      if ((task.triggerAtMs ?? nowMs) <= nowMs) {
        const timerId = this.scheduledTimers.get(task.id);
        if (timerId !== undefined) {
          this.clock.clearTimeout(timerId);
          this.scheduledTimers.delete(task.id);
        }
        if (this.db.markSoftIntentDecayedIfDue(task.id, nowMs)) {
          decayed += 1;
        }
      }
    }
    return decayed;
  }

  refreshSoftIntentDecay(taskId: string): TaskRecord | undefined {
    if (this.stopped) {
      return undefined;
    }
    const existingTimer = this.scheduledTimers.get(taskId);
    if (existingTimer !== undefined) {
      this.clock.clearTimeout(existingTimer);
      this.scheduledTimers.delete(taskId);
    }
    const nowMs = this.clock.now().getTime();
    const nextTriggerAtMs = nowMs + this.decayMs;
    const updated = this.db.refreshSoftIntentTrigger(taskId, nextTriggerAtMs, nowMs);
    if (updated && updated.status === "scheduled") {
      this.scheduleDecayTimer(updated);
    }
    return updated;
  }

  private scheduleDecayTimer(task: TaskRecord): void {
    if (this.stopped || this.scheduledTimers.has(task.id)) {
      return;
    }
    const nowMs = this.clock.now().getTime();
    const triggerAtMs = task.triggerAtMs ?? nowMs + this.decayMs;
    const delayMs = Math.max(0, triggerAtMs - nowMs);

    const timerId = this.clock.setTimeout(() => {
      this.scheduledTimers.delete(task.id);
      if (this.stopped) {
        return;
      }
      this.db.markSoftIntentDecayedIfDue(task.id, this.clock.now().getTime());
    }, delayMs);

    this.scheduledTimers.set(task.id, timerId);
  }

  dispose(): void {
    this.stopped = true;
    for (const timerId of this.scheduledTimers.values()) {
      this.clock.clearTimeout(timerId);
    }
    this.scheduledTimers.clear();
  }
}

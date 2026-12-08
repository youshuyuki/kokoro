import { randomUUID } from "node:crypto";
import type { AttentionGate } from "../attention/attention-gate.js";
import type {
  ChannelInboundMessage,
  ChannelTarget,
  TaskRecord
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { ModelGateway } from "../ports/model-gateway.js";
import { formatLocalDateTime } from "../time/local-time.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import {
  hasReminderDirectiveCue,
  parseNaturalReminder
} from "./reminder-parser.js";

export interface HandleReminderDirectiveResult {
  handled: boolean;
  task?: TaskRecord;
  replyText?: string;
}

export class ReminderService {
  private readonly db: WorkspaceDatabase;
  private readonly attentionGate: AttentionGate;
  private readonly modelGateway: ModelGateway;
  private readonly clock: Clock;
  private readonly timezoneOffsetMinutes: number;
  private readonly trackTask: (task: Promise<void>) => Promise<void>;
  private readonly scheduledTimers = new Map<string, unknown>();
  private readonly inFlightTasks = new Set<string>();
  private stopped = false;

  constructor(deps: {
    db: WorkspaceDatabase;
    attentionGate: AttentionGate;
    modelGateway: ModelGateway;
    clock: Clock;
    timezoneOffsetMinutes: number;
    trackTask: (task: Promise<void>) => Promise<void>;
  }) {
    this.db = deps.db;
    this.attentionGate = deps.attentionGate;
    this.modelGateway = deps.modelGateway;
    this.clock = deps.clock;
    this.timezoneOffsetMinutes = deps.timezoneOffsetMinutes;
    this.trackTask = deps.trackTask;
  }

  async tryHandleReminderDirective(
    sourceMessage: ChannelInboundMessage,
    directiveText: string,
    target: ChannelTarget
  ): Promise<HandleReminderDirectiveResult> {
    const nowMs = this.clock.now().getTime();
    let parsed = parseNaturalReminder(
      directiveText,
      nowMs,
      this.timezoneOffsetMinutes
    );

    if (
      this.modelGateway.parseReminder &&
      (parsed !== undefined || hasReminderDirectiveCue(directiveText))
    ) {
      try {
        const response = await this.modelGateway.parseReminder({
          text: directiveText,
          nowMs,
          timezoneOffsetMinutes: this.timezoneOffsetMinutes,
          localNowText: formatLocalDateTime(nowMs, this.timezoneOffsetMinutes)
        });
        this.db.recordUsage(
          "parseReminder",
          response.usage,
          this.clock.now().getTime()
        );
        if (!response.data.isReminder) {
          return { handled: false };
        }
        if (
          response.data.triggerAtMs !== undefined &&
          Number.isFinite(response.data.triggerAtMs)
        ) {
          parsed = {
            triggerAtMs: response.data.triggerAtMs,
            payloadText:
              response.data.reminderText?.trim() ||
              parsed?.payloadText ||
              directiveText.trim()
          };
        }
      } catch {
        // Fall back to deterministic parser result when model parser fails.
      }
    }

    if (!parsed) {
      return { handled: false };
    }

    const createdAtMs = this.clock.now().getTime();
    const taskId = `task_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const task = this.db.createTask({
      id: taskId,
      kind: "explicit_reminder",
      status: "scheduled",
      title: "定时提醒",
      payloadText: parsed.payloadText,
      sourceMessageId: sourceMessage.messageId,
      triggerAtMs: parsed.triggerAtMs,
      target,
      createdAtMs
    });

    this.scheduleTaskTimer(task);

    const formattedTime = formatLocalDateTime(
      parsed.triggerAtMs,
      this.timezoneOffsetMinutes
    );
    return {
      handled: true,
      task,
      replyText: `已创建定时提醒：将在 ${formattedTime} 提醒你「${parsed.payloadText}」。`
    };
  }

  restorePendingReminders(): void {
    if (this.stopped) {
      return;
    }
    const nowMs = this.clock.now().getTime();
    const pending = this.db.listScheduledReminders();
    for (const task of pending) {
      const triggerAtMs = task.triggerAtMs ?? nowMs;
      if (triggerAtMs <= nowMs) {
        this.trackTask(this.triggerReminder(task.id));
      } else {
        this.scheduleTaskTimer(task);
      }
    }
  }

  private scheduleTaskTimer(task: TaskRecord): void {
    if (this.stopped || this.scheduledTimers.has(task.id)) {
      return;
    }
    const nowMs = this.clock.now().getTime();
    const triggerAtMs = task.triggerAtMs ?? nowMs;
    const delayMs = Math.max(0, triggerAtMs - nowMs);

    const timerId = this.clock.setTimeout(() => {
      this.scheduledTimers.delete(task.id);
      this.trackTask(this.triggerReminder(task.id));
    }, delayMs);

    this.scheduledTimers.set(task.id, timerId);
  }

  private async triggerReminder(taskId: string): Promise<void> {
    if (this.stopped || this.inFlightTasks.has(taskId)) {
      return;
    }
    this.inFlightTasks.add(taskId);
    try {
      const task = this.db.getTaskById(taskId);
      if (!task || task.status !== "scheduled") {
        return;
      }

      const messageText = `⏰ 定时提醒：${task.payloadText}`;
      const decision = await this.attentionGate.submit({
        sourceType: "explicit_reminder",
        taskId: task.id,
        target: task.target,
        title: task.title ?? "定时提醒",
        summary: task.payloadText,
        messageText
      });

      if (decision.deliveredNow) {
        this.db.markTaskCompletedIfScheduled(
          task.id,
          this.clock.now().getTime(),
          messageText
        );
      }
    } finally {
      this.inFlightTasks.delete(taskId);
    }
  }

  dispose(): void {
    this.stopped = true;
    for (const timerId of this.scheduledTimers.values()) {
      this.clock.clearTimeout(timerId);
    }
    this.scheduledTimers.clear();
  }
}

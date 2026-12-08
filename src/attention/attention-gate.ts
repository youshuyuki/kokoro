import { randomUUID } from "node:crypto";
import type {
  AttentionGateDecision,
  AttentionSourceType,
  ChannelTarget,
  OwnerProfile
} from "../domain/types.js";
import type { ChannelPort } from "../ports/channel.js";
import type { Clock } from "../ports/clock.js";
import type { ModelGateway } from "../ports/model-gateway.js";
import {
  isWithinQuietHours,
  toLocalTimeParts
} from "../time/local-time.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import {
  formatProfileContext,
  type ProfileStore
} from "../workspace/profile-store.js";

export interface AttentionSubmission {
  sourceType: AttentionSourceType;
  taskId?: string;
  target: ChannelTarget;
  title?: string;
  summary?: string;
  messageText: string;
  highSignal?: boolean;
  requiresOwnerDecision?: boolean;
}

export class AttentionGate {
  private readonly db: WorkspaceDatabase;
  private readonly profileStore: ProfileStore;
  private readonly channel: ChannelPort;
  private readonly modelGateway: ModelGateway;
  private readonly clock: Clock;
  private readonly timezoneOffsetMinutes: number;
  private stopped = false;
  private serialQueue: Promise<void> = Promise.resolve();

  constructor(deps: {
    db: WorkspaceDatabase;
    profileStore: ProfileStore;
    channel: ChannelPort;
    modelGateway: ModelGateway;
    clock: Clock;
    timezoneOffsetMinutes: number;
  }) {
    this.db = deps.db;
    this.profileStore = deps.profileStore;
    this.channel = deps.channel;
    this.modelGateway = deps.modelGateway;
    this.clock = deps.clock;
    this.timezoneOffsetMinutes = deps.timezoneOffsetMinutes;
  }

  markStopped(): void {
    this.stopped = true;
  }

  submit(submission: AttentionSubmission): Promise<AttentionGateDecision> {
    const run = this.serialQueue.then(() => this.evaluateAndDispatch(submission));
    this.serialQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async evaluateUrgency(
    submission: AttentionSubmission,
    profile: OwnerProfile,
    nowMs: number
  ): Promise<{ urgent: boolean; reason: string }> {
    if (this.modelGateway.evaluateAttention) {
      try {
        const response = await this.modelGateway.evaluateAttention({
          sourceType: submission.sourceType,
          taskId: submission.taskId,
          title: submission.title,
          messageText: submission.messageText,
          highSignal: submission.highSignal,
          requiresOwnerDecision: submission.requiresOwnerDecision,
          profileContext: formatProfileContext(profile)
        });
        this.db.recordUsage("evaluateAttention", response.usage, nowMs);
        const urgent = Boolean(response.data.shouldNotify);
        const reason =
          response.data.reason?.trim() ||
          (urgent ? "model_high_signal" : "model_low_urgency");
        return { urgent, reason };
      } catch {
        return {
          urgent: false,
          reason: "low_urgency: attention_evaluation_error"
        };
      }
    }

    if (submission.sourceType === "high_signal_alert") {
      const urgent = submission.highSignal !== false;
      return {
        urgent,
        reason: urgent ? "high_signal_alert" : "low_urgency"
      };
    }

    if (submission.requiresOwnerDecision) {
      return { urgent: true, reason: "requires_owner_decision" };
    }
    if (submission.highSignal) {
      return { urgent: true, reason: "high_signal" };
    }
    return { urgent: false, reason: "low_urgency" };
  }

  private deferToDigest(params: {
    logId: string;
    submission: AttentionSubmission;
    reason: string;
    quietHoursActive: boolean;
    dailyCount: number;
    dailyBudget: number;
    createdAtMs: number;
  }): AttentionGateDecision {
    const deferredId = `def_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const summary =
      params.submission.summary?.trim() || params.submission.messageText.trim();
    const log = this.db.recordAttentionGateDecision({
      logId: params.logId,
      sourceType: params.submission.sourceType,
      taskId: params.submission.taskId,
      decision: "suppressed",
      reason: params.reason,
      quietHoursActive: params.quietHoursActive,
      dailyCount: params.dailyCount,
      dailyBudget: params.dailyBudget,
      createdAtMs: params.createdAtMs,
      deferredNotification: {
        id: deferredId,
        title: params.submission.title,
        summary,
        payloadText: params.submission.messageText
      }
    });
    return {
      log,
      deliveredNow: false,
      deferredNotificationId: deferredId
    };
  }

  private async evaluateAndDispatch(
    submission: AttentionSubmission
  ): Promise<AttentionGateDecision> {
    const nowMs = this.clock.now().getTime();
    const localNow = toLocalTimeParts(nowMs, this.timezoneOffsetMinutes);
    const profile = this.profileStore.load();
    const quietHoursActive = isWithinQuietHours(
      localNow.minuteOfDay,
      profile.quietHours
    );
    const dailyBudget = profile.dailyInterruptBudget;
    const currentDailyCount = this.db.getDailyInterruptCount(localNow.dayKey);
    const logId = `ag_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    if (this.stopped) {
      return this.deferToDigest({
        logId,
        submission,
        reason: "runtime_stopped",
        quietHoursActive,
        dailyCount: currentDailyCount,
        dailyBudget,
        createdAtMs: nowMs
      });
    }

    if (submission.sourceType === "explicit_reminder") {
      await this.channel.sendText(submission.target, submission.messageText);
      const log = this.db.recordAttentionGateDecision({
        logId,
        sourceType: submission.sourceType,
        taskId: submission.taskId,
        decision: "allowed",
        reason: "explicit_reminder_bypass",
        quietHoursActive,
        dailyCount: currentDailyCount,
        dailyBudget,
        createdAtMs: nowMs
      });
      return { log, deliveredNow: true };
    }

    const urgency = await this.evaluateUrgency(submission, profile, nowMs);
    if (!urgency.urgent) {
      const reason = urgency.reason.startsWith("low_urgency")
        ? urgency.reason
        : `low_urgency: ${urgency.reason}`;
      return this.deferToDigest({
        logId,
        submission,
        reason,
        quietHoursActive,
        dailyCount: currentDailyCount,
        dailyBudget,
        createdAtMs: nowMs
      });
    }

    if (quietHoursActive) {
      return this.deferToDigest({
        logId,
        submission,
        reason: `quiet_hours_active (${profile.quietHours.start}-${profile.quietHours.end})`,
        quietHoursActive,
        dailyCount: currentDailyCount,
        dailyBudget,
        createdAtMs: nowMs
      });
    }

    if (currentDailyCount >= dailyBudget) {
      return this.deferToDigest({
        logId,
        submission,
        reason: `daily_budget_exhausted (${currentDailyCount}/${dailyBudget})`,
        quietHoursActive,
        dailyCount: currentDailyCount,
        dailyBudget,
        createdAtMs: nowMs
      });
    }

    await this.channel.sendText(submission.target, submission.messageText);
    const log = this.db.recordAttentionGateDecision({
      logId,
      sourceType: submission.sourceType,
      taskId: submission.taskId,
      decision: "allowed",
      reason: urgency.reason,
      quietHoursActive,
      dailyCount: currentDailyCount + 1,
      dailyBudget,
      createdAtMs: nowMs,
      incrementDayKey: localNow.dayKey
    });
    return { log, deliveredNow: true };
  }
}

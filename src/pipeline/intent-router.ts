import {
  isImmediateHistoryRecallDirective,
  parseDigestItemDirective
} from "../directives/directive-handler.js";
import type { ChannelInboundMessage } from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { ModelGateway } from "../ports/model-gateway.js";
import {
  hasReminderDirectiveCue,
  parseNaturalReminder
} from "../tasks/reminder-parser.js";
import { parseResearchDirective } from "../tasks/research-runner.js";
import { parseSoftIntent } from "../tasks/soft-intent-service.js";
import { resolveTimezoneOffsetMinutes } from "../time/local-time.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import { parseProfileEditDirective } from "../workspace/profile-store.js";
import { extractLinksFromMessage } from "./capture-digestor.js";

export type ImmediateAction =
  | { kind: "immediate_directive"; text: string }
  | { kind: "digest_pull" }
  | { kind: "soft_intent"; topic: string; text: string }
  | { kind: "buffered" };

const IMMEDIATE_DIRECTIVE_PREFIX_REGEX = /^[?？/]/;
const DIGEST_PULL_REGEX =
  /^(?:看看|今天攒了啥|今天收集了啥|看看今天攒了啥|看看攒了啥|拉取\s*digest|看\s*digest|digest)[！!。~～？?]*$/i;
const QUIET_CAPTURE_OVERRIDE_REGEX =
  /(?:先记着别回|先记着[,，\s]*别回|记着别回|记一下别回|先存着|先收着|不用回复?|不要回复|先别回)/;

const DEFAULT_DIRECTIVE_CONFIDENCE_THRESHOLD = 0.85;

export class IntentRouter {
  private readonly modelGateway: ModelGateway;
  private readonly db: WorkspaceDatabase;
  private readonly clock: Clock;
  private readonly directiveConfidenceThreshold: number;
  private readonly timezoneOffsetMinutes: number;

  constructor(deps: {
    modelGateway: ModelGateway;
    db: WorkspaceDatabase;
    clock: Clock;
    directiveConfidenceThreshold?: number;
    timezoneOffsetMinutes?: number;
  }) {
    this.modelGateway = deps.modelGateway;
    this.db = deps.db;
    this.clock = deps.clock;
    this.directiveConfidenceThreshold =
      deps.directiveConfidenceThreshold ?? DEFAULT_DIRECTIVE_CONFIDENCE_THRESHOLD;
    this.timezoneOffsetMinutes = resolveTimezoneOffsetMinutes(
      deps.clock,
      deps.timezoneOffsetMinutes
    );
  }

  detectImmediateAction(message: ChannelInboundMessage): ImmediateAction {
    const trimmed = message.text.trim();
    if (this.hasQuietCaptureOverride(trimmed)) {
      return { kind: "buffered" };
    }
    if (IMMEDIATE_DIRECTIVE_PREFIX_REGEX.test(trimmed)) {
      return { kind: "immediate_directive", text: trimmed };
    }
    if (DIGEST_PULL_REGEX.test(trimmed)) {
      return { kind: "digest_pull" };
    }
    if (parseProfileEditDirective(trimmed) !== undefined) {
      return { kind: "immediate_directive", text: trimmed };
    }
    const nowMs = this.clock.now().getTime();
    if (
      parseNaturalReminder(trimmed, nowMs, this.timezoneOffsetMinutes) !==
        undefined ||
      (this.modelGateway.parseReminder !== undefined &&
        hasReminderDirectiveCue(trimmed))
    ) {
      return { kind: "immediate_directive", text: trimmed };
    }
    if (parseDigestItemDirective(trimmed) !== undefined) {
      return { kind: "immediate_directive", text: trimmed };
    }
    if (
      (message.attachments?.length ?? 0) === 0 &&
      extractLinksFromMessage(message).length === 0 &&
      isImmediateHistoryRecallDirective(trimmed)
    ) {
      return { kind: "immediate_directive", text: trimmed };
    }
    if (
      (message.attachments?.length ?? 0) === 0 &&
      extractLinksFromMessage(message).length === 0 &&
      parseResearchDirective(trimmed) !== undefined
    ) {
      return { kind: "immediate_directive", text: trimmed };
    }
    if (
      (message.attachments?.length ?? 0) === 0 &&
      extractLinksFromMessage(message).length === 0
    ) {
      const softIntent = parseSoftIntent(trimmed);
      if (softIntent) {
        return { kind: "soft_intent", topic: softIntent.topic, text: trimmed };
      }
    }
    return { kind: "buffered" };
  }

  hasQuietCaptureOverride(text: string): boolean {
    return QUIET_CAPTURE_OVERRIDE_REGEX.test(text);
  }

  async classifyBatch(
    messages: ChannelInboundMessage[]
  ): Promise<"capture" | "directive"> {
    const combinedText = messages
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join("\n");

    if (!combinedText || this.hasQuietCaptureOverride(combinedText)) {
      return "capture";
    }

    const hasLinks = messages.some((m) => extractLinksFromMessage(m).length > 0);
    const hasAttachments = messages.some(
      (m) => (m.attachments?.length ?? 0) > 0
    );

    try {
      const response = await this.modelGateway.classifyIntent({
        text: combinedText,
        hasLinks,
        hasAttachments
      });
      this.db.recordUsage(
        "classifyIntent",
        response.usage,
        this.clock.now().getTime()
      );

      const requiredConfidence =
        hasLinks || hasAttachments
          ? Math.max(this.directiveConfidenceThreshold, 0.9)
          : this.directiveConfidenceThreshold;

      if (
        response.data.intent === "directive" &&
        response.data.confidence >= requiredConfidence
      ) {
        return "directive";
      }
      return "capture";
    } catch {
      // Quiet-by-default fail-safe: never drop input or reply unexpectedly on router error.
      return "capture";
    }
  }
}

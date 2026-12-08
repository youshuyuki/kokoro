import type {
  CaptureLink,
  CaptureSourceItem,
  ChannelInboundMessage,
  ExtractionQuality
} from "../domain/types.js";
import type {
  ContentExtractionResult,
  ContentExtractor,
  ExtractorContext
} from "./registry.js";

const DEFAULT_MAX_FORWARD_DEPTH = 5;
const MAX_FORWARD_FETCHES = 64;
const URL_REGEX = /https?:\/\/[^\s<>"')\]\}]+/gi;

interface ForwardSourceRef {
  forwardId: string;
  preAttachedMessages?: ChannelInboundMessage[];
}

interface FlattenedForwardLine {
  kind: "message" | "warning";
  depth: number;
  message?: ChannelInboundMessage;
  warningText?: string;
}

function collectForwardRefs(sourceItems: CaptureSourceItem[]): ForwardSourceRef[] {
  const byId = new Map<string, ForwardSourceRef>();

  const addRef = (
    forwardId: string,
    preAttached?: ChannelInboundMessage[]
  ) => {
    const trimmed = forwardId.trim();
    if (!trimmed) {
      return;
    }
    const existing = byId.get(trimmed);
    if (!existing) {
      byId.set(trimmed, {
        forwardId: trimmed,
        ...(preAttached ? { preAttachedMessages: preAttached } : {})
      });
    } else if (!existing.preAttachedMessages && preAttached) {
      existing.preAttachedMessages = preAttached;
    }
  };

  for (const item of sourceItems) {
    for (const att of item.attachments ?? []) {
      if (att.kind !== "forward") {
        continue;
      }
      const meta = att.metadata ?? {};
      const forwardId =
        typeof meta.forwardId === "string"
          ? meta.forwardId
          : typeof meta.id === "string"
            ? meta.id
            : undefined;
      const preAttached = Array.isArray(meta.messages)
        ? (meta.messages as ChannelInboundMessage[])
        : undefined;
      if (forwardId) {
        addRef(forwardId, preAttached);
      }
    }
  }

  return Array.from(byId.values());
}

function sortLevelMessages(
  messages: ChannelInboundMessage[]
): ChannelInboundMessage[] {
  return messages
    .map((msg, idx) => ({ msg, idx }))
    .sort((a, b) => {
      if (a.msg.timestampMs !== b.msg.timestampMs) {
        return a.msg.timestampMs - b.msg.timestampMs;
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.msg);
}

function formatSpeaker(msg: ChannelInboundMessage): string {
  const nickname =
    typeof msg.rawMetadata?.senderNickname === "string"
      ? msg.rawMetadata.senderNickname.trim()
      : "";
  if (nickname && nickname !== msg.senderId) {
    return `${nickname} (${msg.senderId})`;
  }
  return msg.senderId;
}

function formatMessageBody(msg: ChannelInboundMessage): {
  body: string;
  links: CaptureLink[];
} {
  const parts: string[] = [];
  const links: CaptureLink[] = [];

  if (msg.text.trim().length > 0) {
    parts.push(msg.text.trim());
    for (const rawUrl of msg.text.match(URL_REGEX) ?? []) {
      links.push({ url: rawUrl });
    }
  }

  for (const att of msg.attachments ?? []) {
    if (att.kind === "share" && att.url) {
      links.push({ url: att.url, ...(att.title ? { title: att.title } : {}) });
      const label = att.title ? `${att.title} (${att.url})` : att.url;
      parts.push(`[分享卡片: ${label}]`);
    } else if (att.kind === "image") {
      const label = att.title ?? att.url ?? "图片";
      parts.push(`[图片: ${label}]`);
    }
  }

  if (parts.length === 0) {
    parts.push("（空消息或暂不支持的富媒体片段）");
  }

  return {
    body: parts.join(" "),
    links
  };
}

function formatTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "";
  }
  return `[${new Date(timestampMs).toISOString().slice(0, 19).replace("T", " ")}] `;
}

export class QqForwardExtractor implements ContentExtractor {
  readonly id = "qq-forward";
  readonly kind = "builtin" as const;
  readonly priority = 50;

  canExtract(context: ExtractorContext): boolean {
    return collectForwardRefs(context.sourceItems).length > 0;
  }

  async extract(
    context: ExtractorContext
  ): Promise<ContentExtractionResult | undefined> {
    const refs = collectForwardRefs(context.sourceItems);
    if (refs.length === 0) {
      return undefined;
    }

    const maxDepth = Math.max(
      1,
      context.maxForwardDepth ?? DEFAULT_MAX_FORWARD_DEPTH
    );
    const sections: string[] = [];
    const discoveredLinks: CaptureLink[] = [];
    const errors: string[] = [];
    let quality: ExtractionQuality = "full";

    for (const ref of refs) {
      const lines: FlattenedForwardLine[] = [];
      let fetchCount = 0;

      const resolveFlatOrPreExpanded = async (
        forwardId: string,
        depth: number,
        ancestors: Set<string>,
        preAttached?: ChannelInboundMessage[]
      ): Promise<void> => {
        let fetched: ChannelInboundMessage[] | undefined;

        if (context.channel?.fetchForwardMessages) {
          fetchCount += 1;
          try {
            fetched = await context.channel.fetchForwardMessages(forwardId, {
              maxDepth
            });
          } catch (error) {
            const reason =
              error instanceof Error ? error.message : String(error);
            if (preAttached && preAttached.length > 0) {
              fetched = preAttached;
              quality = "limited";
              errors.push(`合并转发 ${forwardId} 实时拉取失败(${reason})，已使用本地附带节点`);
            } else {
              quality = "limited";
              const msg = `合并转发 ${forwardId} 拉取失败: ${reason}`;
              errors.push(msg);
              lines.push({
                kind: "warning",
                depth,
                warningText: `[${msg}]`
              });
              return;
            }
          }
        } else if (preAttached && preAttached.length > 0) {
          fetched = preAttached;
        } else {
          quality = "limited";
          const msg = `当前 Channel 未提供合并转发拉取能力 (${forwardId})`;
          errors.push(msg);
          lines.push({
            kind: "warning",
            depth,
            warningText: `[${msg}]`
          });
          return;
        }

        const isPreExpandedByChannel = fetched.some(
          (item) =>
            typeof item.rawMetadata?.forwardDepth === "number" ||
            item.rawMetadata?.expandedForwardIds !== undefined ||
            item.rawMetadata?.failedForwardIds !== undefined ||
            item.rawMetadata?.forwardWarnings !== undefined ||
            item.rawMetadata?.forwardErrors !== undefined
        );

        if (isPreExpandedByChannel) {
          for (const msg of fetched) {
            const msgDepth =
              typeof msg.rawMetadata?.forwardDepth === "number"
                ? msg.rawMetadata.forwardDepth
                : depth;
            lines.push({ kind: "message", depth: msgDepth, message: msg });

            const nodeErrors = Array.isArray(msg.rawMetadata?.forwardErrors)
              ? (msg.rawMetadata.forwardErrors as unknown[]).filter(
                  (v): v is string => typeof v === "string"
                )
              : [];
            const nodeWarnings = Array.isArray(msg.rawMetadata?.forwardWarnings)
              ? (msg.rawMetadata.forwardWarnings as unknown[]).filter(
                  (v): v is string => typeof v === "string"
                )
              : [];

            for (const errText of nodeErrors) {
              quality = "limited";
              errors.push(errText);
              lines.push({
                kind: "warning",
                depth: msgDepth + 1,
                warningText: `[嵌套转发受限] ${errText}`
              });
            }
            for (const warnText of nodeWarnings) {
              quality = "limited";
              errors.push(warnText);
              lines.push({
                kind: "warning",
                depth: msgDepth + 1,
                warningText: `[嵌套转发受限] ${warnText}`
              });
            }
          }
          return;
        }

        const ordered = sortLevelMessages(fetched);
        for (const msg of ordered) {
          lines.push({ kind: "message", depth, message: msg });

          const childForwards: string[] = [];
          for (const seg of msg.segments ?? []) {
            if (seg.type === "forward" && seg.id) {
              childForwards.push(seg.id);
            }
          }

          for (const childId of childForwards) {
            if (depth + 1 >= maxDepth) {
              quality = "limited";
              const warn = `已达到最大嵌套深度 (${maxDepth})，跳过子转发 ${childId}`;
              errors.push(warn);
              lines.push({
                kind: "warning",
                depth: depth + 1,
                warningText: `[嵌套转发受限] ${warn}`
              });
              continue;
            }
            if (ancestors.has(childId)) {
              quality = "limited";
              const warn = `检测到循环引用子转发 ${childId}，已跳过展开`;
              errors.push(warn);
              lines.push({
                kind: "warning",
                depth: depth + 1,
                warningText: `[嵌套转发受限] ${warn}`
              });
              continue;
            }
            if (fetchCount >= MAX_FORWARD_FETCHES) {
              quality = "limited";
              const warn = `已达到单次最大展开节点数 (${MAX_FORWARD_FETCHES})，跳过子转发 ${childId}`;
              errors.push(warn);
              lines.push({
                kind: "warning",
                depth: depth + 1,
                warningText: `[嵌套转发受限] ${warn}`
              });
              continue;
            }

            if (context.channel?.fetchForwardMessages) {
              const nextAncestors = new Set(ancestors);
              nextAncestors.add(childId);
              await resolveFlatOrPreExpanded(childId, depth + 1, nextAncestors);
            }
          }
        }
      };

      await resolveFlatOrPreExpanded(
        ref.forwardId,
        0,
        new Set([ref.forwardId]),
        ref.preAttachedMessages
      );

      const messageById = new Map<string, ChannelInboundMessage>();
      for (const line of lines) {
        if (line.kind === "message" && line.message) {
          messageById.set(line.message.messageId, line.message);
        }
      }

      const renderedLines: string[] = [
        `=== 合并转发聊天记录 (${ref.forwardId}) ===`
      ];

      if (lines.length === 0) {
        renderedLines.push("（未包含可读取的子消息）");
      } else {
        for (const line of lines) {
          const indent = "  ".repeat(line.depth);
          if (line.kind === "warning") {
            renderedLines.push(`${indent}${line.warningText}`);
            continue;
          }
          const msg = line.message!;
          const tsPrefix = formatTimestamp(msg.timestampMs);
          const speaker = formatSpeaker(msg);
          let replyTag = "";
          if (msg.replyToMessageId) {
            const quoted = messageById.get(msg.replyToMessageId);
            if (quoted) {
              const quotedSpeaker = formatSpeaker(quoted);
              const snippet = quoted.text.replace(/\s+/g, " ").trim().slice(0, 36);
              replyTag = snippet
                ? ` [回复 ${quotedSpeaker}: "${snippet}"]`
                : ` [回复 ${quotedSpeaker}]`;
            } else {
              replyTag = ` [回复 #${msg.replyToMessageId}]`;
            }
          }
          const { body, links } = formatMessageBody(msg);
          discoveredLinks.push(...links);
          renderedLines.push(
            `${indent}[${tsPrefix}${speaker}] (#${msg.messageId})${replyTag} ${body}`
          );
        }
      }

      sections.push(renderedLines.join("\n"));
    }

    const dedupedLinks = Array.from(
      new Map(discoveredLinks.map((l) => [l.url, l])).values()
    );
    const uniqueErrors = Array.from(new Set(errors));

    return {
      method: "qq_forward",
      extractedText: sections.join("\n\n"),
      ...(dedupedLinks.length > 0 ? { discoveredLinks: dedupedLinks } : {}),
      quality,
      ...(uniqueErrors.length > 0
        ? { error: uniqueErrors.join("；") }
        : {})
    };
  }
}

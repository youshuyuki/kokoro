import type {
  ChannelAttachment,
  ChannelInboundMessage,
  ChannelMessageSegment,
  ChannelTarget,
  DigestEntryPayload,
  DigestForwardPayload
} from "../../domain/types.js";

export interface OneBotSegment {
  type: string;
  data?: Record<string, unknown>;
}

export interface OneBotSender {
  user_id?: number | string;
  nickname?: string;
  card?: string;
  sex?: string;
  age?: number;
}

export interface OneBotPrivateMessagePayload {
  time?: number;
  self_id?: number | string;
  post_type?: string;
  message_type?: string;
  sub_type?: string;
  message_id?: number | string;
  real_id?: number | string;
  message_seq?: number;
  user_id?: number | string;
  raw_message?: string;
  sender?: OneBotSender;
  message?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toIdString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

interface ParsedJsonShareCard {
  url: string;
  title?: string;
  summary?: string;
  imageUrl?: string;
  app?: string;
}

function parseJsonShareCard(rawData: Record<string, unknown>): ParsedJsonShareCard | undefined {
  const payload = rawData.data;
  let parsed: unknown;
  if (typeof payload === "string") {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return undefined;
    }
  } else if (isRecord(payload)) {
    parsed = payload;
  } else {
    return undefined;
  }

  if (!isRecord(parsed)) {
    return undefined;
  }

  const candidates: Record<string, unknown>[] = [];
  if (isRecord(parsed.meta)) {
    if (isRecord(parsed.meta.detail_1)) {
      candidates.push(parsed.meta.detail_1);
    }
    if (isRecord(parsed.meta.news)) {
      candidates.push(parsed.meta.news);
    }
    for (const [key, value] of Object.entries(parsed.meta)) {
      if (key !== "detail_1" && key !== "news" && isRecord(value)) {
        candidates.push(value);
      }
    }
  }
  candidates.push(parsed);

  let url: string | undefined;
  let title: string | undefined;
  let summary: string | undefined;
  let imageUrl: string | undefined;

  for (const candidate of candidates) {
    url ??=
      toNonEmptyString(candidate.qqdocurl) ??
      toNonEmptyString(candidate.jumpUrl) ??
      toNonEmptyString(candidate.musicUrl) ??
      toNonEmptyString(candidate.url);
    title ??= toNonEmptyString(candidate.title);
    summary ??= toNonEmptyString(candidate.desc) ?? toNonEmptyString(candidate.summary);
    imageUrl ??=
      toNonEmptyString(candidate.preview) ??
      toNonEmptyString(candidate.picUrl) ??
      toNonEmptyString(candidate.cover) ??
      toNonEmptyString(candidate.imageUrl);
  }

  if (!url) {
    return undefined;
  }

  const resolvedTitle = title ?? summary ?? toNonEmptyString(parsed.prompt);
  const app = toNonEmptyString(parsed.app);

  return {
    url,
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
    ...(summary ? { summary } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(app ? { app } : {})
  };
}

function normalizeTimestampMs(rawTime: unknown): number {
  if (typeof rawTime !== "number" || !Number.isFinite(rawTime)) {
    return Date.now();
  }
  return rawTime > 1e12 ? rawTime : rawTime * 1000;
}

function isSelfMessage(raw: OneBotPrivateMessagePayload): boolean {
  const selfId = toIdString(raw.self_id);
  if (!selfId) {
    return false;
  }
  const userId = toIdString(raw.user_id);
  const senderUserId = toIdString(raw.sender?.user_id);
  return userId === selfId || senderUserId === selfId;
}

function normalizeSegmentsAndAttachments(rawMessage: unknown): {
  segments: ChannelMessageSegment[];
  attachments: ChannelAttachment[];
  text: string;
  replyToMessageId?: string;
} {
  const segments: ChannelMessageSegment[] = [];
  const attachments: ChannelAttachment[] = [];
  const textParts: string[] = [];
  let replyToMessageId: string | undefined;

  const rawArray = Array.isArray(rawMessage)
    ? rawMessage
    : typeof rawMessage === "string" && rawMessage.length > 0
      ? [{ type: "text", data: { text: rawMessage } }]
      : [];

  for (const item of rawArray) {
    if (!isRecord(item) || typeof item.type !== "string") {
      continue;
    }
    const data = isRecord(item.data) ? item.data : {};

    switch (item.type) {
      case "text": {
        const text = typeof data.text === "string" ? data.text : "";
        segments.push({ type: "text", text });
        textParts.push(text);
        break;
      }
      case "reply": {
        const messageId = toIdString(data.id);
        if (messageId) {
          segments.push({ type: "reply", messageId });
          if (!replyToMessageId) {
            replyToMessageId = messageId;
          }
        } else {
          segments.push({ type: "other", rawType: "reply", data });
        }
        break;
      }
      case "image": {
        const url = toNonEmptyString(data.url);
        const file = toNonEmptyString(data.file);
        const summary = toNonEmptyString(data.summary);
        segments.push({ type: "image", url, file, summary });
        const metadata: Record<string, unknown> = {};
        if (file) {
          metadata.file = file;
        }
        if (data.sub_type !== undefined) {
          metadata.subType = data.sub_type;
        }
        attachments.push({
          kind: "image",
          ...(url ? { url } : {}),
          ...(summary ?? file ? { title: summary ?? file } : {}),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {})
        });
        break;
      }
      case "forward": {
        const id = toIdString(data.id);
        if (id) {
          segments.push({ type: "forward", id });
          attachments.push({
            kind: "forward",
            metadata: { forwardId: id }
          });
        } else {
          segments.push({ type: "other", rawType: "forward", data });
        }
        break;
      }
      case "json": {
        const shareCard = parseJsonShareCard(data);
        if (shareCard) {
          segments.push({
            type: "share",
            url: shareCard.url,
            title: shareCard.title,
            summary: shareCard.summary,
            imageUrl: shareCard.imageUrl
          });
          const metadata: Record<string, unknown> = {};
          if (shareCard.summary) {
            metadata.summary = shareCard.summary;
          }
          if (shareCard.imageUrl) {
            metadata.imageUrl = shareCard.imageUrl;
          }
          if (shareCard.app) {
            metadata.app = shareCard.app;
          }
          attachments.push({
            kind: "share",
            url: shareCard.url,
            ...(shareCard.title ? { title: shareCard.title } : {}),
            ...(Object.keys(metadata).length > 0 ? { metadata } : {})
          });
        } else {
          segments.push({ type: "other", rawType: "json", data });
        }
        break;
      }
      default: {
        segments.push({ type: "other", rawType: item.type, data });
        break;
      }
    }
  }

  return {
    segments,
    attachments,
    text: textParts.join("").trim(),
    replyToMessageId
  };
}

export function normalizeOneBotPrivateMessage(
  raw: OneBotPrivateMessagePayload,
  channelId: string,
  fallbackPeerId?: string
): ChannelInboundMessage | undefined {
  if (raw.message_type && raw.message_type !== "private") {
    return undefined;
  }
  if (isSelfMessage(raw)) {
    return undefined;
  }

  const messageId = toIdString(raw.message_id);
  const senderId = toIdString(raw.sender?.user_id) ?? toIdString(raw.user_id) ?? fallbackPeerId;
  const peerId = toIdString(raw.user_id) ?? senderId ?? fallbackPeerId;
  if (!messageId || !senderId || !peerId) {
    return undefined;
  }

  const { segments, attachments, text, replyToMessageId } =
    normalizeSegmentsAndAttachments(raw.message);

  const rawMetadata: Record<string, unknown> = {
    platform: "onebot11"
  };
  if (toNonEmptyString(raw.sub_type)) {
    rawMetadata.subType = raw.sub_type;
  }
  const selfId = toIdString(raw.self_id);
  if (selfId) {
    rawMetadata.selfId = selfId;
  }
  if (typeof raw.message_seq === "number") {
    rawMetadata.messageSeq = raw.message_seq;
  }
  if (raw.real_id !== undefined) {
    rawMetadata.realId = raw.real_id;
  }
  if (toNonEmptyString(raw.sender?.nickname)) {
    rawMetadata.senderNickname = raw.sender!.nickname;
  }
  if (toNonEmptyString(raw.sender?.card)) {
    rawMetadata.senderCard = raw.sender!.card;
  }
  if (toNonEmptyString(raw.raw_message)) {
    rawMetadata.rawMessage = raw.raw_message;
  }

  return {
    messageId,
    channelId,
    senderId,
    conversationType: "private",
    conversationId: `private:${peerId}`,
    timestampMs: normalizeTimestampMs(raw.time),
    segments,
    text,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    rawMetadata
  };
}

export function parseOneBotPrivateMessageEvent(
  payload: unknown,
  channelId = "qq-napcat"
): ChannelInboundMessage | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  if (payload.post_type !== "message" || payload.message_type !== "private") {
    return undefined;
  }
  return normalizeOneBotPrivateMessage(
    payload as OneBotPrivateMessagePayload,
    channelId
  );
}

export function extractOneBotUserId(idOrConversationId: string): number {
  const trimmed = idOrConversationId.trim();
  const rawId = trimmed.startsWith("private:")
    ? trimmed.slice("private:".length)
    : trimmed;
  if (!/^\d+$/.test(rawId)) {
    throw new Error(`Invalid OneBot private user_id: "${idOrConversationId}"`);
  }
  const numericId = Number(rawId);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    throw new Error(`Invalid OneBot private user_id: "${idOrConversationId}"`);
  }
  return numericId;
}

export function resolvePrivateTargetUserId(target: ChannelTarget): number {
  const candidate = target.recipientId || target.conversationId;
  return extractOneBotUserId(candidate);
}

export interface OneBotSendPrivateMsgParams {
  user_id: number;
  message: Array<{ type: "text"; data: { text: string } }>;
  auto_escape: false;
}

export function buildSendPrivateMsgParams(
  target: ChannelTarget,
  text: string
): OneBotSendPrivateMsgParams {
  return {
    user_id: resolvePrivateTargetUserId(target),
    message: [{ type: "text", data: { text } }],
    auto_escape: false
  };
}

export interface OneBotForwardNode {
  type: "node";
  data: {
    user_id: string;
    nickname: string;
    content: Array<{ type: "text"; data: { text: string } }>;
  };
}

export interface OneBotSendPrivateForwardMsgParams {
  user_id: number;
  messages: OneBotForwardNode[];
}

function formatForwardEntryNodeText(entry: DigestEntryPayload): string {
  const titlePart = entry.title ? ` ${entry.title}` : "";
  const lines: string[] = [
    `#${entry.index}${titlePart}`,
    `原链：${entry.originalLinks.length > 0 ? entry.originalLinks.join(" | ") : "无（纯文本记录）"}`
  ];
  if (entry.worthWatching) {
    lines.push(`值不值得看：${entry.worthWatching}`);
  }
  const qualityTag =
    entry.extractionQuality === "limited"
      ? entry.extractionError
        ? ` [提取受限（${entry.extractionError}），已保留原链与批注]`
        : " [提取受限，已保留原链与批注]"
      : "";
  lines.push(`核心摘要：${entry.summary}${qualityTag}`);
  if (entry.keyPoints.length > 0) {
    lines.push("核心要点：");
    for (const point of entry.keyPoints) {
      lines.push(`- ${point}`);
    }
  }
  lines.push(
    `原始批注：${entry.rawAnnotations.length > 0 ? entry.rawAnnotations.join(" / ") : "无"}`
  );
  if (entry.relatedCaptures.length > 0) {
    const relatedSummary = entry.relatedCaptures
      .map((rel) => {
        const prefix =
          rel.relation === "contradiction"
            ? "[观点冲突] "
            : rel.relation === "continuation"
              ? "[延伸关联] "
              : "";
        const label = rel.title ?? rel.captureId;
        return `${prefix}${label}（${rel.reason}）`;
      })
      .join("；");
    lines.push(`历史关联：${relatedSummary}`);
  }
  return lines.join("\n");
}

function createTextForwardNode(
  userId: string,
  nickname: string,
  text: string
): OneBotForwardNode {
  return {
    type: "node",
    data: {
      user_id: userId,
      nickname,
      content: [{ type: "text", data: { text } }]
    }
  };
}

export function buildSendPrivateForwardMsgParams(
  target: ChannelTarget,
  payload: DigestForwardPayload,
  options?: { selfId?: string; nickname?: string }
): OneBotSendPrivateForwardMsgParams {
  const targetUserId = resolvePrivateTargetUserId(target);
  const configuredSelfId = options?.selfId ? toNonEmptyString(options.selfId) : undefined;
  const nodeUserId =
    configuredSelfId && configuredSelfId !== "0"
      ? configuredSelfId
      : String(targetUserId);
  const nickname = toNonEmptyString(options?.nickname) ?? "Kokoro";

  const nodes: OneBotForwardNode[] = [];
  if (payload.entries.length === 0) {
    nodes.push(createTextForwardNode(nodeUserId, nickname, payload.renderedText));
  } else {
    nodes.push(
      createTextForwardNode(
        nodeUserId,
        nickname,
        `Kokoro Digest（本次新增 ${payload.entries.length} 条）`
      )
    );
    for (const entry of payload.entries) {
      nodes.push(
        createTextForwardNode(
          nodeUserId,
          nickname,
          formatForwardEntryNodeText(entry)
        )
      );
    }
    if (payload.inProgressItems.length > 0) {
      const footerLines = ["仍在处理中（完成后将自动归入下一次 Digest）："];
      for (const item of payload.inProgressItems) {
        footerLines.push(`- ${item.preview}`);
      }
      nodes.push(
        createTextForwardNode(nodeUserId, nickname, footerLines.join("\n"))
      );
    }
  }

  return {
    user_id: targetUserId,
    messages: nodes
  };
}

export function splitTextIntoChunks(text: string, maxLength = 1500): string[] {
  if (maxLength <= 0) {
    throw new RangeError(`maxLength must be positive, got ${maxLength}`);
  }
  if (text.length <= maxLength) {
    return [text];
  }

  const chunks: string[] = [];
  let current = "";

  const pushCurrent = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
  };

  for (const line of text.split("\n")) {
    if (line.length > maxLength) {
      pushCurrent();
      for (let i = 0; i < line.length; i += maxLength) {
        chunks.push(line.slice(i, i + maxLength));
      }
      continue;
    }

    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= maxLength) {
      current = candidate;
    } else {
      pushCurrent();
      current = line;
    }
  }

  pushCurrent();
  return chunks.length > 0 ? chunks : [""];
}

export interface OneBotGetFriendMsgHistoryParams {
  user_id: number;
  message_seq: number;
  count: number;
  reverseOrder: boolean;
}

export function buildGetFriendMsgHistoryParams(
  conversationId: string,
  options?: { count?: number }
): OneBotGetFriendMsgHistoryParams {
  return {
    user_id: extractOneBotUserId(conversationId),
    message_seq: 0,
    count: options?.count ?? 50,
    reverseOrder: false
  };
}

export function parseOneBotFriendHistoryResponse(
  responseData: unknown,
  channelId = "qq-napcat",
  fallbackPeerId?: string
): ChannelInboundMessage[] {
  const dataObj =
    isRecord(responseData) && isRecord(responseData.data)
      ? responseData.data
      : responseData;
  if (!isRecord(dataObj) || !Array.isArray(dataObj.messages)) {
    return [];
  }

  const resolvedPeer = fallbackPeerId
    ? (() => {
        try {
          return String(extractOneBotUserId(fallbackPeerId));
        } catch {
          return fallbackPeerId;
        }
      })()
    : undefined;

  const parsed: ChannelInboundMessage[] = [];
  for (const item of dataObj.messages) {
    if (!isRecord(item)) {
      continue;
    }
    const msg = normalizeOneBotPrivateMessage(
      item as OneBotPrivateMessagePayload,
      channelId,
      resolvedPeer
    );
    if (msg) {
      parsed.push(msg);
    }
  }

  parsed.sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) {
      return a.timestampMs - b.timestampMs;
    }
    const seqA = Number(a.rawMetadata?.messageSeq ?? Number.NaN);
    const seqB = Number(b.rawMetadata?.messageSeq ?? Number.NaN);
    if (Number.isFinite(seqA) && Number.isFinite(seqB) && seqA !== seqB) {
      return seqA - seqB;
    }
    return a.messageId.localeCompare(b.messageId);
  });

  return parsed;
}

export interface OneBotGetForwardMsgParams {
  id: string;
  message_id: string;
}

export function buildGetForwardMsgParams(
  forwardId: string
): OneBotGetForwardMsgParams {
  const trimmed = forwardId.trim();
  if (!trimmed) {
    throw new Error("Forward ID must not be empty");
  }
  return {
    id: trimmed,
    message_id: trimmed
  };
}

function normalizeForwardTimestampMs(rawTime: unknown): number | undefined {
  if (typeof rawTime !== "number" || !Number.isFinite(rawTime) || rawTime <= 0) {
    return undefined;
  }
  return rawTime > 1e12 ? rawTime : rawTime * 1000;
}

export function parseOneBotForwardMessagesResponse(
  responseData: unknown,
  channelId = "qq-napcat",
  forwardId = "forward"
): ChannelInboundMessage[] {
  const dataObj =
    isRecord(responseData) && isRecord(responseData.data)
      ? responseData.data
      : responseData;
  if (!isRecord(dataObj)) {
    return [];
  }

  const rawList = Array.isArray(dataObj.messages)
    ? dataObj.messages
    : Array.isArray(dataObj.message)
      ? dataObj.message
      : undefined;
  if (!rawList) {
    return [];
  }

  interface SortableForwardItem {
    message: ChannelInboundMessage;
    originalIndex: number;
    sortTimestampMs: number;
  }

  const sortable: SortableForwardItem[] = [];
  let prevTimestampMs = 0;

  for (let idx = 0; idx < rawList.length; idx++) {
    const rawEntry = rawList[idx];
    if (!isRecord(rawEntry)) {
      continue;
    }

    const nodeData =
      rawEntry.type === "node" && isRecord(rawEntry.data)
        ? rawEntry.data
        : rawEntry;
    const senderObj = isRecord(nodeData.sender) ? nodeData.sender : undefined;

    const senderId =
      toIdString(senderObj?.user_id) ??
      toIdString(nodeData.user_id) ??
      toIdString(nodeData.uin) ??
      "unknown";
    const senderNickname =
      toNonEmptyString(senderObj?.card) ??
      toNonEmptyString(senderObj?.nickname) ??
      toNonEmptyString(nodeData.card) ??
      toNonEmptyString(nodeData.nickname) ??
      toNonEmptyString(nodeData.name);

    const messageId =
      toIdString(nodeData.message_id) ??
      toIdString(nodeData.real_id) ??
      toIdString(rawEntry.message_id) ??
      `${forwardId}#${idx}`;

    const rawContent =
      nodeData.content ?? nodeData.message ?? nodeData.raw_message;
    const { segments, attachments, text, replyToMessageId } =
      normalizeSegmentsAndAttachments(rawContent);

    const parsedTimestampMs = normalizeForwardTimestampMs(
      nodeData.time ?? rawEntry.time
    );
    const timestampMs = parsedTimestampMs ?? 0;
    const sortTimestampMs = parsedTimestampMs ?? prevTimestampMs;
    prevTimestampMs = sortTimestampMs;

    const rawMetadata: Record<string, unknown> = {
      platform: "onebot11",
      forwardId
    };
    if (senderNickname) {
      rawMetadata.senderNickname = senderNickname;
    }
    if (toNonEmptyString(nodeData.message_type)) {
      rawMetadata.messageType = nodeData.message_type;
    }
    if (toIdString(nodeData.group_id)) {
      rawMetadata.groupId = toIdString(nodeData.group_id);
    }
    if (typeof nodeData.message_seq === "number") {
      rawMetadata.messageSeq = nodeData.message_seq;
    }
    if (toNonEmptyString(nodeData.raw_message)) {
      rawMetadata.rawMessage = nodeData.raw_message;
    }

    const conversationType =
      toNonEmptyString(nodeData.message_type) ?? "forward";
    const groupId = toIdString(nodeData.group_id);
    const conversationId = groupId ? `group:${groupId}` : `forward:${forwardId}`;

    sortable.push({
      message: {
        messageId,
        channelId,
        senderId,
        conversationType,
        conversationId,
        timestampMs,
        segments,
        text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        rawMetadata
      },
      originalIndex: idx,
      sortTimestampMs
    });
  }

  sortable.sort((a, b) => {
    if (a.sortTimestampMs !== b.sortTimestampMs) {
      return a.sortTimestampMs - b.sortTimestampMs;
    }
    return a.originalIndex - b.originalIndex;
  });

  return sortable.map((item) => item.message);
}

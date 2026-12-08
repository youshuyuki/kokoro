import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import type {
  ChannelInboundMessage,
  ChannelTarget,
  DigestForwardPayload
} from "../../domain/types.js";
import type {
  ChannelLifecycleHooks,
  ChannelPort,
  FetchForwardMessagesOptions,
  InboundMessageHandler
} from "../../ports/channel.js";
import {
  buildGetForwardMsgParams,
  buildGetFriendMsgHistoryParams,
  buildSendPrivateForwardMsgParams,
  buildSendPrivateMsgParams,
  parseOneBotForwardMessagesResponse,
  parseOneBotFriendHistoryResponse,
  parseOneBotPrivateMessageEvent,
  splitTextIntoChunks
} from "./onebot-protocol.js";

export interface NapCatChannelOptions {
  wsUrl: string;
  accessToken?: string;
  channelId?: string;
  selfId?: string;
  nickname?: string;
  requestTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxTextChunkLength?: number;
  historyCount?: number;
  maxForwardDepth?: number;
  fallbackToTextOnForwardError?: boolean;
  retryOnInitialConnect?: boolean;
}

interface PendingActionRequest {
  action: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface OneBotActionResponseFrame {
  status?: string;
  retcode?: number;
  data?: unknown;
  message?: string;
  wording?: string;
  echo?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function formatConnectionErrorReason(error: unknown): string {
  if (error instanceof AggregateError) {
    const code = (error as NodeJS.ErrnoException).code;
    const subReasons = error.errors
      .map((item) => (item instanceof Error ? item.message : String(item)))
      .filter(Boolean);
    return code
      ? `${code}${subReasons.length > 0 ? `: ${subReasons[0]}` : ""}`
      : subReasons[0] || "AggregateError";
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return error.message || code || error.name;
  }
  return String(error);
}

function isPermanentWsConfigError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "ERR_INVALID_URL" ||
    error instanceof SyntaxError ||
    /invalid url/i.test(error.message)
  );
}

export class NapCatChannel implements ChannelPort {
  private readonly wsUrl: string;
  private readonly accessToken?: string;
  readonly channelId: string;
  private readonly fixedSelfId?: string;
  private observedSelfId?: string;
  private readonly nickname: string;
  private readonly requestTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly maxTextChunkLength: number;
  private readonly historyCount: number;
  private readonly maxForwardDepth: number;
  private readonly fallbackToTextOnForwardError: boolean;
  private readonly retryOnInitialConnect: boolean;

  private ws: WebSocket | undefined;
  private onInbound: InboundMessageHandler | undefined;
  private hooks: ChannelLifecycleHooks | undefined;
  private started = false;
  private stopped = false;
  private actionSeq = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pendingRequests = new Map<string, PendingActionRequest>();

  constructor(options: NapCatChannelOptions) {
    this.wsUrl = options.wsUrl;
    this.accessToken = options.accessToken?.trim() || undefined;
    this.channelId = options.channelId ?? "qq-napcat";
    this.fixedSelfId = options.selfId?.trim() || undefined;
    this.nickname = options.nickname ?? "Kokoro";
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
    this.maxTextChunkLength = options.maxTextChunkLength ?? 1_500;
    this.historyCount = options.historyCount ?? 50;
    this.maxForwardDepth = options.maxForwardDepth ?? 5;
    this.fallbackToTextOnForwardError = options.fallbackToTextOnForwardError ?? true;
    this.retryOnInitialConnect = options.retryOnInitialConnect ?? true;
  }

  async start(
    onInbound: InboundMessageHandler,
    hooks?: ChannelLifecycleHooks
  ): Promise<void> {
    if (this.started && !this.stopped) {
      return;
    }
    this.stopped = false;
    this.started = true;
    this.onInbound = onInbound;
    this.hooks = hooks;

    try {
      await this.connectOnce();
    } catch (error) {
      if (
        !this.retryOnInitialConnect ||
        this.stopped ||
        isPermanentWsConfigError(error)
      ) {
        this.started = false;
        throw error;
      }
      console.warn(
        `[kokoro] NapCat initial WebSocket connection failed (${formatConnectionErrorReason(error)}); scheduling reconnect.`
      );
      this.scheduleReconnect();
      return;
    }
    if (this.hooks?.onConnected) {
      await this.hooks.onConnected();
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.started = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.rejectAllPending(new Error("NapCatChannel stopped"));

    const socket = this.ws;
    this.ws = undefined;
    this.onInbound = undefined;
    this.hooks = undefined;

    if (!socket) {
      return;
    }

    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(forceTimer);
        resolve();
      };
      socket.once("close", done);
      const forceTimer = setTimeout(() => {
        socket.terminate();
      }, 500);
      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
      } else {
        socket.close();
      }
    });
  }

  async sendText(target: ChannelTarget, text: string): Promise<void> {
    const chunks = splitTextIntoChunks(text, this.maxTextChunkLength);
    for (const chunk of chunks) {
      const params = buildSendPrivateMsgParams(target, chunk);
      await this.callAction("send_private_msg", params);
    }
  }

  async sendForwardDigest(
    target: ChannelTarget,
    payload: DigestForwardPayload
  ): Promise<void> {
    const params = buildSendPrivateForwardMsgParams(target, payload, {
      selfId: this.fixedSelfId ?? this.observedSelfId,
      nickname: this.nickname
    });
    try {
      await this.callAction("send_private_forward_msg", params);
    } catch (error) {
      if (!this.fallbackToTextOnForwardError) {
        throw error;
      }
      await this.sendText(target, payload.renderedText);
    }
  }

  async fetchPrivateHistory(
    conversationId: string,
    options?: { count?: number }
  ): Promise<ChannelInboundMessage[]> {
    const params = buildGetFriendMsgHistoryParams(conversationId, {
      count: options?.count ?? this.historyCount
    });
    try {
      const data = await this.callAction("get_friend_msg_history", params);
      return parseOneBotFriendHistoryResponse(data, this.channelId, conversationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // NapCat 4.x throws retcode 1200 ("消息0不存在") when a DM conversation has 0 historical messages.
      if (/\(1200\).*消息0不存在/.test(message)) {
        return [];
      }
      throw error;
    }
  }

  async fetchForwardMessages(
    forwardId: string,
    options?: FetchForwardMessagesOptions
  ): Promise<ChannelInboundMessage[]> {
    const maxDepth = Math.max(1, options?.maxDepth ?? this.maxForwardDepth);
    const maxNodes = 64;
    let fetchCount = 0;

    const expandForward = async (
      currentId: string,
      depth: number,
      ancestors: Set<string>,
      parentForwardId?: string
    ): Promise<ChannelInboundMessage[]> => {
      fetchCount += 1;
      const params = buildGetForwardMsgParams(currentId);
      const data = await this.callAction("get_forward_msg", params);
      const nodes = parseOneBotForwardMessagesResponse(
        data,
        this.channelId,
        currentId
      );

      const expanded: ChannelInboundMessage[] = [];
      for (const node of nodes) {
        const meta: Record<string, unknown> = {
          ...(node.rawMetadata ?? {}),
          forwardId: currentId,
          forwardDepth: depth,
          ...(parentForwardId ? { forwardParentId: parentForwardId } : {})
        };
        const forwardErrors: string[] = [];
        const forwardWarnings: string[] = [];
        const expandedForwardIds: string[] = [];
        const failedForwardIds: Record<string, string> = {};
        const nestedMessages: ChannelInboundMessage[] = [];

        const childForwardIds: string[] = [];
        for (const seg of node.segments) {
          if (seg.type === "forward" && seg.id) {
            childForwardIds.push(seg.id);
          }
        }

        for (const childId of childForwardIds) {
          if (depth + 1 >= maxDepth) {
            forwardWarnings.push(
              `已达到最大嵌套深度 (${maxDepth})，跳过子转发 ${childId}`
            );
            continue;
          }
          if (ancestors.has(childId)) {
            forwardWarnings.push(
              `检测到循环引用子转发 ${childId}，已跳过展开`
            );
            continue;
          }
          if (fetchCount >= maxNodes) {
            forwardWarnings.push(
              `已达到单次最大展开节点数 (${maxNodes})，跳过子转发 ${childId}`
            );
            continue;
          }

          try {
            const nextAncestors = new Set(ancestors);
            nextAncestors.add(childId);
            const children = await expandForward(
              childId,
              depth + 1,
              nextAncestors,
              currentId
            );
            expandedForwardIds.push(childId);
            nestedMessages.push(...children);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            forwardErrors.push(`子转发 ${childId} 拉取失败: ${reason}`);
            failedForwardIds[childId] = reason;
          }
        }

        if (expandedForwardIds.length > 0) {
          meta.expandedForwardIds = expandedForwardIds;
        }
        if (Object.keys(failedForwardIds).length > 0) {
          meta.failedForwardIds = failedForwardIds;
        }
        if (forwardErrors.length > 0) {
          meta.forwardErrors = forwardErrors;
        }
        if (forwardWarnings.length > 0) {
          meta.forwardWarnings = forwardWarnings;
        }

        expanded.push({
          ...node,
          rawMetadata: meta
        });
        expanded.push(...nestedMessages);
      }

      return expanded;
    };

    return expandForward(forwardId, 0, new Set([forwardId]));
  }

  private createSocket(): WebSocket {
    const headers: Record<string, string> = {};
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    return new WebSocket(
      this.wsUrl,
      Object.keys(headers).length > 0 ? { headers } : undefined
    );
  }

  private async connectOnce(): Promise<void> {
    const socket = this.createSocket();
    this.ws = socket;

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        socket.off("open", onOpen);
        socket.off("error", onConnectError);
        socket.off("close", onConnectClose);
      };

      const onOpen = () => {
        if (settled) {
          return;
        }
        settled = true;
        this.reconnectAttempt = 0;
        cleanup();
        this.attachSocketListeners(socket);
        resolve();
      };

      const onConnectError = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (this.ws === socket) {
          this.ws = undefined;
        }
        reject(err);
      };

      const onConnectClose = (code: number) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (this.ws === socket) {
          this.ws = undefined;
        }
        reject(new Error(`WebSocket closed before open (code ${code})`));
      };

      socket.once("open", onOpen);
      socket.once("error", onConnectError);
      socket.once("close", onConnectClose);
    });
  }

  private attachSocketListeners(socket: WebSocket): void {
    socket.on("message", (raw) => {
      this.handleRawFrame(rawDataToString(raw));
    });

    socket.on("error", (err) => {
      if (!this.stopped) {
        console.error("[kokoro] NapCat WebSocket error:", err);
      }
    });

    socket.on("close", () => {
      if (this.ws === socket) {
        this.ws = undefined;
      }
      this.rejectAllPending(new Error("NapCat WebSocket disconnected"));
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt
    );
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) {
        return;
      }
      void this.connectOnce()
        .then(async () => {
          if (!this.stopped && this.hooks?.onConnected) {
            await this.hooks.onConnected();
          }
        })
        .catch((err) => {
          if (!this.stopped) {
            console.error(
              `[kokoro] NapCat reconnect attempt failed: ${formatConnectionErrorReason(err)}`
            );
            this.scheduleReconnect();
          }
        });
    }, delayMs);
  }

  private handleRawFrame(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    if (
      !this.fixedSelfId &&
      (typeof parsed.self_id === "number" || typeof parsed.self_id === "string")
    ) {
      const candidateSelfId = String(parsed.self_id).trim();
      if (candidateSelfId && candidateSelfId !== "0") {
        this.observedSelfId = candidateSelfId;
      }
    }

    if (typeof parsed.echo === "string") {
      this.resolveActionResponse(parsed as OneBotActionResponseFrame);
      return;
    }

    if (parsed.post_type === "message") {
      const normalized = parseOneBotPrivateMessageEvent(parsed, this.channelId);
      if (normalized && this.onInbound) {
        Promise.resolve(this.onInbound(normalized)).catch((err) => {
          console.error("[kokoro] Failed handling inbound NapCat message:", err);
        });
      }
    }
  }

  private resolveActionResponse(frame: OneBotActionResponseFrame): void {
    if (!frame.echo) {
      return;
    }
    const pending = this.pendingRequests.get(frame.echo);
    if (!pending) {
      return;
    }
    this.pendingRequests.delete(frame.echo);
    clearTimeout(pending.timer);

    const statusOk = frame.status === undefined || frame.status === "ok";
    const retcodeOk = frame.retcode === undefined || frame.retcode === 0;
    if (!statusOk || !retcodeOk) {
      const reason =
        frame.wording || frame.message || `status=${frame.status} retcode=${frame.retcode}`;
      pending.reject(
        new Error(
          `OneBot action "${pending.action}" failed (${frame.retcode ?? "unknown"}): ${reason}`
        )
      );
      return;
    }

    pending.resolve(frame.data);
  }

  private callAction(action: string, params: unknown): Promise<unknown> {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(`Cannot execute OneBot action "${action}": WebSocket is not open`)
      );
    }

    const echo = `kokoro_${++this.actionSeq}_${randomUUID().slice(0, 8)}`;
    const payload = JSON.stringify({ action, params, echo });

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(echo);
        reject(
          new Error(
            `OneBot action "${action}" timed out after ${this.requestTimeoutMs}ms`
          )
        );
      }, this.requestTimeoutMs);

      this.pendingRequests.set(echo, {
        action,
        resolve,
        reject,
        timer
      });

      try {
        this.ws!.send(payload, (err) => {
          if (err) {
            const pending = this.pendingRequests.get(echo);
            if (pending) {
              this.pendingRequests.delete(echo);
              clearTimeout(pending.timer);
              pending.reject(err);
            }
          }
        });
      } catch (err) {
        const pending = this.pendingRequests.get(echo);
        if (pending) {
          this.pendingRequests.delete(echo);
          clearTimeout(pending.timer);
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [echo, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(echo);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

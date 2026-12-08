import type {
  ChannelInboundMessage,
  ChannelTarget,
  DigestForwardPayload
} from "../domain/types.js";

export type InboundMessageHandler = (message: ChannelInboundMessage) => Promise<void> | void;

export interface ChannelLifecycleHooks {
  onConnected?: () => Promise<void> | void;
}

export interface FetchForwardMessagesOptions {
  maxDepth?: number;
}

export interface ChannelPort {
  readonly channelId?: string;
  start(
    onInbound: InboundMessageHandler,
    hooks?: ChannelLifecycleHooks
  ): Promise<void>;
  stop(): Promise<void>;
  sendText(target: ChannelTarget, text: string): Promise<void>;
  sendForwardDigest(target: ChannelTarget, payload: DigestForwardPayload): Promise<void>;
  fetchPrivateHistory?(
    conversationId: string,
    options?: { count?: number }
  ): Promise<ChannelInboundMessage[]>;
  fetchForwardMessages?(
    forwardId: string,
    options?: FetchForwardMessagesOptions
  ): Promise<ChannelInboundMessage[]>;
}

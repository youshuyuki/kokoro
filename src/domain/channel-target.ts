import type { ChannelInboundMessage, ChannelTarget } from "./types.js";

/** Maps an inbound Channel message DTO to a reply target on the same Channel conversation. */
export function toChannelReplyTarget(message: ChannelInboundMessage): ChannelTarget {
  return {
    channelId: message.channelId,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
    recipientId: message.senderId
  };
}

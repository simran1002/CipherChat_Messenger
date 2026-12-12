/**
 * One place that turns a send-ack error code into words a person can act on.
 * Codes mirror MessageAck.error / DmMessageAck.error in types/socket.ts.
 */
import type { DmMessageAck, MessageAck } from "../types";

export type SendErrorCode = NonNullable<MessageAck["error"]> | NonNullable<DmMessageAck["error"]>;

const SEND_ERROR_MESSAGES: Record<SendErrorCode, string> = {
  rate_limited: "Slow down — you're sending too fast. Tap the message to retry in a moment.",
  invalid_message: "That message couldn't be sent — it's empty, too long, or not allowed.",
  forbidden: "You're not a member of this room anymore, so the message wasn't sent.",
  not_participant: "You're no longer part of this conversation, so the message wasn't sent.",
  replayed_counter: "This message was already delivered.",
  server_error: "The server couldn't accept the message right now. Please try again.",
};

/** Human-readable text for an ack error code; unknown codes get the generic fallback. */
export function sendErrorMessage(code: string | undefined | null): string {
  if (code && code in SEND_ERROR_MESSAGES) return SEND_ERROR_MESSAGES[code as SendErrorCode];
  return "Message failed to send. Please try again.";
}

/**
 * Whether the bubble should stay on screen as "failed, tap to retry". Rate
 * limits pass; membership and validation refusals do not, so their bubble is
 * removed instead of inviting a retry that can't succeed.
 */
export function isRetryableSendError(code: string | undefined | null): boolean {
  return code === "rate_limited" || code === "server_error" || !code;
}

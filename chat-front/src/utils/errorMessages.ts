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

/**
 * AI feature failures in words a person can act on. Codes are the problem-document `code`
 * values of the AI endpoints plus the client-side ones raised by the streaming helper
 * (`network_error`, `stream_ended`, `unauthorized`).
 */
const AI_ERROR_MESSAGES: Record<string, string> = {
  ai_busy: "The model is answering other people right now. Try again in a moment.",
  ai_unavailable: "The model server isn't responding right now. Try again shortly.",
  ai_not_configured: "No model is set up on this server yet. Ask your administrator to configure one.",
  embeddings_not_configured: "Search by meaning isn't set up on this server, so this feature is unavailable.",
  rate_limited: "You've made a lot of requests in a short time. Wait a minute, then try again.",
  forbidden: "You don't have access to this room.",
  not_member: "You're not a member of this room, so this isn't available here.",
  invalid_messages: "That conversation couldn't be sent. Start a new conversation and try again.",
  invalid_parameter: "The server didn't accept that request. Check what you typed and try again.",
  invalid_question: "Questions need to be between 3 and 500 characters.",
  invalid_text: "The text needs to be between 1 and 2000 characters.",
  invalid_action: "That action isn't supported by this server.",
  pii_detected: "Personal details were still present after redaction, so nothing was sent.",
  unauthorized: "Your session has expired. Sign in again.",
  network_error: "Couldn't reach the server. Check your connection and try again.",
  stream_ended: "The answer was cut off before it finished. Try again.",
};

/** Plain-language text for an AI error code; unknown codes use the fallback. */
export function aiErrorMessage(code: string | undefined | null, fallback = "Something went wrong. Please try again."): string {
  if (code && Object.prototype.hasOwnProperty.call(AI_ERROR_MESSAGES, code)) return AI_ERROR_MESSAGES[code]!;
  return fallback;
}

/** Whether trying the same request again later can succeed without changing anything. */
export function isRetryableAiError(code: string | undefined | null): boolean {
  return code === "ai_busy" || code === "ai_unavailable" || code === "rate_limited" || code === "network_error" || code === "stream_ended";
}

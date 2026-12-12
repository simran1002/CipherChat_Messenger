import { describe, expect, it } from "vitest";
import { aiErrorMessage, isRetryableAiError, isRetryableSendError, sendErrorMessage } from "./errorMessages";

describe("sendErrorMessage", () => {
  it("maps every ack error code to a distinct readable sentence", () => {
    const codes = ["rate_limited", "invalid_message", "forbidden", "not_participant", "replayed_counter", "server_error"];
    const texts = codes.map(sendErrorMessage);
    for (const t of texts) {
      expect(t).toMatch(/[a-z]/); // words, not the raw code
      expect(t).not.toMatch(/_/);
    }
    expect(new Set(texts).size).toBe(codes.length);
  });

  it("explains rate limiting and membership refusals in the user's terms", () => {
    expect(sendErrorMessage("rate_limited")).toMatch(/slow down/i);
    expect(sendErrorMessage("forbidden")).toMatch(/not a member/i);
    expect(sendErrorMessage("invalid_message")).toMatch(/couldn't be sent/i);
  });

  it("falls back to a generic message for unknown or missing codes", () => {
    expect(sendErrorMessage(undefined)).toMatch(/failed to send/i);
    expect(sendErrorMessage(null)).toMatch(/failed to send/i);
    expect(sendErrorMessage("something_new")).toMatch(/failed to send/i);
  });
});

describe("isRetryableSendError", () => {
  it("keeps the bubble (tap to retry) for rate limits, server errors and transport failures", () => {
    expect(isRetryableSendError("rate_limited")).toBe(true);
    expect(isRetryableSendError("server_error")).toBe(true);
    expect(isRetryableSendError(undefined)).toBe(true);
  });

  it("removes the bubble for refusals a retry cannot fix", () => {
    expect(isRetryableSendError("forbidden")).toBe(false);
    expect(isRetryableSendError("invalid_message")).toBe(false);
  });
});

describe("aiErrorMessage", () => {
  const codes = ["ai_busy", "ai_unavailable", "ai_not_configured", "rate_limited", "embeddings_not_configured"];

  it("maps each AI error code to its own plain-language sentence", () => {
    const texts = codes.map((c) => aiErrorMessage(c));
    for (const t of texts) {
      expect(t).toMatch(/[a-z]/);
      expect(t).not.toMatch(/_/); // words, never the raw code
    }
    expect(new Set(texts).size).toBe(codes.length);
    expect(aiErrorMessage("ai_busy")).toMatch(/try again/i);
    expect(aiErrorMessage("ai_not_configured")).toMatch(/administrator/i);
    expect(aiErrorMessage("embeddings_not_configured")).toMatch(/meaning/i);
  });

  it("uses the caller's fallback for unknown, missing and prototype-named codes", () => {
    expect(aiErrorMessage("http_500", "Couldn't answer.")).toBe("Couldn't answer.");
    expect(aiErrorMessage(undefined)).toMatch(/something went wrong/i);
    expect(aiErrorMessage("toString", "fallback")).toBe("fallback");
  });

  it("only calls transient failures retryable", () => {
    expect(isRetryableAiError("ai_busy")).toBe(true);
    expect(isRetryableAiError("rate_limited")).toBe(true);
    expect(isRetryableAiError("ai_not_configured")).toBe(false);
    expect(isRetryableAiError("forbidden")).toBe(false);
  });
});

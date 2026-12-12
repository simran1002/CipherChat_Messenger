/**
 * AI module — what a language model does for <em>rooms</em>, which the server can read by design:
 * streamed answers from a room's history with citations, summaries, digests of unread messages, hybrid
 * (keyword and meaning) search, draft assistance, a tool-using assistant, and a tool endpoint for
 * external agents. It owns one table, the semantic index, and reads room content only through the
 * chatroom module on behalf of the calling user.
 *
 * <p>Direct messages never reach this module: they are end-to-end encrypted and the server has nothing
 * to send. The models are whatever the operator points the configuration at — by default nothing, in
 * which case every feature reports itself unavailable — and each upstream sits behind its own circuit
 * breaker, so a model outage costs these endpoints a 503 and nothing else in the application anything.
 */
@org.springframework.modulith.ApplicationModule(displayName = "AI platform", allowedDependencies = "chatroom")
package com.cipherchat.ai;

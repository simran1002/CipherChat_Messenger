package com.cipherchat.ai;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.cipherchat.ai.RoomIntelligence.Digest;
import com.cipherchat.ai.RoomIntelligence.Question;
import com.cipherchat.ai.RoomIntelligence.Source;
import com.cipherchat.chatroom.ChatroomDtos.MessageView;
import com.cipherchat.chatroom.ChatroomDtos.RoomView;
import com.cipherchat.chatroom.ChatroomService;
import com.cipherchat.chatroom.MessageService;
import com.cipherchat.shared.api.ApiException;
import com.cipherchat.shared.events.AuditEvents.Audited;
import com.cipherchat.shared.events.AuditPublisher;
import com.cipherchat.shared.infra.RedisRateLimiter;
import com.cipherchat.shared.security.CurrentUser;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

import tools.jackson.databind.ObjectMapper;

/**
 * The AI platform's HTTP surface (contract: {@code docs/AI_PLATFORM.md}): capability discovery, streamed
 * answers, digests, hybrid search and draft assistance — for <em>rooms</em>, which the server can read by
 * design. Direct messages never reach this controller.
 *
 * <p>Streaming endpoints answer {@code text/event-stream}. Everything that can be refused — a bad request,
 * no access to the room, the rate limit, no model configured, no free generation slot — is refused
 * <em>before</em> the stream opens, as an ordinary problem document with an HTTP status. Once the stream is
 * open the status is already 200, so a later failure is reported as a final {@code error} event; a stream
 * always ends with exactly one {@code done} or {@code error}.
 */
@RestController
@RequestMapping("/api/v1/ai")
@Tag(name = "AI platform", description = "Capability status, streamed room Q&A with citations, catch-up digests, hybrid search, draft assistance, assistant")
public class AiPlatformController {

    private static final Logger log = LoggerFactory.getLogger(AiPlatformController.class);
    private static final String NOTHING_FOUND = "I could not find anything about that in this room's history.";

    public record AskRequest(String question) {
    }

    public record SummarizeRequest(Integer limit) {
    }

    public record CatchUpRequest(List<UUID> roomIds) {
    }

    public record ComposeRequest(String text, String action, String targetLanguage) {
    }

    public record AssistantRequest(List<Assistant.Turn> messages) {
    }

    public record SearchHit(String messageId, String roomId, String roomName, long sequenceNumber, String sender,
                            Instant createdAt, String snippet, double score, String matched) {
    }

    public record SearchResponse(String mode, String query, List<SearchHit> hits) {
    }

    /** What one streaming endpoint does once admitted; the map it returns is merged into the {@code done} event. */
    @FunctionalInterface
    private interface StreamBody {
        Map<String, Object> run(SseOut out, AiGate.Permit permit);
    }

    private final LlmClient llm;
    private final EmbeddingClient embeddings;
    private final SemanticIndex index;
    private final RoomIntelligence intelligence;
    private final Assistant assistant;
    private final AiGate gate;
    private final ChatroomService rooms;
    private final MessageService messages;
    private final RedisRateLimiter rateLimiter;
    private final AuditPublisher audit;
    private final ObjectMapper json;

    public AiPlatformController(LlmClient llm, EmbeddingClient embeddings, SemanticIndex index, RoomIntelligence intelligence,
                                Assistant assistant, AiGate gate, ChatroomService rooms, MessageService messages,
                                RedisRateLimiter rateLimiter, AuditPublisher audit, ObjectMapper json) {
        this.llm = llm;
        this.embeddings = embeddings;
        this.index = index;
        this.intelligence = intelligence;
        this.assistant = assistant;
        this.gate = gate;
        this.rooms = rooms;
        this.messages = messages;
        this.rateLimiter = rateLimiter;
        this.audit = audit;
        this.json = json;
    }

    // ── capability discovery ─────────────────────────────────────────────────

    @GetMapping("/status")
    @Operation(summary = "Which AI features are usable right now; clients show only those")
    public Map<String, Object> status() {
        CurrentUser.id();
        boolean chat = llm.configured();
        boolean semantic = index.available();
        SemanticIndex.Stats stats = semantic ? index.stats() : new SemanticIndex.Stats(0, 0);
        List<String> features = new ArrayList<>(List.of("search"));
        if (chat) features.addAll(List.of("summarize", "catch-up", "compose", "ask", "assistant"));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("chat", chat);
        out.put("embeddings", semantic);
        out.put("model", chat ? llm.model() : null);
        out.put("embeddingModel", semantic ? embeddings.model() : null);
        out.put("indexed", Map.of("messages", stats.messages(), "pending", stats.pending()));
        out.put("features", features);
        return out;
    }

    // ── streamed answers ─────────────────────────────────────────────────────

    @PostMapping("/rooms/{roomId}/ask")
    @Operation(summary = "Answer a question from the room's history, streamed, citing the messages it used")
    public void ask(@PathVariable UUID roomId, @RequestBody(required = false) AskRequest body,
                    HttpServletRequest request, HttpServletResponse response) {
        UUID userId = gate.throttle();
        String question = body == null || body.question() == null ? "" : body.question().strip();
        if (question.length() < 3 || question.length() > 500) {
            throw ApiException.badRequest("invalid_question", "The question must be between 3 and 500 characters.");
        }
        llm.requireConfigured();
        String roomName = rooms.assertAccess(roomId, userId).getName();
        Question prepared = intelligence.ask(userId, roomId, roomName, question);
        audit(userId, "ai.ask", roomId, Map.of("sources", prepared.sources().size()), request);

        if (prepared.request() == null) {
            // Nothing retrieved: say so without spending a generation on it, and without inviting a guess.
            SseOut out = SseOut.open(response, json);
            try {
                out.send("sources", Map.of("sources", List.of()));
                out.send("token", Map.of("t", NOTHING_FOUND));
                out.send("done", done(0, 0, 0, Map.of("citations", List.of())));
            } catch (StreamAborted gone) {
                // the reader left; nothing to clean up
            }
            return;
        }
        stream("ask", response, (out, permit) -> {
            out.send("sources", Map.of("sources", prepared.sources()));
            LlmClient.Result result = llm.stream(prepared.request(), token -> {
                permit.firstToken();
                out.send("token", Map.of("t", token));
            });
            permit.tokens(result);
            return Map.of("citations", RoomIntelligence.citations(result.content(), prepared.sources()));
        });
    }

    @PostMapping("/rooms/{roomId}/summarize/stream")
    @Operation(summary = "Summarise the last N text messages of a room, streamed")
    public void summarizeStream(@PathVariable UUID roomId, @RequestBody(required = false) SummarizeRequest body,
                                HttpServletRequest request, HttpServletResponse response) {
        UUID userId = gate.throttle();
        int limit = body == null || body.limit() == null ? 50 : Math.min(Math.max(body.limit(), 1), 100);
        llm.requireConfigured();
        LlmClient.Request prepared = intelligence.summary(userId, roomId, limit);
        audit(userId, "ai.summarize", roomId, Map.of("limit", limit), request);

        if (prepared == null) {
            SseOut out = SseOut.open(response, json);
            try {
                out.send("token", Map.of("t", "No messages to summarize yet."));
                out.send("done", done(0, 0, 0, Map.of()));
            } catch (StreamAborted gone) {
                // the reader left
            }
            return;
        }
        stream("summarize", response, (out, permit) -> {
            LlmClient.Result result = llm.stream(prepared, token -> {
                permit.firstToken();
                out.send("token", Map.of("t", token));
            });
            permit.tokens(result);
            return Map.of();
        });
    }

    @PostMapping("/catch-up")
    @Operation(summary = "Digest the caller's unread messages, one event per room as each completes")
    public void catchUp(@RequestBody(required = false) CatchUpRequest body, HttpServletRequest request, HttpServletResponse response) {
        UUID userId = gate.throttle();
        llm.requireConfigured();
        List<RoomView> visible = rooms.listFor(userId);
        List<RoomView> chosen;
        if (body != null && body.roomIds() != null && !body.roomIds().isEmpty()) {
            List<String> wanted = body.roomIds().stream().limit(8).map(UUID::toString).toList();
            // In the order asked for; an id the caller cannot read simply does not appear.
            chosen = visible.stream().filter(r -> wanted.contains(r.id())).sorted(Comparator.comparingInt(r -> wanted.indexOf(r.id()))).toList();
        } else {
            chosen = visible.stream().filter(r -> r.unreadCount() > 0)
                    .sorted(Comparator.comparingLong(RoomView::unreadCount).reversed()).limit(8).toList();
        }
        audit(userId, "ai.catch_up", null, Map.of("rooms", chosen.size()), request);

        if (chosen.isEmpty()) {
            SseOut out = SseOut.open(response, json);
            try {
                out.send("done", done(0, 0, 0, Map.of("rooms", 0)));
            } catch (StreamAborted gone) {
                // the reader left
            }
            return;
        }
        stream("catch-up", response, (out, permit) -> {
            for (RoomView room : chosen) {
                UUID roomId = UUID.fromString(room.id());
                Digest digest;
                try {
                    digest = intelligence.digest(userId, roomId, room.name(), permit);
                } catch (ApiException e) {
                    // One room failing (the model timed out on it) must not cost the reader the others.
                    digest = Digest.failed(roomId, room.name(), room.unreadCount(), e.code());
                }
                out.send("room", digest);
            }
            return Map.of("rooms", chosen.size());
        });
    }

    @PostMapping("/assistant")
    @Operation(summary = "Tool-using assistant over the caller's rooms, streamed; tools are read-only")
    public void assistant(@RequestBody(required = false) AssistantRequest body, HttpServletRequest request, HttpServletResponse response) {
        UUID userId = gate.throttle();
        List<Assistant.Turn> turns = body == null || body.messages() == null ? List.of() : body.messages();
        if (turns.isEmpty() || turns.size() > 20) throw ApiException.badRequest("invalid_messages", "Send between 1 and 20 messages.");
        for (Assistant.Turn t : turns) {
            boolean role = t != null && ("user".equals(t.role()) || "assistant".equals(t.role()));
            if (!role || t.content() == null || t.content().isBlank() || t.content().length() > 4_000) {
                throw ApiException.badRequest("invalid_messages", "Each message needs a role of user or assistant and 1 to 4000 characters of content.");
            }
        }
        if (!"user".equals(turns.getLast().role())) throw ApiException.badRequest("invalid_messages", "The last message must be from the user.");
        llm.requireConfigured();
        audit(userId, "ai.assistant", null, Map.of("turns", turns.size()), request);

        stream("assistant", response, (out, permit) -> Map.of("citations", assistant.run(userId, turns, out, permit)));
    }

    // ── search and drafting ──────────────────────────────────────────────────

    @GetMapping("/search")
    @Operation(summary = "Search room messages by keyword, by meaning, or both (reciprocal-rank fusion)")
    public SearchResponse search(@RequestParam String q, @RequestParam(required = false) UUID roomId,
                                 @RequestParam(defaultValue = "hybrid") String mode, @RequestParam(defaultValue = "20") int limit) {
        UUID userId = CurrentUser.id();
        // Its own, larger budget: search runs as people type and must not eat the budget for generations.
        if (!rateLimiter.tryAcquire("rl:search:" + userId, 120, 2.0)) throw ApiException.tooManyRequests("Too many searches, please slow down.");
        String query = q == null ? "" : q.strip();
        if (query.length() < 2 || query.length() > 200) throw ApiException.badRequest("invalid_question", "The query must be between 2 and 200 characters.");
        SemanticIndex.Mode requested;
        try {
            requested = SemanticIndex.Mode.valueOf(mode);
        } catch (IllegalArgumentException e) {
            throw ApiException.badRequest("invalid_parameter", "mode must be hybrid, keyword or semantic.");
        }
        Map<UUID, String> scope = rooms.readableRooms(userId);
        if (roomId != null) scope = Map.of(roomId, rooms.assertAccess(roomId, userId).getName());

        SemanticIndex.Mode ran = index.effective(requested);
        List<SemanticIndex.Hit> hits;
        try {
            hits = index.search(query, scope.keySet(), ran, limit);
        } catch (ApiException e) {
            // The embedding server is down: search still answers, by keyword, and says so.
            if (ran == SemanticIndex.Mode.keyword || e.status() != HttpStatus.SERVICE_UNAVAILABLE) throw e;
            ran = SemanticIndex.Mode.keyword;
            hits = index.search(query, scope.keySet(), ran, limit);
        }
        Map<String, SemanticIndex.Hit> byId = new LinkedHashMap<>();
        for (SemanticIndex.Hit h : hits) byId.put(String.valueOf(h.messageId()), h);
        List<SearchHit> out = new ArrayList<>();
        for (MessageView v : messages.viewsReadableBy(userId, hits.stream().map(SemanticIndex.Hit::messageId).toList())) {
            SemanticIndex.Hit h = byId.get(v.id());
            Source s = RoomIntelligence.source(0, v, scope.get(UUID.fromString(v.chatroomId())));
            out.add(new SearchHit(s.messageId(), s.roomId(), s.roomName(), s.sequenceNumber(), s.sender(), s.createdAt(), s.snippet(),
                    h.score(), h.keyword() && h.semantic() ? "both" : h.semantic() ? "semantic" : "keyword"));
        }
        return new SearchResponse(ran.name(), query, out);
    }

    @PostMapping("/compose")
    @Operation(summary = "Rewrite, shorten, change the tone of, correct or translate a draft; the draft is not stored")
    public Map<String, String> compose(@RequestBody(required = false) ComposeRequest body) {
        gate.throttle();
        String text = body == null || body.text() == null ? "" : body.text().strip();
        if (text.isEmpty() || text.length() > 2_000) throw ApiException.badRequest("invalid_text", "The draft must be between 1 and 2000 characters.");
        if (body.action() == null) throw ApiException.badRequest("invalid_action", "action is required.");
        llm.requireConfigured();
        try (AiGate.Permit permit = gate.enter("compose")) {
            String result = intelligence.compose(text, body.action(), body.targetLanguage(), permit);
            permit.outcome("ok");
            return Map.of("text", result);
        }
    }

    // ── plumbing ─────────────────────────────────────────────────────────────

    private void stream(String feature, HttpServletResponse response, StreamBody body) {
        AiGate.Permit permit = gate.enter(feature);              // 503 ai_busy while the response can still carry a status
        try (permit) {
            SseOut out = SseOut.open(response, json);
            try {
                Map<String, Object> extra = body.run(out, permit);
                permit.outcome("ok");
                out.send("done", done(permit.elapsedMillis(), permit.promptTokens(), permit.completionTokens(), extra));
            } catch (StreamAborted gone) {
                permit.outcome("aborted");
            } catch (ApiException e) {
                permit.outcome(e.code());
                fail(out, e.code(), e.getMessage());
            } catch (RuntimeException e) {
                log.error("AI stream failed feature={}", feature, e);
                fail(out, "server_error", "Something went wrong on our side.");
            }
        } catch (StreamAborted gone) {
            // the reader left before the stream could open
        }
    }

    private static void fail(SseOut out, String code, String message) {
        try {
            out.send("error", Map.of("code", code, "message", message));
        } catch (StreamAborted gone) {
            // nobody left to tell
        }
    }

    private Map<String, Object> done(long millis, int promptTokens, int completionTokens, Map<String, Object> extra) {
        Map<String, Object> done = new LinkedHashMap<>();
        done.put("ms", millis);
        done.put("promptTokens", promptTokens);
        done.put("completionTokens", completionTokens);
        done.put("model", llm.model());
        done.putAll(extra);
        return done;
    }

    /** Who used which feature on which room — never the question, the text or the answer. */
    private void audit(UUID userId, String action, UUID roomId, Map<String, Object> details, HttpServletRequest request) {
        audit.publishDetached(Audited.of(userId, action, roomId == null ? "user" : "room",
                roomId == null ? userId.toString() : roomId.toString(), details, request.getRemoteAddr()));
    }
}

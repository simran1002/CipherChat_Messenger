package com.cipherchat.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.cipherchat.FakeModelServer;
import com.cipherchat.shared.api.ApiException;

import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry;
import io.github.resilience4j.retry.RetryConfig;
import io.github.resilience4j.retry.RetryRegistry;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * The model client against a real HTTP server that speaks the chat-completions wire format: what goes on
 * the wire, how a streamed answer is assembled, and which failures are retried, counted, or neither.
 * The breaker and retry are configured as in {@code application.yaml}.
 */
class LlmClientTest {

    private final FakeModelServer model = FakeModelServer.instance();
    private final ObjectMapper json = new ObjectMapper();
    private CircuitBreakerRegistry breakers;
    private LlmClient client;

    @BeforeEach
    void setUp() {
        model.reset();
        breakers = CircuitBreakerRegistry.of(CircuitBreakerConfig.custom()
                .slidingWindowType(CircuitBreakerConfig.SlidingWindowType.COUNT_BASED).slidingWindowSize(10).minimumNumberOfCalls(5)
                .failureRateThreshold(50).waitDurationInOpenState(Duration.ofSeconds(30))
                .ignoreExceptions(RequestRejected.class, StreamAborted.class, ApiException.class).build());
        client = client(model.baseUrl());
    }

    private LlmClient client(String baseUrl) {
        RetryRegistry retries = RetryRegistry.of(RetryConfig.custom().maxAttempts(2).waitDuration(Duration.ofMillis(10))
                .retryExceptions(UpstreamFailure.class).ignoreExceptions(RequestRejected.class).build());
        var props = new LlmClient.Properties(baseUrl, baseUrl == null ? null : FakeModelServer.CHAT_MODEL, null, 20, 2,
                Duration.ofSeconds(10), 12_000, new LlmClient.Properties.Embedding(null, null, null, "", 0.5));
        return new LlmClient(props, json, breakers, retries);
    }

    private CircuitBreaker breaker() {
        return breakers.circuitBreaker(LlmClient.CIRCUIT);
    }

    private static LlmClient.Request ask(String text) {
        return LlmClient.Request.of(List.of(LlmClient.Message.system("be brief"), LlmClient.Message.user(text)), 64);
    }

    @Test
    void notConfiguredIsReportedAsSuch_andNeverReachesTheBreaker() {
        LlmClient unconfigured = client(null);
        // More calls than the breaker's minimum: were they counted, the clear "not configured" would turn
        // into a misleading "temporarily unavailable" for the next thirty seconds.
        for (int i = 0; i < 8; i++) {
            assertThatThrownBy(() -> unconfigured.complete("hello", 10))
                    .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("ai_not_configured"));
        }
        assertThat(unconfigured.configured()).isFalse();
        assertThat(breaker().getMetrics().getNumberOfBufferedCalls()).isZero();
        assertThat(model.chatRequests()).isEmpty();
    }

    @Test
    void aBlockingCallSendsTheConversation_andReadsTheAnswerAndTheTokenCounts() {
        model.script("Forty-two.");

        LlmClient.Result result = client.chat(ask("what is six times seven?"));

        assertThat(result.content()).isEqualTo("Forty-two.");
        assertThat(result.wantsTools()).isFalse();
        assertThat(result.promptTokens()).isEqualTo(11);
        assertThat(result.completionTokens()).isEqualTo(7);
        JsonNode sent = json.readTree(model.chatRequests().getFirst());
        assertThat(sent.path("model").asString()).isEqualTo(FakeModelServer.CHAT_MODEL);
        assertThat(sent.path("max_tokens").asInt()).isEqualTo(64);
        assertThat(sent.path("messages").get(0).path("role").asString()).isEqualTo("system");
        assertThat(sent.path("messages").get(1).path("content").asString()).isEqualTo("what is six times seven?");
        assertThat(sent.has("stream")).isFalse();
        assertThat(sent.has("tools")).isFalse();
    }

    @Test
    void aStreamedCallDeliversFragmentsInOrder_andReturnsTheWholeAnswer() {
        model.script("one two three four");
        List<String> fragments = new ArrayList<>();

        LlmClient.Result result = client.stream(ask("count"), fragments::add);

        assertThat(fragments).containsExactly("one ", "two ", "three ", "four");
        assertThat(result.content()).isEqualTo("one two three four");
        assertThat(result.completionTokens()).isEqualTo(7);
        assertThat(json.readTree(model.chatRequests().getFirst()).path("stream").asBoolean()).isTrue();
    }

    @Test
    void toolsGoOnTheWire_andACallSplitAcrossChunksIsReassembled() {
        LlmClient.Tool search = new LlmClient.Tool("search_messages", "Search messages",
                Map.of("type", "object", "properties", Map.of("query", Map.of("type", "string")), "required", List.of("query")));
        List<String> fragments = new ArrayList<>();

        LlmClient.Result streamed = client.stream(ask("find the \"launch\" date").withTools(List.of(search)), fragments::add);

        assertThat(fragments).isEmpty();
        assertThat(streamed.wantsTools()).isTrue();
        assertThat(streamed.toolCalls()).hasSize(1);
        assertThat(streamed.toolCalls().getFirst().name()).isEqualTo("search_messages");
        assertThat(json.readTree(streamed.toolCalls().getFirst().arguments()).path("query").asString()).isEqualTo("find the \"launch\" date");
        JsonNode sent = json.readTree(model.chatRequests().getFirst());
        assertThat(sent.path("tools").get(0).path("function").path("name").asString()).isEqualTo("search_messages");
        assertThat(sent.path("tools").get(0).path("function").path("parameters").path("required").toString()).isEqualTo("[\"query\"]");

        LlmClient.Result blocking = client.chat(ask("again").withTools(List.of(search)));
        assertThat(blocking.toolCalls().getFirst().id()).isEqualTo("call_1");

        // The follow-up turn carries the request and its result back in the shape the protocol requires.
        List<LlmClient.Message> next = List.of(LlmClient.Message.user("again"), LlmClient.Message.toolRequest(blocking.toolCalls()),
                LlmClient.Message.toolResult("call_1", "{\"messages\":[]}"));
        client.chat(LlmClient.Request.of(next, 32).withTools(List.of(search)));
        JsonNode followUp = json.readTree(model.chatRequests().getLast());
        assertThat(followUp.path("messages").get(1).path("tool_calls").get(0).path("function").path("name").asString()).isEqualTo("search_messages");
        assertThat(followUp.path("messages").get(2).path("role").asString()).isEqualTo("tool");
        assertThat(followUp.path("messages").get(2).path("tool_call_id").asString()).isEqualTo("call_1");
    }

    @Test
    void aSchemaConstrainsTheAnswerFormat() {
        client.chat(ask("digest").withSchema(Map.of("type", "object", "properties", Map.of("summary", Map.of("type", "string")))));

        JsonNode format = json.readTree(model.chatRequests().getFirst()).path("response_format");
        assertThat(format.path("type").asString()).isEqualTo("json_schema");
        assertThat(format.path("json_schema").path("schema").path("properties").has("summary")).isTrue();
    }

    @Test
    void aServerErrorIsRetriedOnce() {
        model.failNextChat(1, 503);
        model.script("recovered");

        assertThat(client.complete("hello", 10)).isEqualTo("recovered");
        assertThat(model.chatRequests()).hasSize(2);
    }

    @Test
    void aRejectedRequestIsNeitherRetriedNorCountedAgainstTheServersHealth() {
        model.failNextChat(1, 400);

        assertThatThrownBy(() -> client.complete("far too long for the context", 10))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("ai_unavailable"));
        assertThat(model.chatRequests()).hasSize(1);
        assertThat(breaker().getMetrics().getNumberOfFailedCalls()).isZero();
    }

    @Test
    void repeatedFailuresOpenTheBreaker_whichThenFailsFastWithoutTouchingTheNetwork() {
        model.failNextChat(1_000, 500);
        for (int i = 0; i < 5; i++) {
            assertThatThrownBy(() -> client.complete("hello", 10))
                    .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("ai_unavailable"));
        }
        assertThat(breaker().getState()).isEqualTo(CircuitBreaker.State.OPEN);
        int sentSoFar = model.chatRequests().size();

        assertThatThrownBy(() -> client.complete("hello", 10))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("ai_unavailable"));
        assertThat(model.chatRequests()).hasSize(sentSoFar);
    }

    @Test
    void aStreamIsNeverRetried_andAReaderWhoLeavesIsNotAFailureOfTheServer() {
        model.failNextChat(1, 500);
        assertThatThrownBy(() -> client.stream(ask("hello"), t -> { }))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("ai_unavailable"));
        assertThat(model.chatRequests()).as("no second attempt: the reader may already hold half an answer").hasSize(1);
        assertThat(breaker().getMetrics().getNumberOfFailedCalls()).isEqualTo(1);

        model.script("one two three");
        List<String> seen = new ArrayList<>();
        assertThatThrownBy(() -> client.stream(ask("hello"), t -> {
            seen.add(t);
            throw new StreamAborted(null);
        })).isInstanceOf(StreamAborted.class);
        assertThat(seen).as("generation stops at the first fragment the reader refused").containsExactly("one ");
        assertThat(breaker().getMetrics().getNumberOfFailedCalls()).isEqualTo(1);
    }

    @Test
    void anUnreachableServerIsReportedAsUnavailable() {
        LlmClient nowhere = client("http://127.0.0.1:9");

        assertThatThrownBy(() -> nowhere.complete("hello", 10))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("ai_unavailable"));
    }
}

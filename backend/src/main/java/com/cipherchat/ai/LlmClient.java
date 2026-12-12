package com.cipherchat.ai;

import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.Consumer;
import java.util.function.Supplier;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import com.cipherchat.shared.api.ApiException;

import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry;
import io.github.resilience4j.retry.Retry;
import io.github.resilience4j.retry.RetryRegistry;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Chat-completions client — no SDK, one endpoint ({@code POST {AI_BASE_URL}/v1/chat/completions}),
 * explicit timeouts. The wire format is the de-facto standard that self-hosted servers (llama.cpp,
 * vLLM, Ollama, LM Studio) and most hosted providers speak, so an operator points {@code AI_BASE_URL}
 * at whatever they run.
 *
 * <p>Three shapes of call: a blocking completion, a streamed completion that hands tokens to the
 * caller as they are generated, and either of them with tool definitions or a JSON schema the answer
 * must satisfy.
 *
 * <p>Resilience: a blocking call is retried once on a timeout, dropped connection or 5xx; a stream is
 * never retried (the reader may already hold half an answer). Both run through one circuit breaker,
 * which opens after 50% failures in the last 10 calls and then answers every caller with an immediate,
 * cheap 503 for 30 s. "Not configured" and "the reader went away" are not failures of the model
 * server and never reach the breaker.
 */
@Component
@EnableConfigurationProperties(LlmClient.Properties.class)
public class LlmClient {

    private static final Logger log = LoggerFactory.getLogger(LlmClient.class);
    static final String CIRCUIT = "llm";

    @ConfigurationProperties("cipherchat.ai")
    public record Properties(String baseUrl, String model, String apiKey,
                             @DefaultValue("20") int requestsPerMinute,
                             @DefaultValue("2") int maxConcurrency,
                             @DefaultValue("PT120S") Duration requestTimeout,
                             @DefaultValue("12000") int contextChars,
                             @DefaultValue Embedding embedding) {

        /**
         * {@code queryPrefix}: some embedding models want an instruction in front of a search query (not of a document).
         * {@code minSimilarity}: cosine similarity below which a message is not considered related to a query at all.
         */
        public record Embedding(String baseUrl, String model, String apiKey, @DefaultValue("") String queryPrefix,
                                @DefaultValue("0.5") double minSimilarity) {
            boolean configured() {
                return baseUrl != null && !baseUrl.isBlank() && model != null && !model.isBlank();
            }
        }

        boolean configured() {
            return baseUrl != null && !baseUrl.isBlank() && model != null && !model.isBlank();
        }
    }

    /** A tool invocation the model asked for; {@code arguments} is the JSON text it produced, unparsed. */
    public record ToolCall(String id, String name, String arguments) {
    }

    /** A function the model may call; {@code parameters} is a JSON schema. */
    public record Tool(String name, String description, Map<String, Object> parameters) {
    }

    public record Message(String role, String content, List<ToolCall> toolCalls, String toolCallId) {

        public static Message system(String text) {
            return new Message("system", text, null, null);
        }

        public static Message user(String text) {
            return new Message("user", text, null, null);
        }

        public static Message assistant(String text) {
            return new Message("assistant", text, null, null);
        }

        /** The assistant turn that requested tools; it must precede the tool results that answer it. */
        public static Message toolRequest(List<ToolCall> calls) {
            return new Message("assistant", null, calls, null);
        }

        public static Message toolResult(String toolCallId, String content) {
            return new Message("tool", content, null, toolCallId);
        }

        Map<String, Object> wire() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("role", role);
            m.put("content", content == null ? "" : content);
            if (toolCalls != null && !toolCalls.isEmpty()) {
                m.put("tool_calls", toolCalls.stream().map(c -> Map.of("id", c.id(), "type", "function",
                        "function", Map.of("name", c.name(), "arguments", c.arguments()))).toList());
            }
            if (toolCallId != null) m.put("tool_call_id", toolCallId);
            return m;
        }
    }

    /** {@code jsonSchema}: when set, the answer is constrained to JSON matching it. Not combined with tools. */
    public record Request(List<Message> messages, int maxTokens, double temperature, List<Tool> tools, Map<String, Object> jsonSchema) {

        public static Request of(List<Message> messages, int maxTokens) {
            return new Request(messages, maxTokens, 0.2, List.of(), null);
        }

        public Request withTools(List<Tool> t) {
            return new Request(messages, maxTokens, temperature, t, null);
        }

        public Request withSchema(Map<String, Object> schema) {
            return new Request(messages, maxTokens, temperature, List.of(), schema);
        }
    }

    /** Token counts are what the server reported; zero when it reported none. */
    public record Result(String content, List<ToolCall> toolCalls, int promptTokens, int completionTokens) {
        public boolean wantsTools() {
            return !toolCalls.isEmpty();
        }
    }

    private final Properties props;
    private final ModelEndpoint endpoint;
    private final ObjectMapper json;
    private final CircuitBreaker breaker;
    private final Retry retry;

    public LlmClient(Properties props, ObjectMapper json, CircuitBreakerRegistry breakers, RetryRegistry retries) {
        this.props = props;
        this.json = json;
        this.endpoint = new ModelEndpoint(props.configured() ? props.baseUrl() : null, props.apiKey(), props.requestTimeout());
        this.breaker = breakers.circuitBreaker(CIRCUIT);
        this.retry = retries.retry(CIRCUIT);
    }

    public boolean configured() {
        return props.configured();
    }

    public String model() {
        return props.model();
    }

    /** One user prompt in, text out. */
    public String complete(String prompt, int maxTokens) {
        return chat(Request.of(List.of(Message.user(prompt)), maxTokens)).content();
    }

    public Result chat(Request request) {
        requireConfigured();
        String body = json.writeValueAsString(wire(request, false));
        return guarded(true, () -> parse(endpoint.post("/v1/chat/completions", body)));
    }

    /**
     * Streamed completion: {@code onToken} receives each fragment of the answer as it is generated, on the
     * calling thread. If {@code onToken} throws {@link StreamAborted} the upstream connection is closed —
     * which stops generation on the server — and the exception propagates. The returned result holds the whole
     * answer, any tool calls, and the token counts.
     */
    public Result stream(Request request, Consumer<String> onToken) {
        requireConfigured();
        String body = json.writeValueAsString(wire(request, true));
        return guarded(false, () -> {
            StringBuilder content = new StringBuilder();
            Map<Integer, String[]> calls = new TreeMap<>();      // index → {id, name, arguments}, assembled from deltas
            int[] usage = new int[2];
            endpoint.stream("/v1/chat/completions", body, data -> {
                JsonNode chunk = json.readTree(data);
                JsonNode u = chunk.path("usage");
                if (u.isObject()) {
                    usage[0] = u.path("prompt_tokens").asInt(usage[0]);
                    usage[1] = u.path("completion_tokens").asInt(usage[1]);
                }
                JsonNode delta = chunk.path("choices").path(0).path("delta");
                JsonNode text = delta.path("content");
                if (text.isString() && !text.asString().isEmpty()) {
                    content.append(text.asString());
                    onToken.accept(text.asString());
                }
                for (JsonNode c : delta.path("tool_calls")) {
                    String[] acc = calls.computeIfAbsent(c.path("index").asInt(0), i -> new String[] {"", "", ""});
                    if (c.path("id").isString()) acc[0] = c.path("id").asString();
                    JsonNode fn = c.path("function");
                    if (fn.path("name").isString()) acc[1] += fn.path("name").asString();
                    if (fn.path("arguments").isString()) acc[2] += fn.path("arguments").asString();
                }
            });
            List<ToolCall> toolCalls = new ArrayList<>();
            calls.forEach((i, acc) -> {
                if (!acc[1].isBlank()) toolCalls.add(new ToolCall(acc[0].isBlank() ? "call_" + i : acc[0], acc[1], acc[2].isBlank() ? "{}" : acc[2]));
            });
            return new Result(content.toString(), toolCalls, usage[0], usage[1]);
        });
    }

    // ── wire format ──────────────────────────────────────────────────────────

    private Map<String, Object> wire(Request r, boolean stream) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", props.model());
        body.put("messages", r.messages().stream().map(Message::wire).toList());
        body.put("max_tokens", r.maxTokens());
        body.put("temperature", r.temperature());
        if (r.tools() != null && !r.tools().isEmpty()) {
            body.put("tools", r.tools().stream().map(t -> Map.of("type", "function",
                    "function", Map.of("name", t.name(), "description", t.description(), "parameters", t.parameters()))).toList());
        }
        if (r.jsonSchema() != null) {
            body.put("response_format", Map.of("type", "json_schema",
                    "json_schema", Map.of("name", "result", "strict", true, "schema", r.jsonSchema())));
        }
        if (stream) {
            body.put("stream", true);
            body.put("stream_options", Map.of("include_usage", true));
        }
        return body;
    }

    private Result parse(String responseBody) {
        JsonNode root = json.readTree(responseBody);
        JsonNode message = root.path("choices").path(0).path("message");
        List<ToolCall> toolCalls = new ArrayList<>();
        int i = 0;
        for (JsonNode c : message.path("tool_calls")) {
            JsonNode fn = c.path("function");
            if (!fn.path("name").isString()) continue;
            // Some servers return the arguments as an object rather than as JSON text.
            String args = fn.path("arguments").isString() ? fn.path("arguments").asString() : fn.path("arguments").toString();
            toolCalls.add(new ToolCall(c.path("id").isString() ? c.path("id").asString() : "call_" + i, fn.path("name").asString(),
                    args == null || args.isBlank() ? "{}" : args));
            i++;
        }
        JsonNode content = message.path("content");
        return new Result(content.isString() ? content.asString() : "", toolCalls,
                root.path("usage").path("prompt_tokens").asInt(0), root.path("usage").path("completion_tokens").asInt(0));
    }

    // ── resilience ───────────────────────────────────────────────────────────

    /** 503 {@code ai_not_configured} unless a model endpoint is set; streaming callers check before opening a stream. */
    public void requireConfigured() {
        if (!props.configured()) {
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "ai_not_configured",
                    "AI assist is not configured. Set AI_BASE_URL and AI_MODEL (and AI_API_KEY if the provider needs one) on the backend.");
        }
    }

    private <T> T guarded(boolean retryable, Supplier<T> call) {
        Supplier<T> decorated = CircuitBreaker.decorateSupplier(breaker, call);
        if (retryable) decorated = Retry.decorateSupplier(retry, decorated);
        try {
            return decorated.get();
        } catch (CallNotPermittedException e) {
            log.warn("AI circuit open; rejecting request");
            throw unavailable();
        } catch (StreamAborted | ApiException e) {
            throw e;
        } catch (RuntimeException e) {
            // Upstream failures and unparseable answers alike: the caller cannot do anything about either.
            log.warn("Model call failed cause={}", e.toString());
            throw unavailable();
        }
    }

    static ApiException unavailable() {
        return new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "ai_unavailable", "AI assistant is temporarily unavailable. Try again shortly.");
    }
}

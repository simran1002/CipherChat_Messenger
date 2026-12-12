package com.cipherchat.ai;

import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import com.cipherchat.shared.api.ApiException;

import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Embeddings client: text in, one vector per text out ({@code POST {AI_EMBEDDING_BASE_URL}/v1/embeddings}).
 * Separate from the chat model on purpose — an embedding model is small and fast, runs as its own server,
 * and has its own circuit breaker: a slow chat model must not take search down with it, or the reverse.
 */
@Component
public class EmbeddingClient {

    private static final Logger log = LoggerFactory.getLogger(EmbeddingClient.class);
    static final String CIRCUIT = "embeddings";

    /** The embedding model refused this input (typically: too long for it). The server itself is fine. */
    public static class InputRejected extends RuntimeException {
        InputRejected(Throwable cause) {
            super("The embedding model rejected the input.", cause);
        }
    }

    private final LlmClient.Properties.Embedding props;
    private final ModelEndpoint endpoint;
    private final ObjectMapper json;
    private final CircuitBreaker breaker;

    public EmbeddingClient(LlmClient.Properties props, ObjectMapper json, CircuitBreakerRegistry breakers) {
        this.props = props.embedding();
        this.json = json;
        this.endpoint = new ModelEndpoint(this.props.configured() ? this.props.baseUrl() : null, this.props.apiKey(), props.requestTimeout());
        this.breaker = breakers.circuitBreaker(CIRCUIT);
    }

    public boolean configured() {
        return props.configured();
    }

    public String model() {
        return props.model();
    }

    /** The largest cosine distance at which a message still counts as related to a query. */
    public double maxDistance() {
        return 1 - Math.min(Math.max(props.minSimilarity(), 0), 1);
    }

    /** One vector for a search query, with the model's query instruction in front when one is configured. */
    public float[] embedQuery(String query) {
        // Configuration sources tend to lose a trailing space; the instruction and the query must not run together.
        String prefix = props.queryPrefix() == null ? "" : props.queryPrefix().strip();
        return embed(List.of(prefix.isEmpty() ? query : prefix + " " + query)).getFirst();
    }

    /** Vectors for documents, in input order. */
    public List<float[]> embed(List<String> texts) {
        if (!props.configured()) {
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "embeddings_not_configured",
                    "Semantic search is not configured. Set AI_EMBEDDING_BASE_URL and AI_EMBEDDING_MODEL on the backend.");
        }
        if (texts.isEmpty()) return List.of();
        String body = json.writeValueAsString(Map.of("model", props.model(), "input", texts));
        Supplier<List<float[]>> call = CircuitBreaker.decorateSupplier(breaker, () -> parse(endpoint.post("/v1/embeddings", body), texts.size()));
        try {
            return call.get();
        } catch (CallNotPermittedException e) {
            throw LlmClient.unavailable();
        } catch (RequestRejected e) {
            throw new InputRejected(e);
        } catch (RuntimeException e) {
            log.warn("Embedding call failed cause={}", e.toString());
            throw LlmClient.unavailable();
        }
    }

    private List<float[]> parse(String responseBody, int expected) {
        JsonNode data = json.readTree(responseBody).path("data");
        float[][] out = new float[expected][];
        int position = 0;
        for (JsonNode item : data) {
            // "index" says which input a vector belongs to; servers that omit it answer in input order.
            int index = item.path("index").asInt(position);
            JsonNode values = item.path("embedding");
            if (index < 0 || index >= expected || !values.isArray()) throw new UpstreamFailure("malformed embeddings answer", null);
            float[] vector = new float[values.size()];
            for (int i = 0; i < vector.length; i++) vector[i] = (float) values.get(i).asDouble();
            out[index] = vector;
            position++;
        }
        for (float[] vector : out) {
            if (vector == null || vector.length == 0) throw new UpstreamFailure("embeddings answer is missing a vector", null);
        }
        return List.of(out);
    }
}

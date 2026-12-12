package com.cipherchat.ai;

import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import com.cipherchat.shared.api.ApiException;
import com.cipherchat.shared.infra.RedisRateLimiter;
import com.cipherchat.shared.security.CurrentUser;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;

/**
 * Admission control and bookkeeping for model calls.
 *
 * <p>Two limits, for two different scarcities. The per-user token bucket (shared across replicas through
 * Redis) stops one person from monopolising the model. The per-pod semaphore reflects what the model server
 * can physically do at once: a self-hosted model on CPU serves a couple of generations in parallel, and
 * queueing a tenth behind them only produces a tenth timeout. A caller that cannot get a slot within a few
 * seconds is told to retry ({@code ai_busy}) instead of waiting without bound.
 *
 * <p>The metrics it records are content-free: which feature, how it ended, how long, how many tokens.
 */
@Component
public class AiGate {

    private static final Duration WAIT_FOR_SLOT = Duration.ofSeconds(5);

    private final RedisRateLimiter rateLimiter;
    private final MeterRegistry meters;
    private final Semaphore slots;
    private final int perMinute;

    public AiGate(RedisRateLimiter rateLimiter, MeterRegistry meters, LlmClient.Properties props) {
        this.rateLimiter = rateLimiter;
        this.meters = meters;
        this.slots = new Semaphore(Math.max(1, props.maxConcurrency()), true);
        this.perMinute = Math.max(1, props.requestsPerMinute());
    }

    /** The caller's id, after charging one request to their budget. */
    public UUID throttle() {
        UUID userId = CurrentUser.id();
        if (!rateLimiter.tryAcquire("rl:ai:" + userId, perMinute, perMinute / 60.0)) {
            meters.counter("cipherchat.ai.requests", "feature", "any", "outcome", "rate_limited").increment();
            throw ApiException.tooManyRequests("Too many AI requests, please slow down.");
        }
        return userId;
    }

    /** Takes a generation slot for {@code feature}; close the permit when the model call is over. */
    public Permit enter(String feature) {
        try {
            if (!slots.tryAcquire(WAIT_FOR_SLOT.toMillis(), TimeUnit.MILLISECONDS)) {
                meters.counter("cipherchat.ai.requests", "feature", feature, "outcome", "busy").increment();
                throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "ai_busy", "The model is busy with other requests. Try again in a moment.");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "ai_busy", "The model is busy with other requests. Try again in a moment.");
        }
        return new Permit(feature);
    }

    /** One admitted model interaction. Defaults to the outcome {@code error} until told otherwise. */
    public final class Permit implements AutoCloseable {

        private final String feature;
        private final Timer.Sample sample = Timer.start(meters);
        private final long startedNanos = System.nanoTime();
        private String outcome = "error";
        private boolean firstTokenSeen;
        private boolean closed;
        private int promptTokens;
        private int completionTokens;

        private Permit(String feature) {
            this.feature = feature;
        }

        /** Call when the first fragment of a streamed answer arrives: time-to-first-token is what a reader feels. */
        public void firstToken() {
            if (firstTokenSeen) return;
            firstTokenSeen = true;
            Timer.builder("cipherchat.ai.first.token").tag("feature", feature).register(meters)
                    .record(System.nanoTime() - startedNanos, TimeUnit.NANOSECONDS);
        }

        /** Adds one model call's token counts; a permit may cover several calls. */
        public void tokens(LlmClient.Result result) {
            if (result.promptTokens() > 0) counter("prompt").increment(result.promptTokens());
            if (result.completionTokens() > 0) counter("completion").increment(result.completionTokens());
            promptTokens += Math.max(0, result.promptTokens());
            completionTokens += Math.max(0, result.completionTokens());
        }

        public int promptTokens() {
            return promptTokens;
        }

        public int completionTokens() {
            return completionTokens;
        }

        public void outcome(String value) {
            this.outcome = value;
        }

        public long elapsedMillis() {
            return (System.nanoTime() - startedNanos) / 1_000_000;
        }

        private Counter counter(String kind) {
            return meters.counter("cipherchat.ai.tokens", "feature", feature, "kind", kind);
        }

        @Override
        public void close() {
            if (closed) return;
            closed = true;
            slots.release();
            sample.stop(Timer.builder("cipherchat.ai.latency").tag("feature", feature).register(meters));
            meters.counter("cipherchat.ai.requests", "feature", feature, "outcome", outcome).increment();
        }
    }
}

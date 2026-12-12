package com.cipherchat.ai;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * One model server: where it is, how to authenticate, and the two ways of talking to it — a JSON
 * request with a JSON answer, and a JSON request answered as a stream of server-sent events.
 * Every failure leaves here as an {@link UpstreamFailure}; nothing about HTTP leaks further.
 */
final class ModelEndpoint {

    /** Closes a stream that outlives its deadline; a stalled generation must not hold a request forever. */
    private static final ScheduledExecutorService WATCHDOG = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "ai-stream-watchdog");
        t.setDaemon(true);
        return t;
    });

    private final String base;
    private final String apiKey;
    private final Duration timeout;
    private final HttpClient client;

    ModelEndpoint(String baseUrl, String apiKey, Duration timeout) {
        this.base = baseUrl == null || baseUrl.isBlank() ? null : baseUrl.trim().replaceAll("/+$", "");
        this.apiKey = apiKey == null || apiKey.isBlank() ? null : apiKey.trim();
        this.timeout = timeout;
        // Without a connect timeout a black-holed endpoint would hold the caller for the OS default (minutes).
        this.client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).version(HttpClient.Version.HTTP_1_1).build();
    }

    boolean configured() {
        return base != null;
    }

    /** POST a JSON body, return the JSON answer. */
    String post(String path, String jsonBody) {
        try {
            HttpResponse<String> res = client.send(request(path, jsonBody, "application/json"), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            check(res.statusCode());
            return res.body();
        } catch (IOException e) {
            throw new UpstreamFailure("model server unreachable: " + e, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new UpstreamFailure("interrupted while waiting for the model server", e);
        }
    }

    /**
     * POST a JSON body and hand each {@code data:} payload of the event stream to {@code onData}, in order,
     * until the stream ends. The whole exchange is bounded by the request timeout. If {@code onData} throws,
     * the connection is closed (which stops generation on the server) and the exception propagates unchanged.
     */
    void stream(String path, String jsonBody, Consumer<String> onData) {
        AtomicBoolean timedOut = new AtomicBoolean();
        ScheduledFuture<?> deadline = null;
        try {
            HttpResponse<InputStream> res = client.send(request(path, jsonBody, "text/event-stream"), HttpResponse.BodyHandlers.ofInputStream());
            InputStream body = res.body();
            deadline = WATCHDOG.schedule(() -> {
                timedOut.set(true);
                closeQuietly(body);
            }, timeout.toMillis(), TimeUnit.MILLISECONDS);
            try (body; BufferedReader lines = new BufferedReader(new InputStreamReader(body, StandardCharsets.UTF_8))) {
                check(res.statusCode());
                String line;
                while ((line = lines.readLine()) != null) {
                    if (!line.startsWith("data:")) continue;          // comments, event names and blank separators
                    String data = line.substring(5).trim();
                    if (data.equals("[DONE]")) return;
                    if (!data.isEmpty()) onData.accept(data);
                }
            }
        } catch (IOException e) {
            throw new UpstreamFailure(timedOut.get() ? "model server stream exceeded " + timeout : "model server stream failed: " + e, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new UpstreamFailure("interrupted while waiting for the model server", e);
        } finally {
            if (deadline != null) deadline.cancel(false);
        }
    }

    private HttpRequest request(String path, String jsonBody, String accept) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path))
                .timeout(timeout)
                .header("content-type", "application/json")
                .header("accept", accept)
                .POST(HttpRequest.BodyPublishers.ofString(jsonBody, StandardCharsets.UTF_8));
        if (apiKey != null) b.header("authorization", "Bearer " + apiKey);
        return b.build();
    }

    /** The body of an error answer is deliberately not read into the message: it can echo the prompt. */
    private static void check(int status) {
        if (status >= 500 || status == 429 || status == 408) throw new UpstreamFailure("model server answered " + status, null);
        if (status >= 400) throw new RequestRejected("model server rejected the request with " + status);
    }

    private static void closeQuietly(InputStream in) {
        try {
            in.close();
        } catch (IOException ignored) {
            // already closed
        }
    }
}

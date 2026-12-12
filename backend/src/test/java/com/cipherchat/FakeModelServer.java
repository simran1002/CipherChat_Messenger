package com.cipherchat;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * A stand-in for a model server that speaks the same HTTP API as the real ones (chat completions, streamed
 * or not, with tool calls and schema-constrained output; embeddings), so tests exercise the real client,
 * the real wire format and the real streaming path — only the "intelligence" is replaced by rules.
 *
 * <p><b>Embeddings</b> are deterministic: a hashed bag of stemmed words in 384 dimensions, with a few groups
 * of synonyms folded onto the same dimension. Texts that share words, or use synonyms from a group, land
 * close together, which is enough to tell a meaning match from a keyword match in a test.
 *
 * <p><b>Chat</b> answers come from a script when one is queued ({@link #script}); otherwise from rules:
 * a request offering tools first gets a {@code search_messages} call and, once it carries the tool result,
 * an answer citing {@code [1]}; a request with a JSON schema gets a small valid digest; anything else gets
 * an answer that cites {@code [1]} when the prompt contains a numbered message.
 *
 * <p>Every chat request body is recorded, so a test can assert on what was — and was not — put in a prompt.
 */
public final class FakeModelServer {

    public static final String CHAT_MODEL = "fake-chat";
    public static final String EMBEDDING_MODEL = "fake-embed";
    private static final int DIMENSIONS = 384;
    private static final Pattern WORD = Pattern.compile("[a-z0-9]+");
    private static final Set<String> STOP = Set.of("the", "a", "an", "is", "are", "was", "were", "to", "of", "in", "on", "for", "and", "or",
            "it", "we", "i", "you", "what", "did", "do", "about", "this", "that", "be", "at", "by", "with", "our", "when", "how");
    private static final List<Set<String>> SYNONYMS = List.of(
            Set.of("deadline", "cutoff", "due"),
            Set.of("lawyer", "attorney", "counsel"),
            Set.of("budget", "funding", "money"));

    private static final FakeModelServer INSTANCE = start();

    private final HttpServer server;
    private final ObjectMapper json = new ObjectMapper();
    private final ConcurrentLinkedDeque<String> scripted = new ConcurrentLinkedDeque<>();
    private final List<String> chatRequests = Collections.synchronizedList(new ArrayList<>());
    private final AtomicInteger failChat = new AtomicInteger();
    private volatile int failStatus = 500;

    private FakeModelServer(HttpServer server) {
        this.server = server;
    }

    public static FakeModelServer instance() {
        return INSTANCE;
    }

    private static FakeModelServer start() {
        try {
            HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            FakeModelServer fake = new FakeModelServer(http);
            http.createContext("/v1/chat/completions", fake::chat);
            http.createContext("/v1/embeddings", fake::embeddings);
            http.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
            http.start();
            return fake;
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    public String baseUrl() {
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    /** The next chat answers, in order; each is used once. */
    public void script(String... answers) {
        scripted.addAll(List.of(answers));
    }

    /** Answer the next {@code times} chat requests with an HTTP error instead. */
    public void failNextChat(int times, int status) {
        failStatus = status;
        failChat.set(times);
    }

    /** Forget recorded requests, queued answers and pending failures. */
    public void reset() {
        scripted.clear();
        chatRequests.clear();
        failChat.set(0);
    }

    /** Request bodies of every chat call since the last {@link #reset}, oldest first. */
    public List<String> chatRequests() {
        synchronized (chatRequests) {
            return List.copyOf(chatRequests);
        }
    }

    // ── chat ─────────────────────────────────────────────────────────────────

    private void chat(HttpExchange exchange) throws IOException {
        String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        chatRequests.add(body);
        if (failChat.getAndUpdate(n -> Math.max(0, n - 1)) > 0) {
            respond(exchange, failStatus, "application/json", "{\"error\":{\"message\":\"injected failure\"}}");
            return;
        }
        JsonNode request = json.readTree(body);
        boolean offersTools = request.path("tools").isArray() && !request.path("tools").isEmpty();
        boolean hasToolResult = false;
        String lastUser = "";
        for (JsonNode m : request.path("messages")) {
            if ("tool".equals(m.path("role").asString(""))) hasToolResult = true;
            if ("user".equals(m.path("role").asString(""))) lastUser = m.path("content").asString("");
        }

        String content = "";
        String toolArguments = null;
        String queued = scripted.poll();
        if (queued != null) {
            content = queued;
        } else if (offersTools && !hasToolResult && !lastUser.contains("<messages>")) {
            // Nothing to answer from yet: ask for a search, the way a model does.
            toolArguments = json.writeValueAsString(Map.of("query", lastUser));
        } else if (request.path("response_format").isObject()) {
            content = "{\"summary\":\"A short briefing.\",\"decisions\":[\"Ship on Friday\"],"
                    + "\"actionItems\":[{\"text\":\"Send the draft\",\"owner\":\"Nobody Real\"},{\"text\":\"Book the room\",\"owner\":null}]}";
        } else if (hasToolResult || body.contains("[1] ")) {
            content = "Here is what I found [1].";
        } else {
            content = "Understood.";
        }

        boolean stream = request.path("stream").asBoolean(false);
        if (stream) {
            streamAnswer(exchange, content, toolArguments);
        } else {
            Map<String, Object> message = toolArguments == null
                    ? Map.of("role", "assistant", "content", content)
                    : Map.of("role", "assistant", "content", "", "tool_calls", List.of(Map.of("id", "call_1", "type", "function",
                            "function", Map.of("name", "search_messages", "arguments", toolArguments))));
            respond(exchange, 200, "application/json", json.writeValueAsString(Map.of(
                    "choices", List.of(Map.of("index", 0, "message", message, "finish_reason", toolArguments == null ? "stop" : "tool_calls")),
                    "usage", Map.of("prompt_tokens", 11, "completion_tokens", 7))));
        }
    }

    private void streamAnswer(HttpExchange exchange, String content, String toolArguments) throws IOException {
        exchange.getResponseHeaders().add("content-type", "text/event-stream");
        exchange.sendResponseHeaders(200, 0);
        try (OutputStream out = exchange.getResponseBody()) {
            if (toolArguments != null) {
                // Split across two chunks, the way real servers deliver tool-call arguments.
                int half = toolArguments.length() / 2;
                event(out, Map.of("choices", List.of(Map.of("delta", Map.of("tool_calls", List.of(Map.of("index", 0, "id", "call_1",
                        "function", Map.of("name", "search_messages", "arguments", toolArguments.substring(0, half)))))))));
                event(out, Map.of("choices", List.of(Map.of("delta", Map.of("tool_calls", List.of(Map.of("index", 0,
                        "function", Map.of("arguments", toolArguments.substring(half)))))))));
            } else {
                Matcher pieces = Pattern.compile("\\S+\\s*").matcher(content);
                while (pieces.find()) event(out, Map.of("choices", List.of(Map.of("delta", Map.of("content", pieces.group())))));
            }
            event(out, Map.of("choices", List.of(), "usage", Map.of("prompt_tokens", 11, "completion_tokens", 7)));
            out.write("data: [DONE]\n\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private void event(OutputStream out, Object data) throws IOException {
        out.write(("data: " + json.writeValueAsString(data) + "\n\n").getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    // ── embeddings ───────────────────────────────────────────────────────────

    private void embeddings(HttpExchange exchange) throws IOException {
        JsonNode request = json.readTree(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
        List<Map<String, Object>> data = new ArrayList<>();
        int index = 0;
        JsonNode input = request.path("input");
        for (JsonNode text : input.isArray() ? input : json.createArrayNode().add(input.asString(""))) {
            data.add(Map.of("index", index++, "object", "embedding", "embedding", embed(text.asString(""))));
        }
        respond(exchange, 200, "application/json", json.writeValueAsString(Map.of("data", data, "model", EMBEDDING_MODEL)));
    }

    /** Unit-length hashed bag of words; an input with no usable word gets a fixed vector far from everything. */
    public static float[] embed(String text) {
        float[] v = new float[DIMENSIONS];
        Matcher words = WORD.matcher(text.toLowerCase());
        boolean any = false;
        while (words.find()) {
            String w = words.group();
            if (STOP.contains(w)) continue;
            if (w.length() > 3 && w.endsWith("s")) w = w.substring(0, w.length() - 1);
            for (Set<String> group : SYNONYMS) {
                if (group.contains(w)) w = group.stream().sorted().findFirst().orElse(w);
            }
            // Several scattered dimensions per word: two different words then never look alike by accident.
            // (A string hash alone would put them side by side, and near-equal hashes would overlap.)
            int h = w.hashCode();
            for (int j = 0; j < 8; j++) {
                h = (h ^ (h >>> 16)) * 0x45d9f3b + j + 1;
                v[Math.floorMod(h ^ (h >>> 13), DIMENSIONS - 1)] += 1f;
            }
            any = true;
        }
        if (!any) v[DIMENSIONS - 1] = 1f;
        double norm = 0;
        for (float x : v) norm += x * x;
        norm = Math.sqrt(norm);
        for (int i = 0; i < v.length; i++) v[i] /= (float) norm;
        return v;
    }

    private static void respond(HttpExchange exchange, int status, String contentType, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("content-type", contentType);
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }
}

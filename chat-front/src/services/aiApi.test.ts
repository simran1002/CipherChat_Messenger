import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("./api", () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  getApiUrl: () => "https://api.example.test",
  refreshAccessToken: vi.fn(),
  clearSessionAndRedirect: vi.fn(),
}));

import api, { clearSessionAndRedirect, refreshAccessToken } from "./api";
import {
  AI_STATUS_ERROR_TTL_MS,
  AI_STATUS_TTL_MS,
  SseParser,
  aiErrorFrom,
  askRoom,
  capAssistantMessages,
  composeText,
  createAccessToken,
  listAccessTokens,
  loadAiStatus,
  markRoomRead,
  mcpEndpointUrl,
  peekAiStatus,
  resetAiStatusCache,
  revokeAccessToken,
  searchRoomMessages,
  streamCatchUp,
  streamSse,
  toRoomDigest,
  type AiStreamError,
  type AssistantMessage,
  type DoneEvent,
  type SseFrame,
  type SseHandlers,
} from "./aiApi";

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);

const getMock = api.get as unknown as Mock<(url: string, config?: unknown) => Promise<{ data: unknown }>>;
const postMock = api.post as unknown as Mock<(url: string, body?: unknown, config?: unknown) => Promise<{ data: unknown }>>;
const deleteMock = api.delete as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;
const refreshMock = refreshAccessToken as unknown as Mock<() => Promise<string | null>>;
const clearSessionMock = clearSessionAndRedirect as unknown as Mock<() => void>;

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Run every byte chunk through one parser and collect the frames. */
function parseChunks(chunks: Uint8Array[]): SseFrame[] {
  const parser = new SseParser();
  const frames: SseFrame[] = [];
  for (const chunk of chunks) frames.push(...parser.feed(chunk));
  frames.push(...parser.end());
  return frames;
}

describe("SseParser", () => {
  it("parses event and data fields into frames", () => {
    const frames = parseChunks([bytes(frame("token", { t: "Hi" }) + frame("done", { ms: 5 }))]);
    expect(frames).toEqual([
      { event: "token", data: '{"t":"Hi"}' },
      { event: "done", data: '{"ms":5}' },
    ]);
  });

  it("gives the same frames wherever the byte stream is cut, including inside a multi-byte character", () => {
    const wire = bytes(frame("token", { t: "héllo 🌍 日本語" }) + frame("token", { t: " — ok" }) + frame("done", { ms: 1 }));
    const expected = parseChunks([wire]);
    expect(expected).toHaveLength(3);
    expect(JSON.parse(expected[0]!.data)).toEqual({ t: "héllo 🌍 日本語" });
    for (let cut = 1; cut < wire.length; cut++) {
      expect(parseChunks([wire.slice(0, cut), wire.slice(cut)])).toEqual(expected);
    }
  });

  it("survives delivery one byte at a time", () => {
    const wire = bytes(frame("token", { t: "日本" }) + frame("done", {}));
    const single = Array.from(wire, (b) => Uint8Array.of(b));
    expect(parseChunks(single)).toEqual(parseChunks([wire]));
  });

  it("accepts CRLF and bare CR line endings, even when CR and LF arrive in different chunks", () => {
    const crlf = 'event: token\r\ndata: {"t":"a"}\r\n\r\nevent: done\r\ndata: {}\r\n\r\n';
    const expected = [
      { event: "token", data: '{"t":"a"}' },
      { event: "done", data: "{}" },
    ];
    expect(parseChunks([bytes(crlf)])).toEqual(expected);
    const wire = bytes(crlf);
    for (let cut = 1; cut < wire.length; cut++) {
      expect(parseChunks([wire.slice(0, cut), wire.slice(cut)])).toEqual(expected);
    }
    expect(parseChunks([bytes('event: token\rdata: {"t":"a"}\r\revent: done\rdata: {}\r\r')])).toEqual(expected);
  });

  it("ignores comments and unknown fields, and joins multi-line data with newlines", () => {
    const frames = parseChunks([bytes(": keep-alive\nid: 7\nretry: 1000\nevent: token\ndata: line one\ndata: line two\n\n")]);
    expect(frames).toEqual([{ event: "token", data: "line one\nline two" }]);
  });

  it("strips exactly one leading space from a value and allows none", () => {
    expect(parseChunks([bytes("event:token\ndata:  two spaces\n\n")])).toEqual([{ event: "token", data: " two spaces" }]);
  });

  it("names a frame without an event field 'message' and drops a frame without data", () => {
    expect(parseChunks([bytes("data: {}\n\nevent: token\n\n")])).toEqual([{ event: "message", data: "{}" }]);
  });

  it("delivers a final frame that is missing its closing blank line", () => {
    expect(parseChunks([bytes('event: done\ndata: {"ms":3}')])).toEqual([{ event: "done", data: '{"ms":3}' }]);
  });
});

// ── streamSse ─────────────────────────────────────────────────────────────────

interface Recorded {
  calls: string[];
  tokens: string;
  done: DoneEvent[];
  errors: AiStreamError[];
  aborts: number;
  handlers: SseHandlers;
}

function recorder(): Recorded {
  const rec: Recorded = {
    calls: [],
    tokens: "",
    done: [],
    errors: [],
    aborts: 0,
    handlers: {
      onSources: (e) => rec.calls.push(`sources:${e.sources.map((s) => s.ref).join(",")}`),
      onTool: (e) => rec.calls.push(`tool:${e.name}:${e.status}:${e.summary ?? ""}`),
      onToken: (e) => {
        rec.tokens += e.t;
        rec.calls.push("token");
      },
      onRoom: (d) => rec.calls.push(`room:${d.roomId}:${d.error ?? "ok"}`),
      onDone: (e) => {
        rec.done.push(e);
        rec.calls.push("done");
      },
      onError: (e) => {
        rec.errors.push(e);
        rec.calls.push(`error:${e.code}`);
      },
      onAbort: () => {
        rec.aborts++;
        rec.calls.push("abort");
      },
    },
  };
  return rec;
}

const terminals = (rec: Recorded) => rec.done.length + rec.errors.length + rec.aborts;

function sseResponse(chunks: Array<string | Uint8Array>, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? bytes(chunk) : chunk);
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "Content-Type": "text/event-stream" } });
}

function liveResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    push: (text: string) => controller.enqueue(bytes(text)),
    close: () => controller.close(),
  };
}

function problemResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/problem+json" } });
}

const SOURCE = {
  ref: 1,
  messageId: "8841",
  roomId: "room-1",
  roomName: "case-review",
  sequenceNumber: 412,
  sender: "Priya Sharma",
  createdAt: "2026-12-01T10:11:12Z",
  snippet: "The filing moves to Friday.",
};

describe("streamSse", () => {
  let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem("CC_Token", "access-1");
    refreshMock.mockReset();
    clearSessionMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("POSTs JSON with the stored bearer token and delivers sources, tokens and done in order", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([frame("sources", { sources: [SOURCE] }), frame("token", { t: "Fri" }), frame("token", { t: "day [1]" }), frame("done", { ms: 4210, promptTokens: 812, completionTokens: 96, model: "local-model" })])
    );
    const rec = recorder();
    await streamSse("/api/v1/ai/rooms/room-1/ask", { question: "when?" }, rec.handlers);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/api/v1/ai/rooms/room-1/ask");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(init?.body).toBe(JSON.stringify({ question: "when?" }));
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer access-1");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers.Accept).toBe("text/event-stream");

    expect(rec.calls).toEqual(["sources:1", "token", "token", "done"]);
    expect(rec.tokens).toBe("Friday [1]");
    expect(rec.done[0]).toEqual({ ms: 4210, promptTokens: 812, completionTokens: 96, model: "local-model" });
    expect(terminals(rec)).toBe(1);
  });

  it("reassembles frames and multi-byte text split across arbitrary network chunks", async () => {
    const wire = bytes(frame("token", { t: "naïve — 日本語 🌍" }) + frame("done", { ms: 1 }));
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < wire.length; i += 3) chunks.push(wire.slice(i, i + 3));
    fetchMock.mockResolvedValueOnce(sseResponse(chunks));
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.tokens).toBe("naïve — 日本語 🌍");
    expect(rec.calls).toEqual(["token", "done"]);
  });

  it("ignores unknown event types and frames whose data is not a JSON object", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([
        frame("heartbeat", { n: 1 }),
        "event: token\ndata: not json\n\n",
        "event: token\ndata: [1,2]\n\n",
        "data: {\"t\":\"unnamed\"}\n\n",
        frame("token", { t: "ok" }),
        frame("usage", { anything: true }),
        frame("done", {}),
      ])
    );
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["token", "done"]);
    expect(rec.tokens).toBe("ok");
  });

  it("delivers tool and room events with their fields normalised", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([
        frame("tool", { name: "search_messages", arguments: { query: "deadline" }, status: "running" }),
        frame("tool", { name: "search_messages", arguments: { query: "deadline" }, status: "done", summary: "3 results" }),
        frame("room", { roomId: "r1", roomName: "general", unread: 4, summary: "s" }),
        frame("room", { roomId: "r2", roomName: "ops", unread: 2, error: "ai_busy" }),
        frame("done", { ms: 9 }),
      ])
    );
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["tool:search_messages:running:", "tool:search_messages:done:3 results", "room:r1:ok", "room:r2:ai_busy", "done"]);
  });

  it("reports an in-stream error event once and ignores everything after it", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([frame("token", { t: "par" }), frame("error", { code: "ai_unavailable", message: "model unreachable" }), frame("token", { t: "late" }), frame("done", {})])
    );
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["token", "error:ai_unavailable"]);
    expect(rec.errors[0]).toEqual({ code: "ai_unavailable", message: "model unreachable" });
    expect(terminals(rec)).toBe(1);
  });

  it("ignores frames that follow done", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([frame("done", { ms: 1 }) + frame("token", { t: "late" }) + frame("error", { code: "x", message: "" })]));
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["done"]);
  });

  it("surfaces a problem response before the stream opened as its code and detail", async () => {
    fetchMock.mockResolvedValueOnce(
      problemResponse(503, { type: "about:blank", title: "Service Unavailable", status: 503, code: "ai_busy", detail: "All model slots are in use." })
    );
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["error:ai_busy"]);
    expect(rec.errors[0]).toEqual({ code: "ai_busy", message: "All model slots are in use.", status: 503 });
  });

  it("falls back to the HTTP status when the error body is not a problem document", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }));
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.errors[0]).toEqual({ code: "http_502", message: "", status: 502 });
  });

  it("refreshes the access token once on 401 and replays the request with the new token", async () => {
    fetchMock.mockResolvedValueOnce(problemResponse(401, { code: "unauthorized", detail: "expired" }));
    fetchMock.mockResolvedValueOnce(sseResponse([frame("token", { t: "hi" }), frame("done", {})]));
    refreshMock.mockResolvedValueOnce("access-2");
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1]![1]?.headers as Record<string, string>).Authorization).toBe("Bearer access-2");
    expect(rec.calls).toEqual(["token", "done"]);
    expect(clearSessionMock).not.toHaveBeenCalled();
  });

  it("ends the session through the shared helper when the refresh fails, without retrying", async () => {
    fetchMock.mockResolvedValueOnce(problemResponse(401, {}));
    refreshMock.mockResolvedValueOnce(null);
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clearSessionMock).toHaveBeenCalledTimes(1);
    expect(rec.calls).toEqual(["error:unauthorized"]);
    expect(rec.errors[0]?.status).toBe(401);
  });

  it("does not refresh twice when the replayed request is rejected too", async () => {
    fetchMock.mockResolvedValueOnce(problemResponse(401, {}));
    fetchMock.mockResolvedValueOnce(problemResponse(401, {}));
    refreshMock.mockResolvedValueOnce("access-2");
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(clearSessionMock).toHaveBeenCalledTimes(1);
    expect(rec.calls).toEqual(["error:unauthorized"]);
  });

  it("reports a request that never reached the server as a network error", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["error:network_error"]);
  });

  it("reports a stream that closes without done or error as cut off", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([frame("token", { t: "half an ans" })]));
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["token", "error:stream_ended"]);
    expect(terminals(rec)).toBe(1);
  });

  it("reports a connection that drops mid-stream as a network error", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(frame("token", { t: "a" })));
      },
      pull(controller) {
        controller.error(new TypeError("network error"));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200 }));
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers);
    expect(rec.calls).toEqual(["token", "error:network_error"]);
  });

  it("does not send anything when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const rec = recorder();
    await streamSse("/x", {}, rec.handlers, controller.signal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rec.calls).toEqual(["abort"]);
  });

  it("reports an abort while the request is still connecting as aborted, not as an error", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
    );
    const rec = recorder();
    const run = streamSse("/x", {}, rec.handlers, controller.signal);
    controller.abort();
    await run;
    expect(rec.calls).toEqual(["abort"]);
  });

  it("stops mid-stream on abort: one aborted callback, and later frames are never delivered", async () => {
    const controller = new AbortController();
    const live = liveResponse();
    fetchMock.mockResolvedValueOnce(live.response);
    const rec = recorder();
    let resolveFirst!: () => void;
    const firstToken = new Promise<void>((resolve) => (resolveFirst = resolve));
    const run = streamSse("/x", {}, { ...rec.handlers, onToken: (e) => { rec.handlers.onToken?.(e); resolveFirst(); } }, controller.signal);

    live.push(frame("token", { t: "one" }));
    await firstToken;
    controller.abort();
    try {
      live.push(frame("token", { t: "two" }) + frame("done", {}));
    } catch {
      // the reader was cancelled, so the stream may already refuse new chunks
    }
    await run;

    expect(rec.tokens).toBe("one");
    expect(rec.calls).toEqual(["token", "abort"]);
    expect(terminals(rec)).toBe(1);
  });

  it("the typed endpoint helpers post to the contract's paths", async () => {
    fetchMock.mockImplementation(async () => sseResponse([frame("done", {})]));
    await askRoom("room 1", "what did we decide?", {});
    await streamCatchUp(["a", "b"], {});
    await streamCatchUp(undefined, {});
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.body])).toEqual([
      ["https://api.example.test/api/v1/ai/rooms/room%201/ask", '{"question":"what did we decide?"}'],
      ["https://api.example.test/api/v1/ai/catch-up", '{"roomIds":["a","b"]}'],
      ["https://api.example.test/api/v1/ai/catch-up", "{}"],
    ]);
  });
});

// ── Request/response helpers ──────────────────────────────────────────────────

describe("request/response endpoints", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    deleteMock.mockReset();
  });

  it("searches with only the parameters that were given and reports the mode that ran", async () => {
    getMock.mockResolvedValueOnce({ data: { mode: "keyword", query: "deadline", hits: [] } });
    const controller = new AbortController();
    const result = await searchRoomMessages({ q: "deadline", roomId: "r1", mode: "hybrid" }, controller.signal);
    expect(getMock).toHaveBeenCalledWith("/api/v1/ai/search", {
      params: { q: "deadline", roomId: "r1", mode: "hybrid" },
      signal: controller.signal,
    });
    expect(result).toEqual({ mode: "keyword", query: "deadline", hits: [] });

    getMock.mockResolvedValueOnce({ data: { mode: "hybrid", query: "x", hits: [] } });
    await searchRoomMessages({ q: "x" });
    expect(getMock.mock.calls[1]![1]).toEqual({ params: { q: "x" }, signal: undefined });
  });

  it("compose returns the rewritten text", async () => {
    postMock.mockResolvedValueOnce({ data: { text: "Hola" } });
    await expect(composeText({ text: "Hello", action: "translate", targetLanguage: "Spanish" })).resolves.toBe("Hola");
    expect(postMock).toHaveBeenCalledWith(
      "/api/v1/ai/compose",
      { text: "Hello", action: "translate", targetLanguage: "Spanish" },
      { signal: undefined }
    );
  });

  it("marks a room read up to a sequence, or to the latest when none is given", async () => {
    postMock.mockResolvedValue({ data: { marked: 1 } });
    await markRoomRead("r1", 412);
    await markRoomRead("r1");
    expect(postMock.mock.calls).toEqual([
      ["/api/v1/chatrooms/r1/read", { upToSequence: 412 }],
      ["/api/v1/chatrooms/r1/read", undefined],
    ]);
  });

  it("lists, creates and revokes personal access tokens", async () => {
    getMock.mockResolvedValueOnce({ data: [{ id: "t1", name: "laptop", scopes: ["mcp:read"], createdAt: "c", lastUsedAt: null, expiresAt: "e" }] });
    expect(await listAccessTokens()).toHaveLength(1);
    expect(getMock).toHaveBeenCalledWith("/api/v1/auth/tokens");

    postMock.mockResolvedValueOnce({ data: { id: "t2", name: "ci", token: "ccpat_secret", expiresAt: "e" } });
    expect((await createAccessToken("ci", 30)).token).toBe("ccpat_secret");
    expect(postMock).toHaveBeenCalledWith("/api/v1/auth/tokens", { name: "ci", expiresInDays: 30 });

    deleteMock.mockResolvedValueOnce({ data: {} });
    await revokeAccessToken("t2");
    expect(deleteMock).toHaveBeenCalledWith("/api/v1/auth/tokens/t2");
  });

  it("builds the agent endpoint from the API origin", () => {
    expect(mcpEndpointUrl()).toBe("https://api.example.test/mcp");
  });

  it("reads code and detail out of a failed call's problem document", () => {
    expect(aiErrorFrom({ response: { status: 503, data: { code: "ai_not_configured", detail: "No model." } } })).toEqual({
      code: "ai_not_configured",
      message: "No model.",
      status: 503,
    });
    expect(aiErrorFrom({ response: { status: 500, data: "boom" } })).toEqual({ code: "http_500", message: "", status: 500 });
    expect(aiErrorFrom(new Error("offline")).code).toBe("network_error");
    expect(aiErrorFrom({ code: "ERR_CANCELED" }).code).toBe("aborted");
  });
});

describe("toRoomDigest", () => {
  it("fills the optional lists and turns a blank owner into null", () => {
    const digest = toRoomDigest({
      roomId: "r1",
      roomName: "case-review",
      unread: 37,
      summary: "Two sentences.",
      decisions: ["Filing moves to Friday", 7],
      actionItems: [{ text: "Send the draft", owner: "Elena Vasquez" }, { text: "Book a room", owner: null }, { text: "" }],
      mentions: [{ messageId: "8841", sequenceNumber: 412, sender: "Priya Sharma", snippet: "…" }, { messageId: "x" }],
      fromSequence: 376,
      toSequence: 412,
    });
    expect(digest).toEqual({
      roomId: "r1",
      roomName: "case-review",
      unread: 37,
      summary: "Two sentences.",
      decisions: ["Filing moves to Friday"],
      actionItems: [
        { text: "Send the draft", owner: "Elena Vasquez" },
        { text: "Book a room", owner: null },
      ],
      mentions: [{ messageId: "8841", sequenceNumber: 412, sender: "Priya Sharma", snippet: "…" }],
      fromSequence: 376,
      toSequence: 412,
    });
  });

  it("keeps a failed room's error code and rejects a payload without a room id", () => {
    expect(toRoomDigest({ roomId: "r2", roomName: "ops", unread: 3, error: "ai_busy" })).toMatchObject({
      roomId: "r2",
      error: "ai_busy",
      decisions: [],
      actionItems: [],
      mentions: [],
    });
    expect(toRoomDigest({ roomName: "nameless" })).toBeNull();
    expect(toRoomDigest("nope")).toBeNull();
  });
});

describe("capAssistantMessages", () => {
  const turn = (role: AssistantMessage["role"], content: string): AssistantMessage => ({ role, content });

  it("keeps at most 20 turns, dropping the oldest, and always starts and ends on a user turn", () => {
    const long: AssistantMessage[] = [];
    for (let i = 0; i < 15; i++) long.push(turn("user", `q${i}`), turn("assistant", `a${i}`));
    long.push(turn("user", "latest"));
    const capped = capAssistantMessages(long);
    // 20 would open with the answer "a5", whose question was cut: that answer goes too
    expect(capped).toHaveLength(19);
    expect(capped[capped.length - 1]).toEqual(turn("user", "latest"));
    expect(capped[0]).toEqual(turn("user", "q6"));
  });

  it("leaves a transcript that already fits untouched", () => {
    const short = [turn("user", "q1"), turn("assistant", "a1"), turn("user", "q2")];
    expect(capAssistantMessages(short)).toEqual(short);
  });

  it("drops empty turns and a trailing assistant turn", () => {
    expect(capAssistantMessages([turn("user", "q1"), turn("assistant", "  "), turn("user", "q2"), turn("assistant", "a2")])).toEqual([
      turn("user", "q1"),
      turn("user", "q2"),
    ]);
  });
});

// ── Capability cache ──────────────────────────────────────────────────────────

describe("loadAiStatus", () => {
  const STATUS = {
    chat: true,
    embeddings: false,
    model: "local-model",
    embeddingModel: null,
    indexed: { messages: 12, pending: 1 },
    features: ["search", "summarize", "catch-up", "compose"],
  };

  beforeEach(() => {
    getMock.mockReset();
    resetAiStatusCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one request between concurrent callers and serves later callers from the cache", async () => {
    getMock.mockResolvedValue({ data: STATUS });
    const [a, b] = await Promise.all([loadAiStatus(), loadAiStatus()]);
    expect(a).toEqual({ status: STATUS, known: true });
    expect(b).toEqual(a);
    await loadAiStatus();
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(peekAiStatus()).toEqual(a);
  });

  it("asks again once the answer is older than the TTL, and at once when forced", async () => {
    getMock.mockResolvedValue({ data: STATUS });
    await loadAiStatus();
    vi.advanceTimersByTime(AI_STATUS_TTL_MS - 1);
    await loadAiStatus();
    expect(getMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    await loadAiStatus();
    expect(getMock).toHaveBeenCalledTimes(2);
    await loadAiStatus(true);
    expect(getMock).toHaveBeenCalledTimes(3);
  });

  it("resolves to nothing-available when the lookup fails, and retries sooner than a good answer", async () => {
    getMock.mockRejectedValueOnce(new Error("offline"));
    const failed = await loadAiStatus();
    expect(failed.known).toBe(false);
    expect(failed.status.features).toEqual([]);

    await loadAiStatus();
    expect(getMock).toHaveBeenCalledTimes(1);

    getMock.mockResolvedValueOnce({ data: STATUS });
    vi.advanceTimersByTime(AI_STATUS_ERROR_TTL_MS + 1);
    expect((await loadAiStatus()).known).toBe(true);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("treats a malformed body as nothing available rather than throwing", async () => {
    getMock.mockResolvedValueOnce({ data: { features: "search" } });
    const snapshot = await loadAiStatus();
    expect(snapshot.status.features).toEqual([]);
    expect(snapshot.status.chat).toBe(false);
  });

  it("does not cache an answer that arrives after a reset", async () => {
    let resolve!: (value: { data: unknown }) => void;
    getMock.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = loadAiStatus();
    resetAiStatusCache();
    resolve({ data: STATUS });
    await pending;
    expect(peekAiStatus()).toBeNull();
  });
});

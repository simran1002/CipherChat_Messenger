/**
 * Client for the AI platform contract (docs/AI_PLATFORM.md): typed REST calls, the
 * server-sent-event streaming helper, and the capability cache behind useAiStatus().
 *
 * Everything here talks to this app's own API origin. Room text is read by the server and
 * handed to the model server the operator runs; direct-message text never goes through
 * any function in this file.
 */
import api, { clearSessionAndRedirect, getApiUrl, refreshAccessToken } from "./api";

const AI = "/api/v1/ai";
const TOKENS = "/api/v1/auth/tokens";

// ── Types ─────────────────────────────────────────────────────────────────────

export type AiFeature = "search" | "summarize" | "catch-up" | "compose" | "ask" | "assistant";

export interface AiStatus {
  chat: boolean;
  embeddings: boolean;
  model: string | null;
  embeddingModel: string | null;
  indexed: { messages: number; pending: number };
  /** What is usable right now. Kept as strings so a newer server's extra features are not an error. */
  features: string[];
}

export interface Source {
  /** The number used by inline citations: `[1]` in an answer points at `ref: 1`. */
  ref: number;
  messageId: string;
  roomId: string;
  roomName: string;
  sequenceNumber: number;
  sender: string;
  createdAt: string;
  snippet: string;
}

export type SearchMode = "hybrid" | "keyword" | "semantic";
export type SearchMatch = "keyword" | "semantic" | "both";

export interface SearchHit {
  messageId: string;
  roomId: string;
  roomName: string;
  sequenceNumber: number;
  sender: string;
  createdAt: string;
  snippet: string;
  score: number;
  matched: SearchMatch;
}

export interface SearchResponse {
  /** The mode that actually ran (hybrid falls back to keyword without embeddings). */
  mode: SearchMode;
  query: string;
  hits: SearchHit[];
}

export interface DigestActionItem {
  text: string;
  owner: string | null;
}

export interface DigestMention {
  messageId: string;
  sequenceNumber: number;
  sender: string;
  snippet: string;
}

export interface RoomDigest {
  roomId: string;
  roomName: string;
  unread: number;
  summary: string;
  decisions: string[];
  actionItems: DigestActionItem[];
  mentions: DigestMention[];
  fromSequence: number | null;
  toSequence: number | null;
  /** Set instead of the digest fields when this one room could not be summarised. */
  error?: string;
}

export type ComposeAction = "rewrite" | "shorten" | "formal" | "friendly" | "fix" | "translate";

export interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
}

/** The contract's cap on `messages` for POST /assistant. */
export const ASSISTANT_MAX_TURNS = 20;

export interface AccessToken {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface CreatedAccessToken {
  id: string;
  name: string;
  /** The secret. Returned by the server exactly once. */
  token: string;
  expiresAt: string | null;
}

// ── Server-sent events ────────────────────────────────────────────────────────

export interface SourcesEvent {
  sources: Source[];
}

export interface ToolEvent {
  name: string;
  /** Present only when the server includes them; the UI does not rely on it. */
  arguments: Record<string, unknown>;
  status: "running" | "done";
  summary?: string;
}

export interface TokenEvent {
  t: string;
}

export interface DoneEvent {
  ms?: number;
  promptTokens?: number;
  completionTokens?: number;
  model?: string;
  /** Ask and assistant: the source refs the answer actually cited (validated by the server). */
  citations?: number[];
  /** Catch-up: how many rooms were digested. */
  rooms?: number;
}

export interface AiStreamError {
  code: string;
  message: string;
  /** HTTP status, when the failure was a response rather than an in-stream `error` event. */
  status?: number;
}

/**
 * Callbacks for one stream. Exactly one of onDone / onError / onAbort is called, once,
 * and nothing is called after it.
 */
export interface SseHandlers {
  onSources?: (event: SourcesEvent) => void;
  onTool?: (event: ToolEvent) => void;
  onToken?: (event: TokenEvent) => void;
  onRoom?: (digest: RoomDigest) => void;
  onDone?: (event: DoneEvent) => void;
  onError?: (error: AiStreamError) => void;
  onAbort?: () => void;
}

export interface SseFrame {
  event: string;
  data: string;
}

/**
 * Incremental parser for the `text/event-stream` wire format. Feed it raw bytes in whatever
 * chunks the network delivers; it returns the frames completed so far. Handles a multi-byte
 * character or a CRLF split across chunks, comment lines, and multi-line `data`.
 */
export class SseParser {
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private event = "";
  private data: string[] = [];

  feed(chunk: Uint8Array): SseFrame[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  /** Call once when the stream closes. A last frame missing its blank line is still delivered. */
  end(): SseFrame[] {
    this.buffer += this.decoder.decode();
    const frames = this.drain(true);
    const last = this.dispatch();
    if (last) frames.push(last);
    return frames;
  }

  private drain(final: boolean): SseFrame[] {
    let text = this.buffer;
    // A CR at the very end may be the first half of a CRLF: hold it back until more arrives.
    const heldCr = !final && text.endsWith("\r");
    if (heldCr) text = text.slice(0, -1);
    const lines = text.split(/\r\n|\n|\r/);
    const tail = lines.pop() ?? "";
    this.buffer = heldCr ? `${tail}\r` : tail;
    if (final && tail.length > 0) {
      lines.push(tail);
      this.buffer = "";
    }
    const frames: SseFrame[] = [];
    for (const line of lines) {
      const frame = this.line(line);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  private line(line: string): SseFrame | null {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return null; // comment / keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    // id / retry / anything else: not used by this API
    return null;
  }

  private dispatch(): SseFrame | null {
    const frame = this.data.length > 0 ? { event: this.event || "message", data: this.data.join("\n") } : null;
    this.event = "";
    this.data = [];
    return frame;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function toSource(value: unknown): Source | null {
  if (!isRecord(value)) return null;
  const ref = asNumber(value.ref);
  const sequenceNumber = asNumber(value.sequenceNumber);
  if (ref === undefined || sequenceNumber === undefined) return null;
  return {
    ref,
    sequenceNumber,
    messageId: asString(value.messageId),
    roomId: asString(value.roomId),
    roomName: asString(value.roomName),
    sender: asString(value.sender),
    createdAt: asString(value.createdAt),
    snippet: asString(value.snippet),
  };
}

/** Fill in the optional parts of a digest so the UI never has to null-check a list. */
export function toRoomDigest(value: unknown): RoomDigest | null {
  if (!isRecord(value)) return null;
  const roomId = asString(value.roomId);
  if (!roomId) return null;
  const actionItems = Array.isArray(value.actionItems)
    ? value.actionItems.filter(isRecord).map((a) => ({
        text: asString(a.text),
        owner: typeof a.owner === "string" && a.owner.trim() ? a.owner : null,
      }))
    : [];
  const mentions = Array.isArray(value.mentions)
    ? value.mentions.filter(isRecord).flatMap((m) => {
        const sequenceNumber = asNumber(m.sequenceNumber);
        if (sequenceNumber === undefined) return [];
        return [{ messageId: asString(m.messageId), sequenceNumber, sender: asString(m.sender), snippet: asString(m.snippet) }];
      })
    : [];
  const error = asString(value.error);
  return {
    roomId,
    roomName: asString(value.roomName),
    unread: asNumber(value.unread) ?? 0,
    summary: asString(value.summary),
    decisions: asStringArray(value.decisions),
    actionItems: actionItems.filter((a) => a.text),
    mentions,
    fromSequence: asNumber(value.fromSequence) ?? null,
    toSequence: asNumber(value.toSequence) ?? null,
    ...(error ? { error } : {}),
  };
}

async function readProblem(response: Response): Promise<AiStreamError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // not JSON (a proxy's HTML error page, an empty body): fall through to the status code
  }
  const record = isRecord(body) ? body : {};
  const code = asString(record.code) || (response.status === 401 ? "unauthorized" : `http_${response.status}`);
  const message = asString(record.detail) || asString(record.message) || asString(record.title);
  return { code, message, status: response.status };
}

async function openStream(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const send = (token: string | null) =>
    fetch(`${getApiUrl()}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      // Same as the axios instance's withCredentials: the refresh cookie rides along.
      credentials: "include",
      signal,
    });

  let response = await send(localStorage.getItem("CC_Token"));
  if (response.status !== 401) return response;
  // Expired access token: one shared refresh (the same promise axios uses), one retry.
  const fresh = await refreshAccessToken();
  if (fresh) response = await send(fresh);
  if (response.status === 401) clearSessionAndRedirect();
  return response;
}

/**
 * POST `body` to a streaming endpoint and feed its events to `handlers`.
 *
 * Never rejects: every outcome arrives as exactly one terminal callback — `onDone` (the
 * stream's `done` event), `onError` (a problem response before the stream opened, an `error`
 * event, a dropped connection, or a stream that closed without finishing) or `onAbort`
 * (the caller's signal fired). Unknown event types and malformed frames are skipped.
 */
export async function streamSse(
  path: string,
  body: unknown,
  handlers: SseHandlers,
  signal?: AbortSignal
): Promise<void> {
  let settled = false;
  const done = (event: DoneEvent) => {
    if (settled) return;
    settled = true;
    handlers.onDone?.(event);
  };
  const fail = (error: AiStreamError) => {
    if (settled) return;
    settled = true;
    handlers.onError?.(error);
  };
  const aborted = () => {
    if (settled) return;
    settled = true;
    handlers.onAbort?.();
  };

  if (signal?.aborted) return aborted();

  let response: Response;
  try {
    response = await openStream(path, body, signal);
  } catch {
    return signal?.aborted ? aborted() : fail({ code: "network_error", message: "" });
  }
  if (signal?.aborted) return aborted();
  if (!response.ok) return fail(await readProblem(response));
  if (!response.body) return fail({ code: "stream_ended", message: "" });

  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });

  /** Returns true when the frame ended the stream. */
  const deliver = (frame: SseFrame): boolean => {
    let payload: unknown;
    try {
      payload = JSON.parse(frame.data);
    } catch {
      return false;
    }
    if (!isRecord(payload)) return false;
    switch (frame.event) {
      case "token":
        if (typeof payload.t === "string" && payload.t.length > 0) handlers.onToken?.({ t: payload.t });
        return false;
      case "sources": {
        const list = Array.isArray(payload.sources) ? payload.sources : [];
        handlers.onSources?.({ sources: list.flatMap((s) => toSource(s) ?? []) });
        return false;
      }
      case "tool":
        handlers.onTool?.({
          name: asString(payload.name, "tool"),
          arguments: isRecord(payload.arguments) ? payload.arguments : {},
          status: payload.status === "done" ? "done" : "running",
          ...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
        });
        return false;
      case "room": {
        const digest = toRoomDigest(payload);
        if (digest) handlers.onRoom?.(digest);
        return false;
      }
      case "done":
        done({
          ms: asNumber(payload.ms),
          promptTokens: asNumber(payload.promptTokens),
          completionTokens: asNumber(payload.completionTokens),
          model: typeof payload.model === "string" ? payload.model : undefined,
          ...(Array.isArray(payload.citations)
            ? { citations: payload.citations.filter((n): n is number => typeof n === "number") }
            : {}),
          ...(asNumber(payload.rooms) !== undefined ? { rooms: asNumber(payload.rooms) } : {}),
        });
        return true;
      case "error":
        fail({ code: asString(payload.code, "ai_unavailable"), message: asString(payload.message) });
        return true;
      default:
        return false; // unknown event type: ignored by contract
    }
  };

  const parser = new SseParser();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (signal?.aborted) return aborted();
      const frames = chunk.done ? parser.end() : parser.feed(chunk.value);
      for (const frame of frames) {
        if (deliver(frame)) {
          cancel();
          return;
        }
      }
      if (chunk.done) break;
    }
    fail({ code: "stream_ended", message: "" });
  } catch {
    if (signal?.aborted) aborted();
    else fail({ code: "network_error", message: "" });
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

// ── Streaming endpoints ───────────────────────────────────────────────────────

/** Retrieval-augmented answer over one room's history. Events: sources, token…, done. */
export function askRoom(roomId: string, question: string, handlers: SseHandlers, signal?: AbortSignal): Promise<void> {
  return streamSse(`${AI}/rooms/${encodeURIComponent(roomId)}/ask`, { question }, handlers, signal);
}

/** Summary of a room's latest `limit` messages (1–200). Events: token…, done. */
export function streamRoomSummary(roomId: string, limit: number, handlers: SseHandlers, signal?: AbortSignal): Promise<void> {
  return streamSse(`${AI}/rooms/${encodeURIComponent(roomId)}/summarize/stream`, { limit }, handlers, signal);
}

/** One digest per unread room. Events: room…, done. Omit `roomIds` to let the server pick. */
export function streamCatchUp(roomIds: string[] | undefined, handlers: SseHandlers, signal?: AbortSignal): Promise<void> {
  return streamSse(`${AI}/catch-up`, roomIds && roomIds.length > 0 ? { roomIds } : {}, handlers, signal);
}

/** Tool-using assistant over the caller's rooms. Events: tool, sources, token…, done. */
export function streamAssistant(messages: AssistantMessage[], handlers: SseHandlers, signal?: AbortSignal): Promise<void> {
  return streamSse(`${AI}/assistant`, { messages }, handlers, signal);
}

/**
 * Trim a transcript to what POST /assistant accepts: at most 20 turns, the last one from
 * the user. Older turns are dropped first, and the kept part never opens with an answer
 * whose question was dropped.
 */
export function capAssistantMessages(messages: AssistantMessage[]): AssistantMessage[] {
  const usable = messages.filter((m) => m.content.trim().length > 0);
  while (usable.length > 0 && usable[usable.length - 1]!.role !== "user") usable.pop();
  const kept = usable.slice(-ASSISTANT_MAX_TURNS);
  while (kept.length > 0 && kept[0]!.role !== "user") kept.shift();
  return kept;
}

// ── Request/response endpoints ────────────────────────────────────────────────

export const AI_STATUS_UNAVAILABLE: AiStatus = Object.freeze({
  chat: false,
  embeddings: false,
  model: null,
  embeddingModel: null,
  indexed: { messages: 0, pending: 0 },
  features: [],
});

function toAiStatus(value: unknown): AiStatus {
  if (!isRecord(value)) return AI_STATUS_UNAVAILABLE;
  const indexed = isRecord(value.indexed) ? value.indexed : {};
  return {
    chat: value.chat === true,
    embeddings: value.embeddings === true,
    model: typeof value.model === "string" ? value.model : null,
    embeddingModel: typeof value.embeddingModel === "string" ? value.embeddingModel : null,
    indexed: { messages: asNumber(indexed.messages) ?? 0, pending: asNumber(indexed.pending) ?? 0 },
    features: asStringArray(value.features),
  };
}

export async function getAiStatus(signal?: AbortSignal): Promise<AiStatus> {
  const res = await api.get<unknown>(`${AI}/status`, { signal });
  return toAiStatus(res.data);
}

/** The server accepts search queries of 2–200 characters. */
export const SEARCH_MIN_CHARS = 2;
export const SEARCH_MAX_CHARS = 200;

/** A user may hold at most this many personal access tokens. */
export const ACCESS_TOKEN_LIMIT = 10;

export interface SearchParams {
  q: string;
  /** Omit to search every room the caller can read. */
  roomId?: string;
  mode?: SearchMode;
  /** 1–50, server default 20. */
  limit?: number;
}

export async function searchRoomMessages(params: SearchParams, signal?: AbortSignal): Promise<SearchResponse> {
  const res = await api.get<SearchResponse>(`${AI}/search`, {
    params: {
      q: params.q,
      ...(params.roomId ? { roomId: params.roomId } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    },
    signal,
  });
  const data = res.data;
  return {
    mode: data.mode === "keyword" || data.mode === "semantic" ? data.mode : "hybrid",
    query: asString(data.query, params.q),
    hits: Array.isArray(data.hits) ? data.hits : [],
  };
}

/** Rewrite or translate a draft. `targetLanguage` is required for `translate`. The draft is not stored. */
export async function composeText(
  request: { text: string; action: ComposeAction; targetLanguage?: string },
  signal?: AbortSignal
): Promise<string> {
  const res = await api.post<{ text: string }>(`${AI}/compose`, request, { signal });
  return asString(res.data?.text);
}

/** Non-streaming room summary (unchanged endpoint). */
export async function summarizeRoom(roomId: string, limit = 50): Promise<string> {
  const res = await api.post<{ summary: string }>(`${AI}/rooms/${encodeURIComponent(roomId)}/summarize`, { limit });
  return asString(res.data?.summary);
}

export async function suggestReplies(roomId: string): Promise<string[]> {
  const res = await api.post<{ suggestions: string[] }>(`${AI}/rooms/${encodeURIComponent(roomId)}/suggest-reply`);
  return asStringArray(res.data?.suggestions);
}

export async function detectTone(message: string, signal?: AbortSignal): Promise<{ tone: string; suggestion?: string }> {
  const res = await api.post<{ tone: string; suggestion?: string }>(`${AI}/tone`, { message }, { signal });
  return res.data;
}

/** Advance the caller's read watermark in a room (default: to the latest message). */
export async function markRoomRead(roomId: string, upToSequence?: number | null): Promise<void> {
  await api.post(
    `/api/v1/chatrooms/${encodeURIComponent(roomId)}/read`,
    typeof upToSequence === "number" ? { upToSequence } : undefined
  );
}

// ── Personal access tokens ────────────────────────────────────────────────────

export async function listAccessTokens(): Promise<AccessToken[]> {
  const res = await api.get<AccessToken[]>(TOKENS);
  return Array.isArray(res.data) ? res.data : [];
}

/** `expiresInDays` (1–365) is optional; without it the server applies its own default. */
export async function createAccessToken(name: string, expiresInDays?: number): Promise<CreatedAccessToken> {
  const res = await api.post<CreatedAccessToken>(TOKENS, typeof expiresInDays === "number" ? { name, expiresInDays } : { name });
  return res.data;
}

export async function revokeAccessToken(id: string): Promise<void> {
  await api.delete(`${TOKENS}/${encodeURIComponent(id)}`);
}

/** Where external agents connect: the API origin plus `/mcp`. */
export function mcpEndpointUrl(): string {
  return `${getApiUrl() || window.location.origin}/mcp`;
}

// ── Errors from request/response calls ────────────────────────────────────────

/** The problem document's `code` / `detail` from a failed axios call, in the streaming error's shape. */
export function aiErrorFrom(err: unknown): AiStreamError {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (!response) {
    const cancelled = (err as { code?: string } | null)?.code === "ERR_CANCELED";
    return { code: cancelled ? "aborted" : "network_error", message: "" };
  }
  const data = isRecord(response.data) ? response.data : {};
  return {
    code: asString(data.code) || `http_${response.status ?? 0}`,
    message: asString(data.detail) || asString(data.message),
    status: response.status,
  };
}

// ── Capability cache ──────────────────────────────────────────────────────────

/** How long a status answer is reused before asking again. */
export const AI_STATUS_TTL_MS = 60_000;
/** A failed lookup is retried sooner than a successful one is refreshed. */
export const AI_STATUS_ERROR_TTL_MS = 15_000;

export interface AiStatusSnapshot {
  status: AiStatus;
  /** False when the lookup itself failed, so `status` is the all-off placeholder. */
  known: boolean;
}

let cached: (AiStatusSnapshot & { at: number }) | null = null;
let inflight: Promise<AiStatusSnapshot> | null = null;
const listeners = new Set<(snapshot: AiStatusSnapshot) => void>();

function isFresh(entry: NonNullable<typeof cached>): boolean {
  return Date.now() - entry.at < (entry.known ? AI_STATUS_TTL_MS : AI_STATUS_ERROR_TTL_MS);
}

/** The cached answer, however old, without triggering a request. */
export function peekAiStatus(): AiStatusSnapshot | null {
  return cached ? { status: cached.status, known: cached.known } : null;
}

/**
 * The server's capabilities, fetched at most once per TTL however many components ask.
 * Concurrent callers share one request. Never rejects: a failed lookup resolves to
 * "nothing available" so every AI entry point stays hidden.
 */
export function loadAiStatus(force = false): Promise<AiStatusSnapshot> {
  if (!force && cached && isFresh(cached)) return Promise.resolve({ status: cached.status, known: cached.known });
  if (inflight) return inflight;
  const request: Promise<AiStatusSnapshot> = Promise.resolve()
    .then(() => getAiStatus())
    .then(
      (status): AiStatusSnapshot => ({ status, known: true }),
      (): AiStatusSnapshot => ({ status: AI_STATUS_UNAVAILABLE, known: false })
    )
    .then((snapshot) => {
      // A reset while this was in flight (sign-out) means the answer belongs to nobody.
      if (inflight === request) {
        cached = { ...snapshot, at: Date.now() };
        inflight = null;
        for (const listener of listeners) listener(snapshot);
      }
      return snapshot;
    });
  inflight = request;
  return request;
}

export function subscribeAiStatus(listener: (snapshot: AiStatusSnapshot) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forget the cached capabilities (sign-out, tests). */
export function resetAiStatusCache(): void {
  cached = null;
  inflight = null;
}

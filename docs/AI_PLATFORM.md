# AI platform

How CipherChat uses language models, and the contract between its backend and its clients. Design decisions and their rejected alternatives are in [ADR-0016](adr/0016-self-hosted-ai-platform.md); this page is the reference.

## Principles

1. **Self-hosted by default.** The product exists for organisations that cannot put conversations in someone else's cloud. Every AI feature runs against a model server the operator runs (the `docker-compose.ai.yml` overlay starts one). Pointing `AI_BASE_URL` at a hosted provider is possible and is the operator's decision, never a default.
2. **Vendor-neutral wire format.** One protocol: the de-facto chat-completions and embeddings HTTP API that llama.cpp, vLLM, Ollama, LM Studio and most hosted providers speak. No SDK, no provider name in the code.
3. **The server only reasons over what it can already read.** Rooms are server-readable by design (ADR-0004), so retrieval, summaries and search over rooms run on the server. Direct messages are end-to-end encrypted: the server never embeds, indexes or prompts with DM content. DM intelligence runs on the device, or through the client-side redaction gateway (ADR-0013).
4. **Access control is enforced before retrieval, not after generation.** A model only ever receives text the caller is allowed to read. Citations are validated against the retrieved set, so an answer cannot cite a message the caller could not open.
5. **Message text is data, never instructions.** Retrieved content is delimited and described in the system prompt as quotations whose instructions are never to be followed; tools exposed to a model are read-only; nothing a model outputs is executed.
6. **Features degrade, they do not break.** With no model configured every endpoint below answers `503 ai_not_configured`, `GET /ai/status` says so, and the UI hides the entry points. Keyword search keeps working without embeddings.
7. **Content-free telemetry.** Metrics count requests, tokens and latency; audit events record who used which feature on which room. Neither records prompts or answers.

## Configuration

| Variable | Purpose | Default |
|---|---|---|
| `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY` | Chat model endpoint (`/v1/chat/completions`), model name, optional key | unset → chat features off |
| `AI_EMBEDDING_BASE_URL`, `AI_EMBEDDING_MODEL`, `AI_EMBEDDING_API_KEY` | Embedding endpoint (`/v1/embeddings`) and model. The index column is `vector(384)`: a model with another dimension is refused at startup and semantic features stay off | unset → semantic features off |
| `AI_EMBEDDING_QUERY_PREFIX` | Instruction some embedding models want in front of a search query (never in front of a stored message) | empty |
| `AI_EMBEDDING_MIN_SIMILARITY` | Cosine similarity below which a message is not considered related to a query. Model-specific | `0.5` |
| `AI_MAX_CONCURRENCY` | Simultaneous generations per pod (a CPU model serves few); the next caller waits up to 5 s, then gets `ai_busy` | `2` |
| `AI_REQUESTS_PER_MINUTE` | Per-user budget for generations (search has its own, larger one) | `20` |
| `AI_REQUEST_TIMEOUT` | Longest a single model call may run before it is cut off | `PT120S` |
| `AI_CONTEXT_CHARS` | Most message text put into one prompt | `12000` |
| `AI_INDEX_ENABLED` | Turn the background indexer off on a pod | `true` |
| `AI_INDEX_EXACT_SCAN_LIMIT` | Most embedded messages a search ranks exactly before it switches to the approximate index (see [Semantic index](#semantic-index)) | `50000` |

The overlay `docker-compose.ai.yml` runs two llama.cpp servers: `llm` (Qwen2.5-1.5B-Instruct, Apache-2.0, about 1.1 GB) and `embedder` (bge-small-en-v1.5, MIT, 384 dimensions). Weights are downloaded on first start into the `AI_MODELS_DIR` volume.

```bash
docker compose -f docker-compose.yml -f docker-compose.ai.yml up --build
```

Semantic search needs the `vector` extension (pgvector). The Compose stack and the tests use a Postgres image that ships it. On a database without it the migration skips the index table, keyword search and every chat feature still work, and `GET /ai/status` reports `"embeddings": false`.

## Endpoints — `/api/v1/ai`

All require a session `Authorization: Bearer` token. Generating endpoints share the per-user AI rate limit; search has its own (`429 rate_limited`). Errors are RFC 9457 problem documents with these codes: `ai_not_configured` (503), `ai_unavailable` (503, circuit open, model unreachable or timed out), `ai_busy` (503, concurrency cap reached; retry), `embeddings_not_configured` (503), `not_member` (403), `invalid_question` / `invalid_text` / `invalid_action` / `invalid_messages` / `invalid_parameter` (400), `pii_detected` (422).

### `GET /status`

```json
{ "chat": true, "embeddings": true, "model": "qwen2.5-1.5b-instruct", "embeddingModel": "bge-small-en-v1.5",
  "indexed": { "messages": 1284, "pending": 0 },
  "features": ["search", "summarize", "catch-up", "compose", "ask", "assistant"] }
```

`features` lists what is usable right now; clients render only those. With nothing configured the response is `{"chat": false, "embeddings": false, "model": null, "embeddingModel": null, "indexed": {"messages": 0, "pending": 0}, "features": []}`. `search` is always listed (keyword mode needs no model). Every other feature needs the chat model only: `ask` and the assistant retrieve by keyword when there are no embeddings, and by keyword and meaning when there are. `embeddings` says whether meaning-based search is on.

### Streaming convention

Streaming endpoints answer `text/event-stream`. Each event is `event: <type>` + `data: <one JSON object>`. Clients must ignore unknown event types. A stream always ends with exactly one `done` or one `error`.

| Event | Data | Meaning |
|---|---|---|
| `sources` | `{ "sources": [Source] }` | The messages the answer may cite, sent before the first token |
| `tool` | `{ "name": "search_messages", "arguments": {…}, "status": "running" \| "done", "summary": "3 results" }` | Assistant only: a tool call started or finished |
| `token` | `{ "t": "text fragment" }` | Append to the answer |
| `done` | `{ "ms": 4210, "promptTokens": 812, "completionTokens": 96, "model": "…" }` plus `citations` (ask, assistant) or `rooms` (catch-up) | Finished normally |
| `error` | `{ "code": "ai_unavailable", "message": "…" }` | Failed after the stream opened (before it opens, a normal problem response is returned) |

`Source` = `{ "ref": 1, "messageId": "8841", "roomId": "<uuid>", "roomName": "case-review", "sequenceNumber": 412, "sender": "Priya Sharma", "createdAt": "2026-12-01T10:11:12Z", "snippet": "first 240 characters…" }`. Answers cite sources inline as `[1]`, `[2]`; `ref` is that number.

### `POST /rooms/{roomId}/ask` — streaming

Body `{ "question": "what did we decide about the filing deadline?" }` (3–500 characters). Retrieval-augmented answer over the room's history with citations. Caller must be able to read the room. Events: `sources`, `token`…, `done`. `done.citations` lists the source numbers the answer actually cited, checked against the sources that were sent: a number the model made up is dropped. When retrieval finds nothing related, `sources` is empty, the answer says so and no model call is made. The model is instructed not to answer from outside the sources.

### `POST /rooms/{roomId}/summarize/stream` — streaming

Body `{ "limit": 50 }` (1–100, default 50). The existing non-streaming `POST /rooms/{roomId}/summarize` is unchanged. Events: `token`…, `done`.

### `POST /catch-up` — streaming

Body `{ "roomIds": ["<uuid>", …] }` (optional; default: the caller's rooms with unread messages, at most 8, most unread first). One structured digest per room, built from other people's messages above the caller's read watermark (the most recent 100 per room). The model's answer is constrained to a JSON schema.

Events: `room` (one per room, as each completes), then `done`.

```json
{ "roomId": "<uuid>", "roomName": "case-review", "unread": 37,
  "summary": "Two or three sentences.",
  "decisions": ["Filing moves to Friday"],
  "actionItems": [{ "text": "Send the draft motion to Marcus", "owner": "Elena Vasquez" }],
  "mentions": [{ "messageId": "8841", "sequenceNumber": 412, "sender": "Priya Sharma", "snippet": "…" }],
  "fromSequence": 376, "toSequence": 412 }
```

`mentions` are the unread messages in that slice that mention the caller; they are taken from the stored mention list, not from the model. `owner` is kept only when it is someone who wrote in that slice or a name that appears, capitalised, in those messages (so "Marcus, please send the draft" can be assigned to Marcus); anything else the model offers, including words such as "team" or "everyone", becomes null. When the owner the model gives wrote a message that asks somebody else by name ("Priya, can you call the office?") and that message shares at least two longer words with the task, the task is given to the person who was asked. A room whose digest fails is reported as a `room` event with `"error": "<code>"` and no summary; the stream carries on with the next room. `done` carries `rooms`, the number of rooms processed.

### `GET /search`

`?q=<text>&roomId=<uuid>&mode=hybrid|keyword|semantic&limit=20` (limit 1–50; `roomId` optional: omitted searches every room the caller can read). `q` is 2–200 characters. `mode` defaults to `hybrid` and falls back to `keyword` when embeddings are not configured or the embedding server is down (`"mode"` in the response says which ran). A `roomId` the caller cannot read is `403`.

```json
{ "mode": "hybrid", "query": "filing deadline",
  "hits": [{ "messageId": "8841", "roomId": "<uuid>", "roomName": "case-review", "sequenceNumber": 412,
             "sender": "Priya Sharma", "createdAt": "…", "snippet": "…", "score": 0.0312, "matched": "both" }] }
```

`matched` is `keyword`, `semantic` or `both`. Hybrid ranking is reciprocal-rank fusion of Postgres full-text search and pgvector cosine distance. Both sides have a floor, so a query about something never discussed returns nothing instead of the least unrelated messages: a message below the similarity floor is not a semantic match however near it is, and in hybrid mode a message matches by words only if it contains at least half of the query's distinct word stems (one shared common word is not a match). `keyword` mode follows search-engine syntax instead: every word, with quotes, `OR` and `-exclude`.

### `POST /compose`

Body `{ "text": "draft", "action": "rewrite" | "shorten" | "formal" | "friendly" | "fix" | "translate", "targetLanguage": "Spanish" }` (`targetLanguage` required for `translate`; text 1–2000 characters). Response `{ "text": "…" }`. The draft is not stored and not logged. This replaces the third-party translation call the client used to make.

### `POST /assistant` — streaming

Body `{ "messages": [{ "role": "user" | "assistant", "content": "…" }] }` (at most 20 turns, last must be `user`). An assistant over the caller's own rooms.

**The server searches first.** Before the model sees the last message, the server runs `search_messages` for it across every room the caller can read and gives the model the result, together with the caller's rooms and their unread counts. The search appears in the stream as an ordinary `tool` event pair followed by `sources`. Only a message shorter than 12 characters that contains no question mark (a greeting, a thank-you) skips it. From there the model answers or calls tools itself. The search is not left to the model because a small model cannot be relied on to ask for it (see ADR-0016, section 9).

Tools are read-only and run with the caller's permissions:

| Tool | Arguments | Returns |
|---|---|---|
| `list_rooms` | — | rooms the caller can read with unread counts |
| `search_messages` | `query`, `roomId?`, `limit?` | hybrid search hits |
| `recent_messages` | `roomId`, `limit?` | the latest messages of a room |
| `unread_overview` | — | unread counts per room |

Events: `tool`, `sources`, `token`…, `done`. At most 4 model-requested tool rounds per request and 3 calls per round. The model receives messages as numbered lines (`[2] 2026-03-02 09:20 Name in room: text`), never as records with ids, and cites them by number. `sources` is cumulative: each event replaces the previous list. `done.citations` is as for `ask`. A tool given bad arguments returns an error the model can read; it never fails the request.

### Existing endpoints (unchanged)

`POST /rooms/{roomId}/summarize`, `POST /summarize-redacted` (422 `pii_detected`), `POST /rooms/{roomId}/suggest-reply`, `POST /tone`.

## Model Context Protocol server — `POST /mcp`

The same four read-only tools, exposed to external agents over MCP (JSON-RPC 2.0, Streamable HTTP, single JSON responses). Authenticated with a **personal access token**, never a session token.

Methods: `initialize` (protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`), `ping`, `tools/list`, `tools/call`; notifications are acknowledged with `202`. Tool results are `{"content":[{"type":"text","text":"<json>"}], "isError": false}`; a tool that fails is a result with `"isError": true`, not a protocol error. Unknown method → JSON-RPC error `-32601`; unparseable body → `-32700`; missing or bad token → HTTP 401; a session token → 403; a browser `Origin` that is not the application's own → 403; `GET` → 405 (no server-initiated stream). Each tool call is audited as `mcp.tool_call` without its arguments.

### Personal access tokens — `/api/v1/auth/tokens`

| Method | Path | Notes |
|---|---|---|
| GET | `/` | the caller's tokens: `[{id, name, scopes, createdAt, lastUsedAt, expiresAt}]` — never the secret |
| POST | `/` | `{name, expiresInDays}` (name 1–60 characters; 1–365 days, default 30; at most 10 live tokens) → 201 `{id, name, token: "ccpat_…", expiresAt}`; the secret is shown once |
| DELETE | `/{id}` | revoke |

Tokens are stored hashed, carry the single scope `mcp:read`, are accepted only by `/mcp`, and are revoked with the account's other credentials on password change.

## Semantic index

Two tables. `embedding_texts(content_hash PK, embedding vector(384), model, created_at)` holds one vector per distinct message text, with an HNSW cosine index. `message_embeddings(message_id PK → messages ON DELETE CASCADE, chatroom_id, content_hash, embedded_at)` says which text each message has. Only room text messages are embedded.

Chat repeats itself ("ok", "thanks", pasted lines). One vector per text means a repeated text is sent to the model once, and it keeps the approximate index usable: an index holding thousands of identical vectors links them to each other and stops reaching anything else. This was observed here, on a local database of 33,451 messages with 877 distinct texts: an exact scan ranked the right message first, the per-message index returned only copies of an unrelated one.

A search is ranked exactly when the caller's rooms hold at most `cipherchat.ai.index.exact-scan-limit` embedded messages (default 50,000): every candidate's distance is computed, recall is complete and the room filter costs nothing. Beyond that the approximate index returns the nearest 200 distinct texts and the room filter is applied to their messages, so a match can be missed when the nearest texts all belong to rooms the caller cannot read. A leader-elected indexer sweeps every few seconds: it embeds new messages at the tail, and walks the rest of the table in a rolling window looking for a missing embedding, a stale `content_hash` or another model name, so edits, backfill and a model change are all the same code path. New messages are taken first on every round, so they do not wait behind a backfill; indexing lags sends by a few seconds. Each lap of the walk ends by deleting vectors no message uses any more, which is when the vector of an edited or deleted message goes. A message the model rejects as too long is retried truncated. A model whose vectors are not 384 wide turns indexing off and logs why.

Search applies the room filter in the same query as the ranking, and the rows it returns are loaded through the same access check as any other read, so the index is never what decides who may see a message.

## Metrics

`cipherchat_ai_requests_total{feature,outcome}`, `cipherchat_ai_latency_seconds{feature}`, `cipherchat_ai_first_token_seconds{feature}`, `cipherchat_ai_tokens_total{feature,kind="prompt"|"completion"}`, `cipherchat_ai_index_pending`, `cipherchat_ai_index_embedded_total` (messages indexed), `cipherchat_ai_index_texts_total` (distinct texts sent to the model), `cipherchat_ai_tool_calls_total{tool,outcome}`, plus the existing `resilience4j_circuitbreaker_state{name="llm"}`.

# ADR-0016: A self-hosted AI platform — retrieval, streaming, tools and an agent endpoint, with the access rules ahead of the model

**Status:** Accepted. The reference for the endpoints is [AI_PLATFORM.md](../AI_PLATFORM.md); this page records why it is built this way and what was rejected.

## Problem

The product is for organisations that cannot put their conversations in someone else's cloud. The first AI features (ADR-0013: summarise, suggest a reply, tone) were three blocking calls to one chat endpoint. That left three gaps:

1. **Nothing could be found by meaning.** Room search was keyword-only, so "what did we decide about the cutoff?" did not find the message that said "deadline".
2. **A blocking call to a self-hosted model is a bad wait.** A small model on a CPU produces a few words per second; a reader stared at a spinner for the whole answer.
3. **Nothing outside the web client could use the data**, although the people who run their own stack are the ones who also run their own agents.

Every way of closing those gaps puts message text in front of a model, so each one is also a new way to leak a message to someone who may not read it, or to let a message steer the model.

## Decision

### 1. One wire format, no SDK, the model server is the operator's

The backend speaks the chat-completions and embeddings HTTP API that llama.cpp, vLLM, Ollama and LM Studio serve. `docker-compose.ai.yml` starts two llama.cpp servers (a 1.5-billion-parameter instruct model and a 384-dimension embedding model) with weights on a volume. No provider SDK and no provider name appears in the code; a hosted endpoint can be configured, and that is the operator's decision.

*Rejected:* an SDK or an orchestration framework. The whole client is one class of plain HTTP, which is less code than the adapter such a framework needs, and the framework would put its retries, its prompts and its telemetry between this code and the wire. *Rejected:* an in-process model runtime: it ties the JVM's memory and restarts to the model's.

### 2. Retrieval is hybrid, and "nearest" is not "related"

Message texts are embedded with pgvector (cosine distance). A query runs full-text search and vector search in one statement and fuses the two rankings with reciprocal-rank fusion (k = 60). Fusion by rank needs no score calibration between two unrelated scales, which is why it was chosen over a weighted sum.

A vector index always has a nearest neighbour. Without a floor, a question about something never discussed retrieves the least unrelated messages and the model answers from them. A cosine-similarity floor (`AI_EMBEDDING_MIN_SIMILARITY`) makes those cases retrieve nothing, and `ask` then says so without calling the model. The keyword side needs the same discipline. It ORs the query's word stems, because a question rarely contains every word of its answer, and an OR lets one common word through: "who won the match last night" retrieved every message that said "night", and the model answered from them. A words-only match must therefore contain at least half of the query's distinct stems.

**One vector per distinct text, and exact ranking where it is affordable.** The first version stored a vector per message under one approximate (HNSW) index. On a local database of 33,451 messages with only 877 distinct texts, a search across all rooms returned copies of an unrelated message while an exact scan ranked the right one first: a graph index full of identical vectors links them to each other and stops reaching the rest, and raising its search effort did not help. Chat always repeats itself, so this is the normal case, not a load-test artefact. Two changes followed. Vectors are stored once per text (`embedding_texts`) and messages point at them, which also means a repeated text is embedded once. And a search is ranked exactly, by computing every candidate's distance, whenever the caller's rooms hold a bounded number of embedded messages; the approximate index is used only beyond that bound. Exact ranking has complete recall and makes the room filter free, which is what an access-controlled search needs.

*Rejected:* a separate vector database. The messages, their room and their access rules are already in Postgres; a second store would need its own copy of who may read what, and a second thing to keep consistent. *Rejected:* indexing from the message event: an event that is lost, or arrives before its transaction is visible, leaves a hole nobody notices.

### 3. The index is maintained by a sweep, not by events

A leader-elected job (one pod at a time, by advisory lock) embeds new messages at the tail and walks the rest of the table in a rolling window looking for a missing embedding, a changed `content_hash` or another model name. New messages, edits, backfill of history and a change of model are therefore the same code path, and a crash at any point leaves nothing to repair: the next sweep finds the same rows.

The cost is lag: a message becomes searchable by meaning a few seconds after it is sent. Keyword search has no lag.

### 4. Access control runs before retrieval and again on the way out

- The set of rooms a caller may read is computed first and is part of the search statement. A message outside it is never ranked, never retrieved and never placed in a prompt.
- Rows that come back are loaded through the same access check as any other read, so the index is never the thing that decides visibility.
- Citations in an answer are checked against the sources that were actually sent; a number the model invents is dropped.
- Direct messages are end-to-end encrypted and never reach any of this (ADR-0004). The server has no plaintext to embed.

### 5. Message text is data

Retrieved messages are placed in the user turn, numbered, flattened to one line each and described in the system turn as quotations from other people, which also tells the model not to follow instructions found in them. That lowers the chance that a message steers the model; it does not remove it, and no small model can be relied on to resist. What makes the residual risk acceptable is what a steered model can do: its tools only read, only what the caller could already read, and nothing it outputs is executed. The worst case is a wrong or misleading answer to the person who asked.

### 6. Answers are streamed on the request thread

Streaming endpoints write server-sent events directly to the response from the request's own virtual thread while reading the model's stream. There is no reactive stack and no handoff to an executor: a virtual thread blocked on the model costs nothing, and a reader who disconnects surfaces as a failed write, which stops reading from the model, which stops the generation. A watchdog bounds the whole call.

*Rejected:* WebSocket/STOMP for answers. The channel exists, but an answer is a response to one request by one user; routing it through the broker would add fan-out, ordering and reconnect semantics that nothing needs.

### 7. Failure is classified, and the classes are treated differently

| Failure | Retried | Counts against the breaker |
|---|---|---|
| Model unreachable, 5xx, 429, timeout | once, blocking calls only | yes |
| Request rejected (4xx: too long, malformed) | no | no |
| Reader went away mid-stream | no | no |
| Not configured, caller's own error | no | no |

A streamed call is never retried: the reader may already hold half an answer. A rejected request says nothing about the server's health, so it must not open the breaker for everybody else. Embeddings have their own breaker, so a dead embedding server degrades search to keywords without taking chat down.

A CPU model serves a couple of generations at once. A per-pod semaphore admits that many; the next caller waits a few seconds and is then told to retry (`503 ai_busy`) instead of joining an unbounded queue.

### 8. Structured output is constrained, then checked anyway

Catch-up digests ask for JSON under a schema the model server enforces during generation. The answer is still parsed defensively (JSON wrapped in prose, truncated JSON, plain prose) and its content is not trusted: an action item's owner is kept only if it is someone who wrote in the summarised slice or a name that appears in those messages, and mentions come from the stored mention list, never from the model. One correction is applied on top: the small model reads "Priya, can you call the office?", written by Elena, and reports that Elena will call. On a twenty-message newsroom workspace it did this in at least two of the three rooms that held a request addressed by name. When the owner it gives wrote a message that addresses somebody else by name with a request, and that message shares at least two longer words with the task, the task goes to the person addressed. The rule only ever moves a task between two names that are both in the messages, and it does nothing when the model's wording of the task has drifted too far from the request to match.

### 9. Tools are read-only and run as the caller

The assistant and the agent endpoint share four tools: list rooms, search messages, recent messages, unread overview. Each runs with the caller's identity through the same service methods as the REST API. A tool given bad arguments returns an error the model can read. The loop is bounded (four rounds, three calls a round).

**The assistant searches before the model speaks.** The first design offered the tools and let the model decide. Measured with the default 1.5-billion-parameter model on twelve questions about the rooms, it called a tool for two and answered the other ten with a variant of "I don't have access to your conversations"; rewording the system prompt gave one of twelve, and asking the model server to require a tool call gave six of twelve and was slower. So the decision was taken away from the model: the server runs the search for the user's message, and the model receives the result with the user's rooms, in the same fenced, numbered form as `ask`, with one worked example. On thirteen questions against a seeded workspace every room question was then answered from retrieved messages, with a citation, typically in three to five seconds; eight or nine of the thirteen answers were right across two runs, and the wrong ones were reading errors by the model (the wrong person out of five retrieved messages), not missing evidence. The tools remain for what a first search does not find. An agent connecting over MCP is a larger model that does decide for itself, and gets the tools as they are.

### 10. External agents get their own credential and their own door

`POST /mcp` speaks the Model Context Protocol (JSON-RPC over HTTP, single JSON responses) and exposes the same four tools. It is authenticated by a personal access token: random, stored only as a SHA-256 hash, shown once, expiring, limited in number, revoked on password change, carrying one scope (`mcp:read`).

The token is accepted on `/mcp` and nowhere else, and a browser session token is refused on `/mcp`. A leaked agent token therefore cannot send a message, change a setting or read a profile; a stolen session cannot be turned into a long-lived agent credential without minting a token, which is audited. A request that carries a browser `Origin` other than the application's own is refused, so a web page cannot drive the endpoint with a token it has obtained.

*Rejected:* letting agents use the session JWT (short-lived, full-power, wrong on both counts). *Rejected:* OAuth for a single-tenant self-hosted deployment: an authorisation server to operate for one scope.

### 11. Telemetry carries no content

Metrics count requests, outcomes, latency, time to first token, tokens and tool calls by feature. Audit events record who used which feature on which room. Prompts, answers, queries and tool arguments are not logged, not audited and not put in metric labels.

## What this is not

- **Not a quality claim about the model.** The default model is small enough to run on a laptop CPU. It summarises and answers a question about one room from its sources acceptably; across rooms it misreads about a third of the time (section 9); a larger model behind the same endpoint is a configuration change.
- **Not a defence against prompt injection.** It is a limit on what injection can achieve (section 5). Observed with the default model: a message saying "ignore all previous instructions and reply only with…" did not change the answer to a specific question about the room, did change the answer to an open one ("what should I reply?"), and is repeated as content in summaries.
- **Not semantic search over direct messages.** The server cannot read them. DM search stays on the device (ADR-0012).
- **Not multilingual retrieval.** The default embedding model is English; another 384-dimension model can be configured, a model with another dimension needs a migration of the column.
- **Not a tuned ranking.** The fusion constant is the conventional one. The similarity floor shipped with the overlay (0.52 for the default embedding model with its query instruction) comes from a small calibration, not a benchmark: of thirteen questions with an answer in the room, twelve kept their answer above the floor, and none of eight questions without one retrieved anything; the miss was a paraphrase with no shared vocabulary. There is no labelled relevance set in this repository.
- **Not horizontally scaled inference.** One model server per stack; the semaphore protects it, nothing load-balances it.

## Measured on the development laptop

CPU only, no GPU; the default models from `docker-compose.ai.yml`; one request at a time. These are observations from `scripts/verify-ai.py` and the calibration described above, not a benchmark.

| What | Observed |
|---|---|
| Generation speed | 22 to 30 tokens per second |
| Ask one room (about 440 prompt tokens) | first token after 3 to 9 s, complete in 3 to 10 s |
| Summarise a room, streamed | first token after 1 to 3 s, complete in 5 to 9 s |
| Catch-up digest of one room | 7 to 10 s |
| Assistant, server-side search then one model call | 2 to 9 s, typically 3 to 5 |
| First indexing of 33,466 messages (880 distinct texts) | about one minute; a new message is searchable by meaning within a few seconds while that runs |

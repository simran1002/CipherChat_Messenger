# Database Design

PostgreSQL 17, schema owned by Flyway (`backend/src/main/resources/db/migration`). Hibernate runs with `ddl-auto: validate` — the entities must match the migration or the app refuses to start; the migration, not the ORM, is the source of truth.

## Principles

1. **Invariants live in the database.** Every "this must happen exactly once" or "these two rows cannot both exist" is a unique index, not a check in application code. Redis and application logic are fast paths; Postgres is the backstop that makes them safe under races, restarts and bugs.
2. **UUIDs for anything that appears in a URL** (users, rooms, conversations) — non-enumerable. **BIGINT identity for messages** — 8-byte keys, cheap indexes, natural ordering, and the id doubles as the DM cursor.
3. **Read models are queries, not columns.** Unread counts, member counts and previews are computed with indexed queries at read time; nothing is denormalised that could go stale.
4. **JSONB only for genuinely opaque data** (E2EE envelopes, notification payloads, audit metadata). Everything the server needs to query is a real column.

## Entity overview

```
users ──┬── refresh_tokens          (device sessions; hashed tokens)
        ├── two_factor              (sealed TOTP seed + hashed backup codes)
        ├── user_keys / key_backups (E2EE public bundle; opaque recovery blob)
        ├── chatroom_members ──── chatrooms ──── messages ──┬── message_reactions
        │                                       │          ├── message_status (delivered/read receipts)
        │                                       └── room_read_state (per-user watermark)
        ├── conversations (user_low < user_high) ──── dm_messages (JSONB envelope)
        ├── notifications
        └── audit_logs
processed_events        (Kafka consumer idempotency ledger)
event_publication       (Spring Modulith outbox — owned by Flyway V2 like every other table)
```

## Tables that carry design decisions

### `messages`

| Column | Notes |
|---|---|
| `id BIGINT IDENTITY` | primary key, insertion order |
| `chatroom_id`, `sender_id` | FKs |
| `sequence_number BIGINT` | per-room, gapless; **`UNIQUE (chatroom_id, sequence_number)`** |
| `client_message_id UUID` | **partial unique index on `(chatroom_id, client_message_id)` `WHERE client_message_id IS NOT NULL`** — scoped to the room, like the DM table's |
| `body`, `type`, file/location columns, `reply_*`, `mentions UUID[]`, `pinned`, `edited`, `expires_at` | |
| full-text search | **GIN** expression index on `to_tsvector('english', body)` — the query uses the same expression so the planner matches it |

Two indexes implement exactly-once persistence:

- `(chatroom_id, sequence_number)` unique: the Redis `INCR` counter hands out slots; if the counter were ever wrong (Redis flushed, seeded from a stale max) the second writer to a slot fails instead of producing two messages with one sequence.
- `(chatroom_id, client_message_id)` unique: a client retry that slipped past the Redis dedup key (TTL expired, Redis restarted) hits this and is resolved to the original row — the ACK still says `duplicate: true`. Scoped to the room on purpose: a table-wide key made a client id colliding with one used in ANY other room fail the insert, and let the duplicate lookup answer with another room's message (V5).

History is paginated on `sequence_number` (`WHERE sequence_number < :before ORDER BY sequence_number DESC LIMIT n+1`) — an index range scan regardless of room size, unlike `OFFSET`.

Self-destructing messages: Postgres has no TTL index, so `expires_at` is indexed and swept every minute.

### `room_read_state` and `message_status`

Unread counts are `count(*) WHERE sequence_number > last_read_sequence` per room — one indexed range count per row of the sidebar, no per-message flags. `message_status` holds per-user delivered/read receipts; `mark read up to sequence N` is an upsert with `GREATEST(existing, N)` so out-of-order acknowledgements never move a watermark backwards.

### `conversations`

`(user_low, user_high)` with a CHECK `user_low < user_high` and a unique index: (a,b) and (b,a) are the same row by construction, and two users clicking "start" simultaneously produces one conversation (the loser re-reads). One subtlety the integration suite caught: PostgreSQL orders UUIDs as unsigned bytes while `java.util.UUID.compareTo` is signed, so the application orders the pair by the canonical hex string (`Conversation.compareUnsigned`) — otherwise about half of all pairs violate the CHECK. `ConversationOrderingTest` pins this.

### `dm_messages`

| Column | Notes |
|---|---|
| `type` | `e2ee/v1` or `plaintext-legacy` (pre-E2EE history stays readable, clearly typed) |
| `body` | legacy plaintext only |
| `envelope JSONB` | `{v, sessionId, ctr, ct, init?}` — server-opaque |
| **replay index** | `UNIQUE (conversation_id, sender_id, (envelope->>'sessionId'), ((envelope->>'ctr')::bigint))` |

The replay index is the server's contribution to the E2EE protocol: a counter within a session is spent exactly once, even if the client is malicious, even across replicas. A retry of the same message (same `client_message_id`) is absorbed as a duplicate; a *different* message reusing `(sessionId, ctr)` is refused with `409 replayed_counter`. The server never has the keys to check anything else — and does not need to.

### `users`

`UNIQUE (lower(email))` — case-insensitive uniqueness at the index, not via a lowercased shadow column. `password_hash` is BCrypt(12); login uses a constant dummy hash for unknown emails so timing does not reveal whether an address exists. `version` enables optimistic locking on profile updates.

### `refresh_tokens`

Only the SHA-256 of the token is stored; rotation is `DELETE … WHERE token_hash = ? RETURNING …` — atomic consume, so a replayed refresh token finds nothing (the signature of theft, audited as `user.refresh_rejected`).

### `two_factor`

The TOTP seed is sealed with AES-256-GCM under a key derived from `SEAL_SECRET` (a DB dump alone cannot generate codes); backup codes are BCrypt-hashed, stored as `text[]`, burned on use.

### `processed_events`

`PRIMARY KEY (consumer, event_id)`; `INSERT … ON CONFLICT DO NOTHING` is the idempotency claim (see `KAFKA_DESIGN.md`). Indexed on `processed_at` for the retention sweep.

### `embedding_texts`, `message_embeddings` and `ai_index_state`

Derived data that can be dropped and rebuilt. `embedding_texts(content_hash PK, embedding vector(384), model, created_at)` holds one vector per distinct message text, keyed by the md5 of the text. `message_embeddings(message_id PK → messages ON DELETE CASCADE, chatroom_id, content_hash, embedded_at)` maps each embedded room message to its text; `chatroom_id` is copied from the message so the room filter needs no join to `messages`. A row is stale when its `content_hash` no longer matches the message (it was edited) or its text's `model` is not the configured one. `ai_index_state` is a single row holding the position of the rolling scrub.

The split exists because messages repeat. A vector per message embeds the same text many times and fills the approximate index with identical vectors, which degrades it until it returns only duplicates; a vector per text avoids both. A text row no message points at (after an edit or a delete) is removed at the end of each scrub lap.

The migration creates the two embedding tables only if the `vector` extension is available; without it the application runs with keyword search only. The Compose and test images ship the extension. On a managed Postgres it has to be allowed for the database before the migration runs; if it is enabled later, run the statements of the migration's second block by hand, since an applied migration is not run again.

### `personal_access_tokens`

Credentials for external agents. `token_hash CHAR(64) UNIQUE` is the SHA-256 of the secret, which is high-entropy and random, so a fast hash is sufficient and lookups stay an index probe; the secret itself is never stored. `scopes`, `expires_at` and `last_used_at` are checked or updated on every use.

## Indexing summary

| Access pattern | Index |
|---|---|
| room history page | `(chatroom_id, sequence_number)` |
| unread count | same index, range + count |
| DM history page | `(conversation_id, id)` |
| sidebar preview per conversation | `DISTINCT ON (conversation_id) … ORDER BY conversation_id, id DESC` on the same index |
| full-text search in a room | GIN expression index on `to_tsvector('english', body)`, ILIKE fallback for short/non-word queries |
| search by meaning | exact distance over `message_embeddings (chatroom_id)` ⋈ `embedding_texts` for a bounded scope; HNSW on `embedding_texts.embedding` (cosine) beyond it |
| expiry sweep | partial index `WHERE expires_at IS NOT NULL` |
| inbox | partial `(user_id, created_at DESC) WHERE NOT read` |
| audit by actor / by action | `(actor_id, created_at DESC)`, `(action, created_at DESC)` |

## Connection budget

HikariCP `maximum-pool-size` (`DB_POOL_SIZE`, default 20) × backend replicas must stay below Postgres `max_connections` (RDS parameter group sets 400; Compose sets 200). The Kubernetes ConfigMap sets 10 per pod for a 10-pod ceiling. Virtual threads mean request threads are cheap; DB connections are the scarce resource, which is why the pool, not the thread count, is the knob.

## Migrations

One versioned SQL file per change (`V2__…sql`). Rules: additive first (new nullable column → backfill → constraint), never rename in place, never edit an applied migration. The outbox table (`event_publication`) is a Flyway migration too (V2): Hibernate validates Modulith's `JpaEventPublication` entity with the rest of the persistence unit, so a framework-side initializer would run too late — found when the integration suite first ran against a real database.

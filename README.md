<div align="center">

# 🔐 CipherChat Messenger

### Messaging that proves its guarantees.

**Self-hostable secure team messaging** for organizations that can't put sensitive
conversations in a third-party SaaS — legal clinics, healthcare practices, newsrooms.

*Exactly-once delivery enforced by the database. DMs even the server admin can't read.*

![CI](https://github.com/simran1002/CipherChat_Messenger/actions/workflows/ci.yml/badge.svg)
![CodeQL](https://github.com/simran1002/CipherChat_Messenger/actions/workflows/codeql.yml/badge.svg)
![Release](https://img.shields.io/github/v/release/simran1002/CipherChat_Messenger?include_prereleases&label=release)
![Java](https://img.shields.io/badge/Java-21-b07219)
![Spring Boot](https://img.shields.io/badge/Spring%20Boot-4.1-6db33f)
![Kafka](https://img.shields.io/badge/Kafka-outbox%20%2B%20DLT-231f20)
![E2EE](https://img.shields.io/badge/E2EE-AES--256--GCM%20%2B%20X3DH-8b5cf6)
![License](https://img.shields.io/badge/license-MIT-blue)

[Why it's different](docs/WHY-DIFFERENT.md) ·
[Architecture](docs/ARCHITECTURE.md) ·
[System design](docs/SYSTEM_DESIGN.md) ·
[Low-level design](docs/LLD.md) ·
[API](docs/API.md) ·
[15 ADRs](docs/adr/) ·
[Demo script](docs/DEMO.md)

<img src="docs/media/screenshots/chatroom.png" alt="A live room: reactions, @mentions, a pinned message, presence roster, typing indicator — over the exactly-once delivery pipeline" width="900"/>

</div>

---

## The system in one diagram

```mermaid
flowchart LR
    A[Browser A] & B[Browser B] -- HTTPS · WSS/STOMP --> LB[nginx / ALB<br/>least_conn, no sticky sessions]
    LB --> P1[backend pod 1]
    LB --> P2[backend pod 2]
    P1 & P2 --> PG[(PostgreSQL<br/>truth · unique-index backstops<br/>transactional outbox)]
    P1 & P2 --> R[(Redis<br/>rate limits · sequences · dedup<br/>presence · WS fan-out)]
    PG -. outbox .-> K[(Kafka<br/>message · presence · audit events<br/>retry → DLT)]
    K --> C[consumer groups<br/>notifications · audit · analytics]
    P1 & P2 -. /actuator/prometheus .-> PR[Prometheus]
    style PG fill:#14532d,stroke:#16a34a,color:#fff
    style R fill:#7f1d1d,stroke:#dc2626,color:#fff
    style K fill:#1f2937,stroke:#6b7280,color:#fff
```

One **Java 21 / Spring Boot 4 modular monolith** (Spring Modulith — module boundaries fail the build when violated) in front of three stores with three distinct jobs: **Postgres is truth, Redis is coordination, Kafka is everything that happens afterwards.** Details: [ARCHITECTURE.md](docs/ARCHITECTURE.md), [ADR-0010](docs/adr/0010-java-spring-modular-monolith.md).

## The four load-bearing guarantees

| Guarantee | Mechanism | Where it is enforced |
|---|---|---|
| **Exactly-once persistence** over at-least-once transport | client UUID + ACK/retry → IndexedDB offline queue → Redis `SET NX` dedup → seeded per-room `INCR` sequence → **`UNIQUE (room, sequence)` and `UNIQUE (room, client_message_id)`** | the database. Redis only makes the common case fast; the unique indexes make a wrong counter or a missed dedup impossible to persist. `MessagingIT` double-sends and asserts one row |
| **Operator-proof DMs** | X3DH-lite, per-direction HMAC-SHA256 chains, AES-256-GCM with routing-bound AAD, padding, session rotation — attachments included | client crypto pinned to RFC/NIST vectors; server verifies the **Ed25519 prekey signature**, validates envelope structure, and enforces **`UNIQUE (conversation, sender, sessionId, ctr)`** — a counter is spent once, cluster-wide. `DirectMessageIT` replays a counter and gets `409 replayed_counter` |
| **Failure survival** | stateless pods, Redis pub/sub fan-out, graceful drain (`maxUnavailable: 0`, preStop, grace > shutdown), **transactional outbox** so Kafka being down never fails a send, idempotent consumers with a `processed_events` ledger and DLT | `docker compose … --scale backend=2` and kill a pod; publications queue in Postgres and replay; `KafkaConsumersIT` |
| **Content-free observability** | Actuator + Micrometer → Prometheus; `cipherchat.*` counters and p50/p95/p99 send latency; structured JSON logs with correlation ids; in-app metrics page | every metric passes one test: *could this line reveal what someone said?* Counts, latencies, outcomes only |

## Privacy beyond transport encryption

Four client-heavy capabilities, each with an ADR that states its limits:

| Capability | What it does | Decision record |
|---|---|---|
| **Double Ratchet sessions (opt-in)** | per-message forward secrecy and post-compromise recovery for DMs; envelope v2 rides the same server replay index. Plaintext lives in a per-conversation encrypted vault, so **deleting one key shreds the conversation on that device** | [ADR-0011](docs/adr/0011-double-ratchet-and-shredding.md) |
| **On-device encrypted search** | ranked, typo-tolerant search over decrypted DMs in a Web Worker; index snapshots are AES-GCM sealed at rest; the server never sees a query | [ADR-0012](docs/adr/0012-on-device-encrypted-search.md) |
| **PII redaction in front of the LLM** | the browser replaces names, emails, phones, cards and ids with stable tokens and keeps the map; the gateway re-scans and **fails closed (`422`)**; the answer is rehydrated locally | [ADR-0013](docs/adr/0013-pii-redaction-before-llm.md) |
| **Delta sync + background flush** | reconnect fetches only messages after the client's per-room sequence cursor, negotiated as CBOR; a service worker drains the offline queue after the tab is closed, safely, because every send is idempotent | [ADR-0014](docs/adr/0014-delta-sync-and-background-flush.md) |

## Room intelligence on your own hardware

Rooms are server-readable by design, so the server can reason over them. It does so with models the operator runs: one Compose overlay starts a small chat model and an embedding model on CPU, and nothing leaves the machine. Direct messages never take part: the server has no plaintext to give a model. Contract and limits: [AI_PLATFORM.md](docs/AI_PLATFORM.md), [ADR-0016](docs/adr/0016-self-hosted-ai-platform.md).

| Capability | What it does | What keeps it honest |
|---|---|---|
| **Search by meaning** | `Ctrl+K` searches every room you can read by words and by meaning (pgvector + Postgres full-text, fused by reciprocal rank) | the room filter is part of the query; a similarity floor and a word-overlap floor make "never discussed" return nothing instead of the nearest noise |
| **Ask a room** | a streamed answer from the room's own messages, each statement followed by the number of the message it rests on | citations are checked against the messages that were retrieved; when nothing related is found, no model is called |
| **Catch me up** | one digest per unread room: summary, decisions, action items, your mentions | JSON constrained by a schema, then checked anyway: an owner must be a name from the messages; mentions come from the database, not the model |
| **Assistant** | answers across rooms; the server searches before the model speaks, then the model may use four read-only tools | tools run as the caller; the search is not left to the model's judgement, because a small model skips it |
| **Writing help** | rewrite, shorten, change tone, fix grammar, translate a draft, with undo | the draft is not stored or logged; this replaced a third-party translation call |
| **Agents** | the same four tools over the Model Context Protocol at `POST /mcp` | a personal access token that works only on that endpoint, is stored hashed, expires, and dies with a password change |

```bash
docker compose -f docker-compose.yml -f docker-compose.ai.yml up --build   # + chat model and embedding model on CPU
```

With no model configured every one of these is hidden and the rest of the product is unaffected; keyword search keeps working.

The four shots below are one signed-in session against that overlay on a laptop CPU: a three-person workspace
of twenty messages, and whatever the 1.5-billion-parameter model wrote on that run. The timing and token line
under each answer is the product's own.

<table>
<tr>
<td width="50%" valign="top">
<strong>Catch me up.</strong> One digest per unread room. The mention is read from the database; the owner
chips are names checked against the messages.<br/><br/>
<img src="docs/media/screenshots/ai-catch-up.png" alt="Catch-up dialog: a summary, a decision, two action items with owners and the reader's mention for one room, and summaries for two more"/>
</td>
<td width="50%" valign="top">
<strong>Ask a room.</strong> The answer streams in beside the conversation; the numbered chip opens the message
it rests on, shown underneath as a source.<br/><br/>
<img src="docs/media/screenshots/ai-ask.png" alt="A room with the co-pilot panel open: a question, a two-sentence answer with a citation chip, and the cited message listed as its source"/>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<strong>Search by meaning.</strong> "Over budget" finds the message that says "overrun"; the badge says
whether a hit matched by words, by meaning or both.<br/><br/>
<img src="docs/media/screenshots/ai-search.png" alt="Command palette searching room messages: the top hit is the dredging overrun message, labelled as a match by meaning"/>
</td>
<td width="50%" valign="top">
<strong>Assistant.</strong> A question with no room named: the server searches first, the answer cites a
message from a private room the reader belongs to.<br/><br/>
<img src="docs/media/screenshots/ai-assistant.png" alt="Assistant drawer: a searched-messages line, a one-sentence answer with a citation, and the source message with its room"/>
</td>
</tr>
</table>

## The product — one real session

Every shot below comes from a single scripted three-user session against a live
stack (Playwright driving three isolated browser contexts). The messages, unread
counts, safety number and ciphertext are genuine state — nothing is mocked or
composited. The captures predate the Java backend: the pages are unchanged, but
the numbers on the metrics screenshot were produced by the previous Node
implementation (see *Verification status* below for what the Java backend has
been measured on).

<table>
<tr>
<td width="50%" valign="top">
<strong>Encrypted DMs — with attachments.</strong> The green chip is load-bearing:
message bodies and the PDF travel as AES-256-GCM envelopes; name, size and key
ride <em>inside</em> the sealed payload.<br/><br/>
<img src="docs/media/screenshots/dm-encrypted.png" alt="An E2EE DM conversation with an encrypted PDF attachment"/>
</td>
<td width="50%" valign="top">
<strong>Safety numbers.</strong> Signal-style 60-digit fingerprint of both
identity keys — compare out-of-band, mark verified, and any key change after
that raises a banner.<br/><br/>
<img src="docs/media/screenshots/safety-number.png" alt="Safety number verification modal"/>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<strong>One-time recovery code.</strong> Keys never leave the browser, so a new
device needs either this 8-group code (unwraps a server-held opaque blob) or an
explicit reset that peers can see.<br/><br/>
<img src="docs/media/screenshots/e2ee-recovery.png" alt="E2EE setup: one-time recovery code with explicit acknowledgment"/>
</td>
<td width="50%" valign="top">
<strong>Rooms dashboard.</strong> Membership roles, private rooms, and unread
watermarks computed from per-room read sequences — cross-replica, so badges
survive landing on a different pod.<br/><br/>
<img src="docs/media/screenshots/dashboard.png" alt="Dashboard with unread badges, roles and a private room"/>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<strong>Two-factor authentication.</strong> TOTP enrollment with QR + manual
secret, live-code confirmation, single-use backup codes — and a password-step
pending token the access-token verifier rejects by construction.<br/><br/>
<img src="docs/media/screenshots/twofactor.png" alt="TOTP two-factor enrollment: QR code, manual secret, live-code confirmation"/>
</td>
<td width="50%" valign="top">
<strong>Search the unsearchable.</strong> The server can't search ciphertext,
so DM search runs on-device over decrypted content — here matching a message
<em>and an attachment's filename that only ever existed inside the sealed
envelope</em>.<br/><br/>
<img src="docs/media/screenshots/dm-search.png" alt="On-device search over an end-to-end encrypted conversation"/>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<strong>Content-free observability.</strong> The in-app metrics page reads the
same registry Prometheus scrapes: delivery rate, dedup hits, live percentiles.<br/><br/>
<img src="docs/media/screenshots/metrics.png" alt="Live metrics dashboard: delivery counters and latency percentiles"/>
</td>
<td width="50%" valign="top">
<strong>The landing page states the same claims</strong> the docs defend and the
tests enforce — measured numbers, not adjectives.<br/><br/>
<img src="docs/media/screenshots/landing.png" alt="Landing page built around the four guarantees"/>
</td>
</tr>
</table>

**And here is a DM as the server stores it** — one row of `dm_messages`:

```sql
 id  | conversation_id | sender_id | client_message_id                    | type    | body | envelope
-----+-----------------+-----------+--------------------------------------+---------+------+------------------------------------------------------------------
 412 | 0f3c…c11        | 9b21…e07  | 7073f258-63fa-446e-8c96-747c76dab316 | e2ee/v1 |      | {"v":1,"sessionId":"9a69f930-…","ctr":0,"ct":"7rPAYdmK+j5WVlAx7HTJ06xEc0se…"}
```

The unique index on `(conversation_id, sender_id, envelope->>'sessionId', (envelope->>'ctr')::bigint)` is the server's whole cryptographic contribution to the conversation — and the only one it needs.

## Stack

| Layer | Choice | Why |
|---|---|---|
| Language / framework | Java 21 (virtual threads), Spring Boot 4.1, Spring Modulith | one deployable, compile-time module boundaries, event-driven internals |
| Data | PostgreSQL 17 + Flyway, Hibernate `validate` only | invariants as constraints; schema owned by migrations |
| Coordination | Redis 7 (Lua token bucket, INCR sequences, SET NX dedup, TTL presence, pub/sub) | shared across replicas; never a source of truth |
| Events | Kafka (KRaft) via Modulith transactional outbox; idempotent consumer groups; exponential retry → DLT | durable "afterwards" without touching the send path |
| Real-time | STOMP over WebSocket, simple broker, Redis cross-pod bridge | no polling fallback → no sticky sessions |
| Security | Spring Security, HS256 JWT (15 min), rotating hashed refresh tokens, BCrypt(12), TOTP 2FA, RBAC | [SECURITY.md](docs/SECURITY.md) |
| Attachments | `local` or S3/MinIO driver; presigned PUT for encrypted blobs | ciphertext never transits the app |
| Resilience | Resilience4j (LLM client), Kafka DLT, rate limiter fail-open | degrade, don't cascade |
| AI | self-hosted llama.cpp servers behind the chat-completions and embeddings HTTP API, pgvector, server-sent events, Model Context Protocol | no SDK, no provider in the code; [AI_PLATFORM.md](docs/AI_PLATFORM.md) |
| Observability | Actuator, Micrometer/Prometheus, ECS JSON logs, `X-Request-Id` | content-free by construction |
| Frontend | React 18 + Vite + TypeScript + Tailwind; E2EE client in `src/crypto` | unchanged pages; one STOMP adapter |
| Delivery | Docker (layered, non-root), Compose (+ scale-out), Kubernetes (HPA/PDB/probes), Terraform (AWS), Render blueprint, GitHub Actions | [DEPLOYMENT.md](docs/DEPLOYMENT.md) |

## Quickstart

```bash
docker compose up --build                       # Postgres + Redis + Kafka + backend + frontend → http://localhost:3000
docker compose -f docker-compose.yml -f docker-compose.scale.yml up --build --scale backend=2   # nginx least_conn → 2 replicas
docker compose --profile s3 up --build          # + MinIO, uploads via the S3 driver
docker compose -f docker-compose.yml -f docker-compose.ai.yml up --build   # + self-hosted chat and embedding models (about 1.2 GB of weights on first start)
```

Backend from the IDE with dependencies in Docker, and everything about local work: [LOCAL_DEVELOPMENT.md](docs/LOCAL_DEVELOPMENT.md). API reference: `/swagger-ui.html` on a running backend, or [API.md](docs/API.md).

## Tests & CI

```bash
cd backend && ./mvnw test        # unit + Modulith boundary tests (no Docker)
cd backend && ./mvnw verify      # + Testcontainers integration tests: real Postgres, Redis, Kafka, STOMP
cd chat-front && npm test        # components, hooks, offline queue, crypto known-answer tests

docker compose up -d --build --wait
cd e2e && npm ci && npx playwright install chromium && npm test   # end to end: real browsers + hostile clients
python scripts/verify-stack.py --chaos                            # Redis paused, Kafka down past its timeout
```

Integration suites exercise the *contract*, not the code: auth rotation and replayed-cookie rejection, double-send absorption with gapless sequences, private-room 403s, E2EE replay `409`, a Kafka-fed notification appearing exactly once, a STOMP send ACKed and broadcast to another socket. The **end-to-end suite** ([`e2e/`](e2e), Playwright) then drives the whole composed stack: two real browsers exchanging end-to-end encrypted messages while the test asserts the server holds only ciphertext, a second account on the same browser inheriting nothing from the first, forged STOMP frames refused, a stolen refresh cookie revoking its whole session family, 30 concurrent sends landing gapless. CI runs all of it, gates coverage with JaCoCo, formats with Spotless, scans lockfiles and images with Trivy, publishes images to GHCR and deploys only after the end-to-end job is green. What each layer proves, and the defects the end-to-end layer found that every lower layer had passed: [docs/TESTING.md](docs/TESTING.md).

Crypto (client) is pinned to **RFC 7748 / 8032 / 5869 and NIST GCM test vectors**, with tamper, replay, out-of-order and rotation-boundary suites and a committed golden transcript. The server's TOTP is checked against the **RFC 6238** vectors.

## CI/CD

Four workflows under `.github/workflows`, plus CodeQL and Dependabot. Full stack inventory: [docs/TECH_STACK.md](docs/TECH_STACK.md).

| Workflow | Trigger | What it does |
|---|---|---|
| `ci.yml` | every push and PR | Spotless → unit → Testcontainers integration suites → JaCoCo gate; frontend lint/typecheck/test/build; **E2E**: the composed stack from the production images, the Playwright suite, then the Redis/Kafka chaos drills (report, traces and container logs kept as artifacts); Trivy dependency scan (SARIF to the Security tab); kubeconform + `terraform validate` + Compose config; images built and scanned. On `main`: images pushed to GHCR as `sha-<commit>` and `main`, then **staging** deploy, gated on the E2E job |
| `scale.yml` | push to `main`, nightly, manual | Two backend replicas behind the nginx load balancer: cross-replica fan-out, **kill-a-pod** (SIGKILL the replica holding a client's socket mid-conversation, then assert Postgres holds every message exactly once, in order, gapless), and the API suite re-run through the balancer |
| `release.yml` | tag `vX.Y.Z` | Jar built with the tag as its version (`/actuator/info`), images scanned and then pushed as `X.Y.Z`, `X.Y`, `latest`, CycloneDX SBOMs, GitHub Release with generated notes and checksummed assets, then **production** deploy behind environment approval |
| `deploy.yml` | called by the two above, or run by hand for a rollback to any tag | Render deploy hooks (`RENDER_DEPLOY_HOOK_BACKEND`/`_FRONTEND` secrets, readiness polled on `BACKEND_URL`) and/or Kubernetes on EKS via OIDC (`EKS_CLUSTER_NAME`, `AWS_DEPLOY_ROLE_ARN`); both targets enabled purely by environment configuration |
| `codeql.yml` | push, PR, weekly | Static analysis, Java and TypeScript, security-extended queries |
| `dependabot.yml` | monthly | Maven, npm (frontend and e2e), Docker base images, Actions; grouped PRs |

Cut a release:

```bash
git tag v1.0.0 && git push origin v1.0.0
```

## Verification status

Every row below was produced in this repository's state, on one Windows 11 laptop (12 CPUs, Docker Desktop VM with 8 GB). VERIFIED means executed and observed; DESIGNED means implemented and reviewed but not exercised end to end; NOT VERIFIED means it needs infrastructure this repository does not own.

| Claim | Status | Evidence |
|---|---|---|
| Backend compiles; unit + Modulith boundary tests | VERIFIED | `./mvnw verify` — 105 unit tests, 0 failures |
| Integration suites against real Postgres 17 with pgvector, Redis 7, Kafka (Testcontainers) | VERIFIED | `./mvnw verify` — 75 tests in 13 suites, 0 failures, JaCoCo gate met (60 % lines) |
| AI platform against a scripted model server: access-scoped retrieval, citations, streaming, digests, tools, MCP tokens | VERIFIED | `AiPlatformIT` (19 tests): a private room's text never reaches a prompt or a result; duplicates are stored as one vector; a deleted message's vector is removed; an access token is refused by the REST API and a session token by `/mcp` |
| AI platform against the real self-hosted models | VERIFIED | `scripts/verify-ai.py`: 42/42 against the Compose stack with the AI overlay. Answer quality is observed, not asserted: [ADR-0016](docs/adr/0016-self-hosted-ai-platform.md) records what the small model gets wrong |
| End to end: real browsers and hostile clients against the composed stack | VERIFIED | `npm test` in `e2e/` — 36 Playwright tests (17 API, 19 browser), 0 failures; the one test that needs a chat model skips itself where none is configured; also 17/17 of the API tests through two replicas behind the load balancer. [docs/TESTING.md](docs/TESTING.md) |
| Exactly-once persistence (same `clientMessageId` twice → one row, `duplicate:true`) | VERIFIED | `MessagingIT`, `StompGatewayIT` |
| E2EE replay backstop (`(conversation, sender, sessionId, ctr)` reused → `409 replayed_counter`) | VERIFIED | `DirectMessageIT` |
| STOMP: JWT at CONNECT, ACK + broadcast, outsider `SUBSCRIBE` refused | VERIFIED | `StompGatewayIT` |
| Kafka: outbox → consumer → one side effect; duplicate event delivery → one row; poison record → DLT; failing side effect retried then dead-lettered | VERIFIED | `KafkaConsumersIT`, `KafkaResilienceIT` |
| Frontend typecheck, lint, tests, production build | VERIFIED | 454 Vitest tests, 0 lint errors, `tsc`, `vite build` |
| Dependency vulnerabilities (frontend lockfile) | VERIFIED | Trivy: 0 HIGH/CRITICAL after upgrading axios and react-router |
| Secrets in the tree | VERIFIED | Trivy secret scan over every source directory: none; `git grep` for key/credential patterns: none |
| Backend image builds from an empty cache | VERIFIED | `docker compose build --no-cache backend` — the image builds and runs (every Compose-stack row below ran on it); CI's `images` job builds and scans both images on every push |
| Kubernetes manifests | DESIGNED | kubeconform: 11 objects valid against the 1.30 schemas; not applied to a cluster |
| Terraform | DESIGNED | `terraform fmt`, `init`, `validate` pass; not planned or applied against an AWS account |
| Compose stack end to end (health, auth, exactly-once send, private-room 403s, E2EE replay 409, Kafka notification, consumer ledger) | VERIFIED | `scripts/verify-stack.py`: 19/19 checks against the real Compose stack |
| Redis and Kafka failure drills | VERIFIED | `scripts/verify-stack.py --chaos`: 36/36. Redis paused → room sends fail closed with a retryable 503, DMs keep working, readiness recovers with gapless sequences. Kafka stopped → sends still succeed via the outbox and drain on recovery; a **prolonged** outage (past the producer's 60 s delivery timeout) drains without a restart |
| Two-replica fan-out and kill-a-pod | VERIFIED | `scripts/verify-fanout.py` 5/5; `scripts/verify-failover.py` 7/7: the replica holding the sender's socket is SIGKILLed after 20 acknowledged messages, the client reconnects to the survivor in ≈ 0.5 s, and the database holds all 60 messages exactly once, in order, sequences 1–60 |
| Latency and throughput on one pod | MEASURED | k6, 30 senders in 5 rooms, 43 msg/s: send → ACK p50 23 ms / p95 54 ms, broadcast p50 27 ms / p95 64 ms, 0 duplicates persisted. Full method, caveats and the four defects the measurement found: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) |
| Connection density on one pod | MEASURED | 5,000 STOMP sockets opened and held with 0 failures (≈ 97 KB heap per socket); broadcast to all 5,000 subscribers of one room reaches 100 % of them at p50 1.0 s / p95 6.6 s, the serial cost of one very large room on the simple broker. 10,000 was not completed on the shared VM: see [docs/BENCHMARKS.md](docs/BENCHMARKS.md) |
| `EXPLAIN` of the hot queries, image scan of the running stack | NOT VERIFIED | scripted (`bash scripts/verify-all.sh`, which writes an uncommitted run report); not run in this pass — what has been run and measured is in [docs/TESTING.md](docs/TESTING.md) and [docs/BENCHMARKS.md](docs/BENCHMARKS.md) |
| Render deployment | NOT VERIFIED | the exact image was built and started locally; the hosted deploy was not observed (no Render account/logs) |
| GitHub Actions run | PARTLY VERIFIED | `ci.yml` and `release.yml` ran green on pushed commits (release `v1.0.0`). The new `e2e` job and `scale.yml` are validated with `actionlint` and their steps were run locally exactly as written, but have not yet run on GitHub |
| p95 < 250 ms at 100 msg/s on 2 pods (the [SCALABILITY.md](docs/SCALABILITY.md) target) | PARTLY MEASURED | send → ACK p95 54 ms and broadcast p95 64 ms at 43 msg/s on one pod (above); 100 msg/s on two pods was not driven on this VM. The 10,000-socket figure remains the previous Node implementation's ([WHY-DIFFERENT.md](docs/WHY-DIFFERENT.md)); the Java gateway is measured to 5,000 |

## Threat model (DMs)

| Protects against | How |
|---|---|
| Server operator / DB dump reading DMs | ciphertext-only storage (messages **and** attachments); keys never leave the browser |
| Network attacker | TLS + E2EE; AAD binds ciphertext to conversation/sender/session/counter |
| Ciphertext tampering or replay | GCM tag over AAD; client counter dedup + server unique `(conversation, sender, session, ctr)` index |
| Mixed-and-matched key bundles | the directory verifies the prekey signature with the identity key before storing |
| Key theft from a stolen DB | prekeys are public; refresh tokens hashed; TOTP seeds sealed; backups client-encrypted |
| A seized or compromised device reading past/future DMs (v2 sessions) | Double Ratchet: message keys are deleted after use and the DH ratchet heals after a compromise; per-conversation shredding ([ADR-0011](docs/adr/0011-double-ratchet-and-shredding.md)) |
| The model provider learning who is in a room summary | client-side redaction with a server-side fail-closed re-scan ([ADR-0013](docs/adr/0013-pii-redaction-before-llm.md)) |

| Does NOT protect against | Why |
|---|---|
| Metadata (who ↔ whom, when, sizes beyond padding buckets) | routing requires it |
| A malicious client build served by the operator | inherent to web-delivered E2EE — stated, not hidden |
| Room content vs the operator | deliberate: server-side AI and search need plaintext ([ADR-0004](docs/adr/0004-e2ee-dms-only.md)) |

## Documentation

| | |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | modules, request paths, real-time layer, cross-cutting concerns |
| [SYSTEM_DESIGN.md](docs/SYSTEM_DESIGN.md) | requirements → estimates → deep dives → failure modes |
| [LLD.md](docs/LLD.md) | low-level design: class diagrams, sequence diagrams of every hot path, state machines, the complete transaction/lock/idempotency table, error model, resource limits |
| [DATABASE_DESIGN.md](docs/DATABASE_DESIGN.md) | schema, the indexes that carry the guarantees, connection budget |
| [KAFKA_DESIGN.md](docs/KAFKA_DESIGN.md) | topics, outbox, idempotent consumers, retry/DLT |
| [SCALABILITY.md](docs/SCALABILITY.md) | target envelope, stateless-replica rule, what scales how, honest limits |
| [SECURITY.md](docs/SECURITY.md) | auth, authz, input handling, secrets, audit, E2EE server role |
| [API.md](docs/API.md) | REST + STOMP map; OpenAPI is the source of truth |
| [AI_PLATFORM.md](docs/AI_PLATFORM.md) | the AI endpoints, streaming events, tools, agent endpoint, semantic index, configuration |
| [DEPLOYMENT.md](docs/DEPLOYMENT.md) | Render (with the root-cause analysis of the failed deploys), Compose, AWS/Kubernetes |
| [LOCAL_DEVELOPMENT.md](docs/LOCAL_DEVELOPMENT.md) | run it, test it, environment variables, troubleshooting |
| [PHASE1_AUDIT.md](docs/PHASE1_AUDIT.md) | what the previous implementation looked like and why it was replaced |
| [adr/](docs/adr/) | 16 architecture decision records |

## Repository layout

```
backend/        Java 21 · Spring Boot 4 modular monolith (Maven wrapper included)
  src/main/java/com/cipherchat/
    shared/        error contract · principal · events · Redis primitives · Kafka policy · metrics
    user/ auth/    accounts · JWT/refresh/sessions · TOTP 2FA · audit publishing
    chatroom/      rooms · exactly-once messages · receipts · search
    dm/ keys/      E2EE conversations · key directory
    gateway/       STOMP endpoint · Redis fan-out · presence gateway
    presence/      online registry · typing · roster
    notification/ audit/ analytics/   Kafka consumers + read APIs
    upload/        storage drivers
    ai/            model clients behind circuit breakers · semantic index · ask, digest, compose · assistant · MCP endpoint
  src/main/resources/db/migration/   Flyway schema
  src/test/java/ unit · Modulith boundary · Testcontainers *IT
chat-front/     React 18 + Vite + TypeScript (E2EE client in src/crypto, STOMP adapter in src/services/stompSocket.ts)
infrastructure/ kubernetes/ (kustomize) · terraform/ (AWS) · nginx/ (scale-out LB)
docs/           design docs · adr/ · media/
docker-compose.yml · docker-compose.scale.yml · docker-compose.ai.yml · render.yaml · .github/workflows/ci.yml
```

<div align="center">

MIT licensed · built as an exercise in **proving** systems claims, not just making them

</div>

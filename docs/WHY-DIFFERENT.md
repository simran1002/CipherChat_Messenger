# Why This System Is Different

## The problem

Small organizations that handle sensitive conversations — legal clinics,
healthcare practices, journalism and NGO teams — cannot put those
conversations in a third-party SaaS. Vendor breach, vendor subpoena, vendor
employee: every one of them reads the org's most private communication.
Self-hosting solves *custody* but not *trust in your own operator*, and
self-hosted deployments are exactly where nodes die, disks fill, and nobody
is on call.

CipherChat is a self-hostable team messenger built around the four
requirements that actually follow from "self-hosted + sensitive":

| Requirement | What this system does about it |
|---|---|
| **Provable delivery** | At-least-once transport with exactly-once persistence: client-UUID dedup, per-room sequence numbers, ACK/retry with backoff, offline IndexedDB queue — and the guarantee itself lives in PostgreSQL unique indexes, so a wrong counter or a missed dedup *cannot be persisted*. Demonstrated by killing a pod mid-conversation. |
| **Operator-proof privacy** | E2EE DMs (X3DH-lite + per-direction HMAC chains + AES-256-GCM), self-implemented and pinned to RFC/NIST test vectors, with safety numbers, recovery codes, and an honest threat model. The server verifies prekey signatures and enforces a replay index — the only cryptographic duties it has. Even the DB admin reads only ciphertext. |
| **Failure survival** | Stateless replicas behind a `least_conn` balancer (no sticky sessions), Redis coordination, a transactional outbox so Kafka being down never fails a send, idempotent consumers with dead-lettering, graceful drain on deploy — a rolling deploy or a killed pod loses zero messages. |
| **Content-free observability** | Operators get p50/p95/p99 send latency, delivery rates, concurrency and consumer lag (Prometheus + in-app dashboard) without any metric or log line that could reveal message content. |

## What it deliberately is NOT

- **Not a Slack clone with encryption sprinkled on.** The split is explicit
  and architectural: DMs are E2EE (no server AI, by construction); rooms are
  server-readable team spaces (AI summaries, server-side search, TTL
  self-destruct). Two privacy tiers, honestly labeled — see ADR-0004.
- **Not a demo of technologies.** Every component traces
  problem → requirement → decision → trade-off in `docs/adr/`. Kafka exists
  because notifications, audit and analytics must survive a crash and be
  replayable without touching the send path — not because it looks good on a
  README. Redis exists because rate limits, sequences and presence must hold
  across replicas.
- **Not microservices.** One organisation, ~200 msg/s: a modular monolith
  whose module boundaries fail the build when violated is the honest fit;
  the events between modules are the same records that go to Kafka, so a
  module can leave later without redesign (ADR-0010).
- **Not "webscale."** The scale assumptions below are defensible for the
  target customer, and the parts that would change at 10–100× are named.

## Scale assumptions (and what they drove)

Single-org deployments:

| Assumption | Value | What it drove |
|---|---|---|
| Users per org | 50 – 5,000 | Membership as a join table with roles; unread counts as indexed range-counts against a per-(user, room) watermark |
| Concurrent sockets | up to 10,000 org-wide; ~2,000 comfortable per pod | Stateless pods, `least_conn` LB, Redis pub/sub fan-out, bounded + throttled roster broadcasts, HPA on CPU or open sessions |
| Peak message rate | ~200 msg/s org-wide, 1,000 bursts | Lua token bucket (20 burst / 2 s refill per user); one transaction per send; virtual threads so the pool, not the thread count, is the knob |
| History growth | ~10 M messages/yr, tens of GB | Cursor pagination on `sequence_number` / `id`; GIN full-text index; attachments in object storage, never in the database |
| Redis working set | < 1 GB | Single primary with failover; nothing in Redis is a source of truth |
| Event volume | ~200 events/s | 6–12 partitions keyed by conversation; sized for durability (RF 3), not throughput |

**What changes at 10× (and is deliberately out of scope):** read replicas
for history/search, more Kafka partitions (a topic migration), a dedicated
presence Redis, monthly partitioning of `messages`, multi-device E2EE
identities. Each is listed in `SYSTEM_DESIGN.md` §10 with the trigger that
would justify it.

## Measured — which numbers belong to which implementation

Two sets of figures exist and they must not be read as one.

**The Java backend (current), measured 2026-09-05/06 on one laptop.** Method,
caveats and raw results: [BENCHMARKS.md](BENCHMARKS.md), `load/` and the
README's *Verification status* table.

| Measurement | Result |
|---|---|
| k6, 30 senders in 5 rooms (`load/k6-stomp.js`), 43 msg/s sustained on one pod | send → ACK **p50 23 ms / p95 54 ms**; send → broadcast on another socket p50 27 ms / p95 64 ms; 2,940 / 2,940 sends acknowledged, 0 duplicates persisted |
| Connection density, one pod (`load/connflood.py`, result in `load/connflood-result.json`) | **5,000 / 5,000 STOMP sockets opened and held, 0 failures**; ≈ 97 KB heap per socket (GC-noisy: 1.09 GB → 1.56 GB); a broadcast to all 5,000 subscribers of one room reaches 100 % of them at p50 1.0 s / p95 6.6 s — the serial cost of one very large room on the simple broker |
| 10,000 sockets | not completed: the shared Docker Desktop VM stalled under the connect storm while the gateway itself held 5,000 without a failure, so the ceiling found is the VM's, not the gateway's |
| Failover, the replica holding the sender's socket SIGKILLed after 20 acknowledged messages (`scripts/verify-failover.py`) | reconnect to the survivor in ≈ 0.5 s; all 60 messages exactly once, in order, sequences 1–60 |

**The previous Node/Socket.IO implementation (replaced — ADR-0010), same
laptop, kept only as history:** 10,000 / 10,000 sockets held on one process at
~47 KB RSS each; k6 ACK p95 176 ms across 10 rooms; p95 2.55 s in one
50-member hot room; 60/60 exactly once through a pod kill with a ≈ 2.4 s gap.
The tooling that produced those runs was removed together with that backend,
so none of them can be re-run from this repository, and none of them is a
claim about the current system. Where a page needs a socket-density number for
the Java stack, the number is 5,000.

What carried over from those runs is design, not figures: bounded and
throttled roster broadcasts, sequence counters seeded from the database,
idempotent retries — and the replacement of the single event loop that set
the hot-room ceiling with virtual-thread request handling and per-pod STOMP
brokers fed by Redis. The cost that remains is the one the Java benchmark
exposed: one very large room on the in-memory simple broker, which is why
large rooms are the stated trigger for sharded delivery.

## The engineering signals a reviewer can check

1. The guarantees are constraints: `\d messages` and `\d dm_messages` show
   the unique indexes; `MessagingIT` double-sends and asserts one row;
   `DirectMessageIT` replays a counter and asserts `409`.
2. A crypto implementation pinned to RFC 7748 / 8032 / 5869 / NIST GCM
   vectors (client) and RFC 6238 (server TOTP), with tamper, replay,
   out-of-order and rotation tests.
3. The transactional outbox and idempotent consumers, exercised through a
   real broker in `KafkaConsumersIT`.
4. A module boundary test (`ModularityTests`) that turns the architecture
   diagram into a red or green build.
5. ADRs where every major choice names the alternative it rejected and the
   cost it accepted — including ADR-0010, the decision to replace the stack.

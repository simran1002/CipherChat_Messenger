# Tech stack

Every technology in the repository, what it is used for, and where it lives. Versions are the ones pinned in `backend/pom.xml`, `chat-front/package.json`, the Dockerfiles and the workflows.

## Backend platform (Java)

| Technology | Version | Role | Where |
|---|---|---|---|
| Java | 21 (Temurin) | Language; records, sealed types, virtual-thread-ready | `backend/` |
| Spring Boot | 4.1.1 | Application framework, auto-configuration, Actuator | `backend/pom.xml` |
| Spring Modulith | 2.1.1 | Module boundaries enforced at build time; event publication registry (transactional outbox) | `com.cipherchat.*` packages, `ModularityTests` |
| Spring Web MVC | via Boot | REST API under `/api/v1`, problem+json errors | `*Controller` |
| Spring WebSocket + STOMP | via Boot | Real-time gateway on `/ws`, per-user queues, room/DM topics | `com.cipherchat.gateway` |
| Spring Security | via Boot | Stateless JWT filter chain, CORS allow-list, method security | `com.cipherchat.shared.security` |
| Spring Data JPA / Hibernate | 7 | Persistence, `@Version` optimistic locking, JSONB columns | `*Repository`, entities |
| Flyway | via Boot | Owns the schema: every table, index, constraint, outbox | `backend/src/main/resources/db/migration` |
| Spring Kafka | 4 | Producers/consumers, `DefaultErrorHandler` with exponential back-off, `-dlt` topics | `com.cipherchat.shared.kafka`, consumers |
| Lettuce (Spring Data Redis) | via Boot | Rate limits, sequence counters, dedup cache, presence, pub/sub fan-out | `com.cipherchat.shared.redis`, gateway |
| — (no dependency; plain Java) | — | CRDT merge algorithms for ephemeral state (grow-only/PN counters, HLC-ordered LWW register) — a conflict-resolution library proven correct by semilattice-law tests, not wired into the live single-Redis presence path today. See [ADR-0015](adr/0015-crdt-conflict-resolution-for-ephemeral-state.md) | `com.cipherchat.presence.crdt` |
| Resilience4j | 2.4.0 | Circuit breaker + retry on outbound LLM calls | `com.cipherchat.ai` |
| Micrometer + Prometheus | via Boot | `/actuator/prometheus`; the `cipherchat.*` counters, send-latency timer and session gauge are registered in `AppMetrics` (`com.cipherchat.shared.infra`); a few modules register their own meters on the `MeterRegistry` directly (e.g. `SyncController`) | `AppMetrics` |
| springdoc-openapi | 3.1.0 | Live OpenAPI at `/swagger-ui.html`, `docs/API.md` derived from it | controllers |
| jjwt | 0.13.0 | HS256 access tokens (key-pinned) | `JwtService` |
| BCrypt (Spring Security crypto) | strength 12 | Password hashing | `PasswordEncoder` bean in `SecurityConfig` (`com.cipherchat.auth`) |
| AWS SDK v2 (S3) | 2.31.30 | Attachment storage driver (`STORAGE_DRIVER=s3`), presigned URLs | `com.cipherchat.upload` |
| Java `java.net.http` via `RestClient` | JDK | Chat and embedding clients (chat-completions and embeddings HTTP protocol, streaming included, vendor-neutral; no SDK) | `LlmClient`, `EmbeddingClient` |
| Model Context Protocol | protocol 2025-06-18 (also 2025-03-26, 2024-11-05) | Read-only tools for external agents over JSON-RPC at `POST /mcp`, implemented directly | `McpController` |
| Maven Wrapper | wrapper 3.3.4 → Maven 3.9.16 | Reproducible builds; Spotless, JaCoCo, Surefire/Failsafe | `backend/mvnw`, `pom.xml` |

### Test stack

| Technology | Role |
|---|---|
| JUnit 5, AssertJ, Mockito | Unit tests |
| Spring Boot Test + `@ServiceConnection` | Wires containers into the context without property plumbing |
| Testcontainers 2 (Postgres 17, Redis 7, Kafka native) | Integration suites against real infrastructure |
| Spring Modulith test | Module-boundary verification |
| Playwright 1.62 (`e2e/`) | End-to-end: real Chromium contexts and raw HTTP/STOMP clients against the composed stack; traces, screenshots and video kept on failure. See [TESTING.md](TESTING.md) |
| `scripts/verify-*.py` | Stack contract, Redis/Kafka chaos drills, two-replica fan-out and kill-a-pod checks |
| JaCoCo | Merged unit + IT coverage, gate at 60 % lines (lines only — there is no branch gate) |
| Spotless | Import order (`java, jakarta, javax, org, com, io, tools`), unused-import removal, trailing whitespace and final newline — deliberately not an indentation reformatter (`pom.xml`) |

## Data and messaging

| Technology | Version | Role |
|---|---|---|
| PostgreSQL | 17 | Source of truth; unique indexes enforce exactly-once and E2EE replay rules; expression index for full-text search |
| pgvector | 0.8.2 (`pgvector/pgvector:0.8.2-pg17` in Compose and tests) | One 384-dimension vector per distinct message text; exact cosine ranking within the caller's rooms, HNSW beyond a bound; optional, the migration skips it where the extension is missing |
| llama.cpp server | `ghcr.io/ggml-org/llama.cpp:server` (`docker-compose.ai.yml`) | Self-hosted chat model (Qwen2.5-1.5B-Instruct, 4-bit) and embedding model (bge-small-en-v1.5), CPU only; any server speaking the same HTTP API can replace it |
| Redis | 7 | Coordination only, never authoritative; fails open (dedup) or closed (sequence) by policy |
| Apache Kafka (KRaft) | 3.9.0 (`apache/kafka` in Compose), MSK 3.7.x in Terraform, Testcontainers' native image in tests | Everything after a message is stored: notifications, audit, analytics; outbox → topics → idempotent consumers → DLT |
| MinIO (local) / S3 (cloud) | — | Attachment object storage |

## Frontend (thin client)

| Technology | Version | Role |
|---|---|---|
| React | 18.2 | UI |
| TypeScript | 5 | Language |
| Vite | 5.4 | Build, dev server (with the `/api`, `/ws`, `/uploads`, `/actuator` dev proxy) |
| `@stomp/stompjs` | 7 | STOMP over WebSocket, behind a Socket.IO-shaped adapter (`stompSocket.ts`) |
| Axios | 1.20 | REST client with refresh-cookie handling |
| React Router | 6.30 | Routing |
| Framer Motion, Tailwind | — | Motion and styling |
| Web Crypto API, `@noble/curves` / `@noble/hashes` | browser | AES-256-GCM, X3DH-style key agreement, Ed25519 prekey signatures, Double Ratchet (envelope v2), per-conversation vault keys (E2EE lives in the client) |
| Orama | 3 | On-device full-text index in a Web Worker; snapshots sealed with AES-GCM in IndexedDB |
| `cbor-x` | 1 | Decodes the CBOR delta-sync response (server side: Jackson 3 CBOR data format) |
| Service Worker + Background Sync | browser | Drains the idempotent offline queue after the tab is closed |
| Vitest, Testing Library, ESLint | — | 206 unit tests, lint, typecheck |
| nginx (`nginxinc/nginx-unprivileged`) | 1.31-alpine | Serves the built bundle as uid 101 on port 8080, `/healthz` for probes |

## Delivery

| Technology | Role | Where |
|---|---|---|
| Docker (multi-stage, layered jar, non-root) | Backend and frontend images | `backend/Dockerfile`, `chat-front/Dockerfile` |
| Docker Compose | Single-host stack; `docker-compose.scale.yml` adds nginx `least_conn` and two replicas | root |
| GitHub Actions | CI (tests, SCA, IaC validation, image build/scan/push), Release (versioned jar, semver images, SBOMs, GitHub Release), Deploy (Render hooks, EKS via OIDC), CodeQL, Dependabot | `.github/` |
| GitHub Container Registry | Image registry (`ghcr.io/<owner>/cipherchat-*`) | workflows |
| Trivy | Dependency, image and secret scanning; CycloneDX SBOMs | workflows, `scripts/verify-all.sh` |
| CodeQL | Static analysis, Java and TypeScript, security-extended queries | `codeql.yml` |
| Render | Hosted demo: Docker web services, managed Postgres and Key Value, blueprint in `render.yaml` | root |
| Kubernetes (kustomize) | Production shape: Deployments, HPA, PDB, probes, Ingress, IRSA | `infrastructure/kubernetes` |
| Terraform | AWS: VPC, EKS, RDS Postgres, ElastiCache, MSK, S3, IAM/OIDC | `infrastructure/terraform` |
| k6 | Load harness: REST latency, STOMP send → ACK → broadcast | `load/k6-stomp.js` |
| Python 3 (stdlib + `websocket-client`) | Stack and fan-out verifiers used by `scripts/verify-all.sh` | `scripts/` |

## Documentation

`docs/ARCHITECTURE.md`, `SYSTEM_DESIGN.md`, `API.md`, `DATABASE_DESIGN.md`, `KAFKA_DESIGN.md`, `SECURITY.md`, `SCALABILITY.md`, `DEPLOYMENT.md`, `LOCAL_DEVELOPMENT.md`, `BENCHMARKS.md`, `DEMO.md`, `TESTING.md`, and 15 ADRs under `docs/adr/`. The README's *Verification status* table states, per claim, whether it was executed, designed, or still needs infrastructure the repository does not own.

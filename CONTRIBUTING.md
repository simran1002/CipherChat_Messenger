# Contributing

## Ground rule

Every guarantee this system advertises is backed by a test at the layer that can actually observe it. A change that touches a guarantee — exactly-once persistence, gapless sequences, E2EE replay protection, session revocation, failover, content-free metrics — comes with a test at **that** layer; a change that weakens one comes with the doc change that says so. "It works in the UI" is not evidence; a database row, a received frame or a rejected request is. [docs/TESTING.md](docs/TESTING.md) says what each layer proves and the conventions it follows.

## Running the stack

```bash
docker compose up --build                                                        # everything → http://localhost:3000, API :8080
docker compose up postgres redis kafka && cd backend && ./mvnw spring-boot:run   # backend from the IDE, dependencies in Docker
cd chat-front && npm ci && npm run dev                                           # frontend with the dev proxy
```

Details, environment variables and troubleshooting: [docs/LOCAL_DEVELOPMENT.md](docs/LOCAL_DEVELOPMENT.md).

## The four test layers

| Layer | Command | Needs |
|---|---|---|
| 1. Unit + module boundaries (backend), unit (frontend) | `cd backend && ./mvnw test` · `cd chat-front && npm test` | JDK 21, Node 22 |
| 2. Integration — real Postgres, Redis and Kafka via Testcontainers, STOMP over a real socket, JaCoCo line-coverage gate | `cd backend && ./mvnw verify` | Docker |
| 3. End to end — real Chromium contexts and hostile HTTP/STOMP clients against the composed stack, then the Redis/Kafka chaos drills | `docker compose up -d --build --wait && cd e2e && npm ci && npx playwright install chromium && npm test` · `python scripts/verify-stack.py --chaos` | Docker, Node 22, Python 3 |
| 4. Scale-out — two replicas behind nginx: cross-replica fan-out, kill-a-pod, the API suite through the balancer | `docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --build --scale backend=2 --wait`, then `python scripts/verify-fanout.py`, `python scripts/verify-failover.py`, `cd e2e && npm run test:api` | Docker |

Before pushing: `./mvnw spotless:apply` in `backend/` (import order, unused imports, whitespace) and `npm run lint && npm run typecheck` in `chat-front/`. CI runs layers 1–3 on every push and pull request and layer 4 on `main` and nightly ([`.github/workflows`](.github/workflows)).

## Changing the design

Architectural decisions live in [docs/adr/](docs/adr/) as numbered records (problem → requirement → decision → rejected alternatives → trade-off). A change that reverses or narrows one gets a new ADR that supersedes it, not an edit to the old one. Numbers in the docs are either measured or labelled as targets — do not add a figure you did not produce (see the README's *Verification status* table and [docs/BENCHMARKS.md](docs/BENCHMARKS.md)).

## Pull requests

Fill in `.github/PULL_REQUEST_TEMPLATE.md`. Keep a change and its test in the same PR. Never commit secrets or `.env` files; the local defaults are deliberately fake and the `prod` profile refuses them.

# CipherChat — web client

React 18 + TypeScript single-page app built with Vite. It is a thin client of the Java backend in `../backend`: REST under `/api/v1`, STOMP over WebSocket at `/ws`, and all end-to-end encryption for DMs runs here, in the browser.

## Run it

```bash
npm ci
npm run dev          # http://localhost:3000
```

`npm run dev` expects a backend on `http://localhost:8080` (`docker compose up postgres redis kafka` + `./mvnw spring-boot:run` in `../backend`, or the whole stack with `docker compose up`). The dev server proxies `/api`, `/uploads`, `/actuator` and `/ws` to it (`vite.config.ts`), so a fresh clone needs no `.env` and CORS never enters the picture in development.

| Variable | Used by | Meaning |
|---|---|---|
| `VITE_API_URL` | production builds (`npm run build`, `Dockerfile` build-arg) | the backend's origin, inlined into the bundle (Render passes a bare hostname and the client prepends `https://`); leave unset in dev so the proxy is used |
| `VITE_DEV_API_TARGET` | `npm run dev` | proxy target other than `http://localhost:8080` |
| `VITE_PORT` | `npm run dev` | dev-server port other than 3000 |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server with the API/WS proxy |
| `npm test` | Vitest: components, hooks, offline queue, crypto known-answer tests |
| `npm run lint` | ESLint over `src` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | typecheck + production bundle in `dist/` |
| `npm run preview` | serve the production bundle locally |

## Where things live

| Path | Contents |
|---|---|
| `src/crypto/` | the E2EE client: X25519/Ed25519 primitives, X3DH-lite sessions and HMAC chains (envelope v1), Double Ratchet (envelope v2), attachment encryption, safety numbers, key store and per-conversation vault — pinned to RFC 7748 / 8032 / 5869 and NIST GCM vectors, with a committed golden transcript |
| `src/search/` | on-device full-text search over decrypted DMs (Orama in a Web Worker); index snapshots sealed with AES-GCM in IndexedDB |
| `src/privacy/` | PII redaction in front of the LLM: stable placeholder tokens, local rehydration of the answer |
| `src/services/` | `api.ts` (Axios with silent token refresh), `stompSocket.ts` (the STOMP adapter behind the socket API the pages use), `OfflineQueue.ts` + `backgroundSync.ts` (IndexedDB queue drained on reconnect or by the service worker), `deltaSync.ts` (CBOR delta sync), `E2EEService.ts`, `encryptedUpload.ts`, heartbeat and notification services |
| `src/Pages/` | route components: landing, login/register, dashboard, chatroom, direct messages, profile, metrics |
| `src/components/`, `src/hooks/`, `src/contexts/` | UI building blocks, hooks, socket/auth context |
| `src/types/`, `src/utils/`, `src/styles/` | shared types, helpers, Tailwind layers |

Real-time transport is STOMP over WebSocket (`@stomp/stompjs`). `src/services/stompSocket.ts` is the only file that knows this; it exposes the `on`/`emit` surface the pages were written against, and it presents the JWT in the STOMP `CONNECT` header, never in the URL.

## Production image

`Dockerfile` builds the bundle with `VITE_API_URL` as a build argument and serves it from an unprivileged nginx (`nginxinc/nginx-unprivileged`, uid 101, port 8080, `/healthz` for probes). The Compose stack publishes it on `http://localhost:3000`.

## Further reading

Design and operations documents live in [`../docs/`](../docs/): [API](../docs/API.md) (REST + STOMP map), [ARCHITECTURE](../docs/ARCHITECTURE.md), [SECURITY](../docs/SECURITY.md) (threat model — what the client protects and what it cannot), [TESTING](../docs/TESTING.md) (unit, integration, end-to-end and scale-out layers), [LOCAL_DEVELOPMENT](../docs/LOCAL_DEVELOPMENT.md), and the ADRs under [`../docs/adr/`](../docs/adr/) — in particular 0003/0011 (E2EE), 0012 (search), 0013 (redaction) and 0014 (delta sync).

# Security policy

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability. Open a **private security advisory on the GitHub repository** (Security → Advisories → *Report a vulnerability*); it reaches the maintainer directly and gives both sides a private place to agree on a fix and on disclosure.

Include what you can: the affected part (`backend/`, `chat-front/`, `infrastructure/`, the workflows), a reproduction or proof of concept, and the impact you believe it has. Reports about the E2EE client are most useful with a pointer to the test vector, transcript or invariant that is violated.

You should hear back within a week. Fixes land on `main`; the advisory is published once a fix is available, with credit if you want it.

## Supported versions

Only `main` — and the images and releases built from it — receives security fixes. Older tags are not patched; move to the latest release.

## Scope and threat model

What the system claims to protect against, and what it deliberately does not, is written down in [docs/SECURITY.md](docs/SECURITY.md) (authentication, authorization, input handling, secrets, audit, the server's role in E2EE, known gaps) and in the README's threat-model table. A finding that falls inside a documented *does not protect against* row is welcome as a documentation issue but is not treated as a vulnerability.

## Automated checks already in place

CI runs Trivy over the Maven tree, the npm lockfiles and both container images on every push, CodeQL (security-extended) over Java and TypeScript, and Dependabot monthly for dependencies, base images and Actions. A clean scan is not a security guarantee; a human report is what this page is for.

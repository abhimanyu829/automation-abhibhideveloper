# Security policy

This repository is the SaaS control plane (Phase 1 foundation). Its security posture is documented in [`docs/security/phase-1-security-baseline.md`](docs/security/phase-1-security-baseline.md).

## Reporting a vulnerability

**Do not open a public issue, pull request, or discussion for a suspected vulnerability.** A public report is itself a disclosure, and Phase 1 has no bug-bounty programme to coordinate one.

Report privately to the repository owner through GitHub's private vulnerability reporting (the _Security_ tab → _Report a vulnerability_). No dedicated security mailbox is recorded in this repository; if private reporting is unavailable to you, contact the owner through a private channel instead.

Please include:

- a description of the issue and the component or path affected (for example `apps/api/src/common/logging/redaction.ts`),
- reproduction steps, including the exact request or command and any configuration needed,
- the impact you believe it has, and whether it requires local access, a valid login, or nothing at all,
- the version or commit you tested, and the environment (local Compose stack, CI, or a deployment),
- any suggested remediation, if you have one.

Do not include real credentials, customer data, or production connection strings in a report. The local values published in `.env.example` are disposable and may be quoted.

## What to expect

These are goals, not guarantees. This is a Phase 1 project maintained on a best-effort basis.

- We aim to acknowledge a private report within a few business days.
- We aim to tell you whether we consider it in scope, and roughly what the fix looks like, before we publish anything.
- We aim to credit reporters who want credit, once a fix ships.
- We cannot promise a fix deadline, a bounty, or a guaranteed response window.

## Supported versions

| Version | Status                                          |
| ------- | ----------------------------------------------- |
| 0.1.x   | Supported — Phase 1, infrastructure foundation  |
| < 0.1   | Not supported; no earlier release was published |

Only the tip of `main` receives security fixes. There are no maintained release branches yet.

## Scope

Authentication, sessions, tenants, authorization, workflow execution, AI providers, and payments **do not exist yet** — they are later phases, and nothing in this repository stubs them. A report about the absence of those features is not a vulnerability; a report showing that Phase 1's existing controls can be bypassed (configuration validation, log redaction, request correlation, CORS allowlist, database least privilege, object-key namespace enforcement, CI scanning) is in scope.

## One non-negotiable rule

**No credential may be committed to this repository.** No password, token, API key, private key, certificate, populated `.env` file, or connection string containing a secret. `.gitignore`, `.dockerignore`, and `.gitleaks.toml` enforce this, and CI fails on a detected secret. If you find a committed credential, report it privately: we will rotate the value rather than allowlist it.

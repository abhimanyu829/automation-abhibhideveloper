# Phase 3 test plan

How each Phase 3 requirement is verified, what counts as evidence, and what is
explicitly out of reach on this machine.

Companion: `test-results.md` (the 180-row matrix with outcomes),
`docs/phase-3/completion-report.md`.

---

## 1. Principles

1. **Execution is the unit of proof.** A run that settles with a step output is
   evidence. A healthy container, a green health endpoint, a loaded UI or a busy
   queue is not.
2. **Read state back through a different path than the one that set it.** If a
   script scaled the tier, the assertion reads the app's worker registry — not the
   script's exit code.
3. **Negative tests are part of the feature.** A token test that only checks a
   valid token works proves nothing about authentication.
4. **Blocked is a status.** When a requirement depends on a resource this project
   does not have (domain, certificate, cloud credentials, alert destination), the
   row is BLOCKED with the missing dependency named. It is never PASS, and never
   silently omitted.
5. **Never weaken a control to make a row green.** Specifically: no SSRF
   allow-list widening, no permissive network mode, no self-signed certificate
   presented as trusted, no `authType: none` on an internet-facing flow.

## 2. Suites

The directories follow the brief's §17 layout. Several concern-groups from the
brief's §19.2 share one file, because they share one setup cost — splitting a
fixture that restarts the app or creates a flow per case would multiply minutes
without adding coverage:

| Directory / file                    | Brief §19.2 group                   | IDs covered                   |
| ----------------------------------- | ----------------------------------- | ----------------------------- |
| `tests/workers/worker.test.ts`      | B, C, I (worker side)               | P3-013…016, 020…026, 029…033  |
| `tests/workers/lifecycle.test.ts`   | D                                   | P3-017…019, 041…052           |
| `tests/execution/execution.test.ts` | C                                   | P3-030, 034, 036, 039, 040    |
| `tests/queues/queue.test.ts`        | E                                   | P3-055…070                    |
| `tests/webhooks/webhook.test.ts`    | F (request handling)                | P3-077…086                    |
| `tests/webhooks/ingress.test.ts`    | F (TLS forwarding)                  | P3-074 verification mechanism |
| `tests/schedules/schedule.test.ts`  | G                                   | P3-089…102                    |
| `tests/security/sandbox.test.ts`    | H                                   | P3-103…122                    |
| `tests/recovery/recovery.test.ts`   | J                                   | P3-137, 140, 144, 146, 150    |
| `tests/load/benchmark.test.ts`      | L                                   | P3-167…174                    |
| `tests/activepieces/*.test.ts`      | A, I, M + everything Phase 2 proved | 90 pre-existing tests         |

Coverage that is deliberately thinner, and says so in `test-results.md`: group I
(resource enforcement beyond configuration) is mostly PARTIAL or NOT RUN because the
sandbox offers no way to allocate memory or fill a disk; group J (dependency
outages) is NOT RUN because restarting Redis or PostgreSQL under the owner's other
running stack is not a safe test; group F's public half is BLOCKED.

Run everything:

```bash
npx vitest run --config tests/vitest.activepieces.config.ts
```

Phase 3 suites are additive: the Phase 2 files are not edited to accommodate them
except where noted in `test-results.md` (P3-152), and their 90 tests remain the
regression gate.

## 3. Evidence rules

| Evidence type                              | Acceptable?                   | Note                            |
| ------------------------------------------ | ----------------------------- | ------------------------------- |
| Step output read from the run record       | **Yes**                       | The primary form                |
| S3 log artifact parsed                     | **Yes**                       | Second, independent path        |
| Worker registry entry with fresh heartbeat | **Yes**                       | Proves authenticated handshake  |
| Container `healthy` status                 | Only as a liveness claim      | Never as an execution claim     |
| HTTP `200` from a webhook                  | **No**                        | Enqueue, not execution          |
| Script exit code                           | **No**                        | Always re-read state            |
| A config value present in `.env`           | Only for configuration claims | Not for behaviour               |
| A screenshot of the UI                     | **No**                        | Not used anywhere in this phase |

## 4. Coverage by requirement area

| Area               | How verified                                                                               | Notes                  |
| ------------------ | ------------------------------------------------------------------------------------------ | ---------------------- |
| Role separation    | Environment audit per container; role variable; execution through the tier                 | P3-013, P3-024         |
| Worker auth        | No token, malformed token, token signed by another secret — each must fail to authenticate | P3-017…019             |
| Horizontal scaling | Scale 1→2→3→1, slots = replicas × concurrency, survivors still registered                  | P3-041…044             |
| Lifecycle          | Drain via SIGTERM, restart, crash recovery through the restart policy                      | P3-045, 047, 050       |
| Capacity guards    | Script refuses >cap and 0                                                                  | P3-052                 |
| Webhook ingress    | Real POST → real run → payload present → log artifact                                      | P3-077…080             |
| Webhook refusals   | Malformed, unknown flow, oversized, cacheability                                           | P3-081, 082, 085, 086  |
| Backpressure       | Small burst: every accepted request produces a run                                         | P3-084                 |
| Scheduling         | Real 1-minute schedule fired with no HTTP request, executed by a worker                    | P3-089…092             |
| Schedule lifecycle | Disable stops, re-enable resumes, survives app restart                                     | P3-093, 101            |
| Sandbox regression | Phase 2 denials still deny                                                                 | P2-SEC-002/004/006/007 |
| Redaction          | Token absent from worker logs; payloads synthetic                                          | P3-020                 |

## 5. Deferred, and the honest reason

| Requirement                                      | Status      | Why / what would be needed                                                                        |
| ------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| Public HTTPS endpoint with a trusted certificate | **BLOCKED** | No domain, no DNS control, no CA/ACME account (ADR-009)                                           |
| External client over the public internet         | **BLOCKED** | Host is not publicly reachable                                                                    |
| Specific local firing hour for a daily schedule  | **NOT RUN** | Requires waiting for a wall-clock hour (≤24 h)                                                    |
| DST transition behaviour                         | **NOT RUN** | Requires a controlled clock inside the app container                                              |
| Multi-day outage catch-up                        | **NOT RUN** | Requires leaving the platform down for days                                                       |
| Forced worker OOM under load                     | **NOT RUN** | Forcing a host-wide OOM would jeopardise unrelated stacks on this machine                         |
| Sustained load benchmark at production scale     | **PARTIAL** | Host capacity caps the sample (ADR-010); numbers in `capacity-and-benchmark.md` with sample sizes |
| Alert delivery to a real destination             | **BLOCKED** | Owner-supplied destination                                                                        |
| CI execution of this suite                       | **BLOCKED** | No Git remote in this repository                                                                  |

Being explicit about these is the point: a suite that claims 100 % coverage of an
impossible requirement is less trustworthy than one that names its holes.

## 6. Reproducing the environment used for the evidence

```bash
docker compose -f infra/activepieces/compose.yaml down -v
pnpm ap:up
pnpm ap:worker:scale 1
pnpm ap:bootstrap
npx vitest run --config tests/vitest.activepieces.config.ts
```

A clean rebuild is part of the procedure, not an optional extra: it is what proves
the topology works from nothing rather than from a machine with pre-existing
volumes. All Phase 3 results in `test-results.md` were collected this way.

## 7. Known flakiness sources (and how they are handled)

| Source                              | Handling                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Registry lag after scaling          | Poll until the expected slot count, with a bounded deadline                                                       |
| Healthcheck `start_period`          | Wait for `(healthy)` explicitly; never assume                                                                     |
| A previous test crashing a worker   | Each scaling test normalises the tier first                                                                       |
| Abandoned one-minute schedule flows | Suite disables what it creates in `afterAll`                                                                      |
| Manual Docker pause                 | Detected immediately; a paused engine is reported as an environment block, never as a test failure to work around |

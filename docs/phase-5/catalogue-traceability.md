# Phase 5 — catalogue traceability

## 1. Why this document exists

The Phase 5 brief numbers its requirements (`P5-001` … `P5-225`). Tests cite those ids in their titles,
so coverage is machine-checkable:

```powershell
node scripts/report/phase5-test-coverage.mjs          # human summary
node scripts/report/phase5-test-coverage.mjs --json   # full per-id map
```

The script reports four buckets. Only the first is evidence:

| Bucket | Meaning |
| --- | --- |
| referenced by a test | a test exists whose title names the id |
| declared unevidenced here | the id is known to have no test, with the reason recorded below |
| mentioned in a document only | a claim, not evidence |
| in none of the three | **drift** — the script exits 1 |

This register exists so that the second bucket is *governed* rather than forgotten. The script fails if an
id leaves all three lists, so a requirement cannot quietly lose its evidence when a test is renamed.

## 2. What listing an id here means

**No id in this document is satisfied.** Listing an id means "this requirement is known to be
unevidenced". That is the opposite of a claim, and it is why the register is stripped from the document
map before classification: an id declared here can never read as documented-as-met.

Ids that *are* behaviourally tested but were not cited in a title have been cited (33 of them) rather than
listed here, so this list is now the residue that genuinely has no test.

## 3. Classification of the 48 unevidenced ids

### 3.1 Vendor-side facts no test in this repository can assert (15)

Recorded in `activepieces-capability-matrix.md` and `pre-implementation-audit.md` with an evidence class.
Asserting them would require a licensed instance to assert against, and inventing an assertion would be
the fabrication this phase forbids.

P5-002 P5-003 P5-004 P5-013 P5-017 P5-018 P5-020 P5-021 P5-022 P5-023 P5-024 P5-025 P5-026 P5-028
P5-031

### 3.2 Requires a licensed project, so no permitted session exists to observe (7)

`P5-056`, `P5-057` (admin/editor permitted session), `P5-119` (foreign flow id), `P5-133` (flow-list
normalisation), `P5-158`, `P5-159`, `P5-162` (OAuth connection flow). Every session request in the suite
ends in a refusal, so a permitted mint cannot be observed; there is no foreign project to reject a flow id
from; there is no vendor response to normalise; and this edition has no OAuth handler at all.

Owner: product + commercial (licence), then vendor edition (provisioning, OAuth).

### 3.3 Requires a real iframe or a real browser history (8)

`P5-095`, `P5-096` (configure success/rejection), `P5-104` (expired embed token), `P5-113` (listener
release on unmount), `P5-124`, `P5-125` (back/forward), `P5-126` (route-sync loop prevention), `P5-129`
(rendered not-found/denied state).

In jsdom the pinned SDK never fires `load`, so `sdk.init()` is never reached, `popstate` navigation cannot
occur, and nothing is mounted long enough to prove listener removal. The loader's failure, dedupe, and
route-allowlist paths *are* tested; these eight are the parts that need a browser with a licensed instance
behind it.

Owner: product + commercial (licence), then infrastructure (public embed origin).

### 3.4 Deliberately not implemented (7)

| Ids | Reason |
| --- | --- |
| `P5-136`, `P5-138` | no create-flow or delete-flow route exists — both are vendor writes this edition cannot serve, and a route that exists only to refuse is a promise with an HTTP verb |
| `P5-151` | run summaries carry no step payloads by contract, so there is nothing to sanitise; adding payloads would need a data-handling decision |
| `P5-196` | identity/binding changes are not audited yet — a real gap, not a decision |
| `P5-197` | no destructive workflow operation exists, so there is no audit event to assert |
| `P5-053` | the binding carries no Activepieces *instance* identity, so "mapping to another instance" is not expressible; fixing it is a schema change with an ADR |
| `P5-200` | `sanitizeMetadata` redacts password/token/seed/recovery-shaped keys, and its own test asserts those; no test yet asserts that an `api_key`-shaped key is kept out of an audit row — a real gap |

Owner: Phase 5 author, next round. The two real gaps (`P5-196`, `P5-200`) are the ones worth closing first,
because both are audit controls and this phase's whole argument rests on the audit trail.

### 3.5 Whole-suite gates, verified by execution rather than by a title (7)

`P5-208` … `P5-214` require suites to pass; they are evidenced by the commands in
`phase-5-stage-5.9-regression-and-verification.md`, not by a test asserting them. Two of the seven carry a
documented exception rather than a clean pass:

| Ids | Evidence |
| --- | --- |
| `P5-208`, `P5-209` | Phase 2/3 suites re-run green (vendor stack healthy, sandbox and network controls unchanged) |
| `P5-210`, `P5-211`, `P5-212` | Phase 4 unit 437/437, integration 358/359 with one documented flaky throttle assertion, repository 72/72 |
| `P5-213` | Phase 4 runtime suite re-run with `verify-api-image` reporting `ready` (`OPS-230`) |
| `P5-214` | load baseline: 100 users / 10 tenants, `failures: []`, connections bounded at 10 |

### 3.6 Not covered, no owner assigned yet (4)

`P5-059` (no billing-only role exists in the catalogue — it belongs to Phase 8), `P5-222` (no test unwinds
an enabled configuration back to disabled), `P5-224` (nothing rebuilds the Activepieces side of the
integration from a clean checkout; `P1-DOC-003` reproduces only the SaaS side), `P5-225` (the commands are
documented and were run, but no test asserts that every documented command is executable).

## 4. The rule the script enforces

`node scripts/report/phase5-test-coverage.mjs` exits **1** when an id appears in no test, no document, and
not in this register. That is the drift alarm: someone removed a test, deleted a claim, or added a
requirement without recording its state. It never fails merely because something is uncovered, because
uncovered is a fact to report, not a build break.

## 5. Current numbers

| Bucket | Count |
| --- | --- |
| referenced by a test (`P5-001`…`P5-225`) | **118** |
| declared unevidenced in this register | **48** |
| mentioned in a phase document, no test | **59** |
| in none of the three (drift) | **0** |

`118 + 48 + 59 = 225`. The first number is the only one that reads as evidence. The second is the honest
residue: 15 vendor facts, 7 licence-gated, 8 needing a real browser, 7 deliberate, 7 whole-suite gates,
4 unassigned.

## 6. How the 33 citations were added

A pass in this stage mapped 33 ids to tests whose assertions already verified the requirement, and added
the id to that test's title — titles only, no assertion touched, no test weakened. Each addition was
justified by naming the assertion lines, and the unit, integration, and web suites were re-run afterwards
(437/437, 64/64 on the touched integration files, 27/27 embed). Where a test used fakes, the title's
existing wording saying so was preserved.

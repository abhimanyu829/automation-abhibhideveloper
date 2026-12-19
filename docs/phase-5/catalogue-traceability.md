# Phase 5 — catalogue traceability

## 1. Why this document exists

The Phase 5 brief numbers its requirements (`P5-001` … `P5-225`). Tests cite those ids in their titles,
so coverage is machine-checkable:

```powershell
node scripts/report/phase5-test-coverage.mjs          # human summary
node scripts/report/phase5-test-coverage.mjs --json   # full per-id map
```

The script reports four buckets. Only the first is evidence:

| Bucket                       | Meaning                                                         |
| ---------------------------- | --------------------------------------------------------------- |
| referenced by a test         | a test exists whose title names the id                          |
| declared unevidenced here    | the id is known to have no test, with the reason recorded below |
| mentioned in a document only | a claim, not evidence                                           |
| in none of the three         | **drift** — the script exits 1                                  |

This register exists so that the second bucket is _governed_ rather than forgotten. The script fails if an
id leaves all three lists, so a requirement cannot quietly lose its evidence when a test is renamed.

## 2. What listing an id here means

**No id in this document is satisfied.** Listing an id means "this requirement is known to be
unevidenced". That is the opposite of a claim, and it is why the register is stripped from the document
map before classification: an id declared here can never read as documented-as-met.

Ids that _are_ behaviourally tested but were not cited in a title have been cited (33 of them) rather than
listed here, so this list is now the residue that genuinely has no test.

## 3. Classification of the 43 unevidenced ids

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
route-allowlist paths _are_ tested; these eight are the parts that need a browser with a licensed instance
behind it.

Owner: product + commercial (licence), then infrastructure (public embed origin).

### 3.4 Deliberately not implemented (6)

| Ids                | Reason                                                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `P5-136`, `P5-138` | no create-flow or delete-flow route exists — both are vendor writes this edition cannot serve, and a route that exists only to refuse is a promise with an HTTP verb |
| `P5-151`           | run summaries carry no step payloads by contract, so there is nothing to sanitise; adding payloads would need a data-handling decision                               |
| `P5-197`           | no destructive workflow operation exists, so there is no audit event to assert                                                                                       |
| `P5-053`           | the binding carries no Activepieces _instance_ identity, so "mapping to another instance" is not expressible; fixing it is a schema change with an ADR               |
| `P5-059`           | no billing-only role exists in the catalogue; it belongs to Phase 8                                                                                                  |

Owner: Phase 5 author, next round. Two former entries have been **closed with controls rather than
reclassified**:

| Closed                                   | Control                                                                                                                                                             | Test                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `P5-196` (map changes are audited)       | `AutomationIdentityService.ensureIdentity` now writes a detached `automation.identity.created` event carrying the provider and state, never the external identifier | `P5-196` in `automation-external-identities.test.ts` |
| `P5-200` (no API key in the audit trail) | the audit key filter now also matches `api_key`, `apikey`, `private_key`, and `signing_key`                                                                         | `P4-AUD-193/P5-200` in `audit.test.ts`               |

`P5-200` was a genuinely missing redaction pattern, not a missing test: the filter did not match an
`api_key`-shaped key at all, so widening it was the fix and the test is the proof.

### 3.5 Whole-suite gates, verified by execution rather than by a title (7)

`P5-208` … `P5-214` require suites to pass; they are evidenced by the commands in
`phase-5-stage-5.9-regression-and-verification.md`, not by a test asserting them. Two of the seven carry a
documented exception rather than a clean pass:

| Ids                          | Evidence                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `P5-208`, `P5-209`           | Phase 2/3 suites re-run green (vendor stack healthy, sandbox and network controls unchanged)             |
| `P5-210`, `P5-211`, `P5-212` | Phase 4 unit 437/437, integration 358/359 with one documented flaky throttle assertion, repository 72/72 |
| `P5-213`                     | Phase 4 runtime suite re-run with `verify-api-image` reporting `ready` (`OPS-230`)                       |
| `P5-214`                     | load baseline: 100 users / 10 tenants, `failures: []`, connections bounded at 10                         |

### 3.6 Not covered, no owner assigned yet (0)

Nothing is unassigned. `P5-222`, `P5-224`, and `P5-225` were the last three unevidenced requirements, and each was
closed with a control rather than a relabel:

| Id       | Control                                                                                                                                | Test                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `P5-222` | rollback is proven to return every opened capability to a refusal, and a feature requested without its prerequisite refuses to boot    | `activepieces-rollback.test.ts`  |
| `P5-224` | the pinned image, pinned version, setup/validation scripts, and a secret-free example environment are checked to agree with each other | `phase5-reproducibility.test.ts` |
| `P5-225` | every `pnpm` script and `node` script path named in a Phase 5 document must exist                                                      | same file                        |

The reproducibility guard found and fixed three inaccurate commands the prose had been carrying: a lint command that
was not a package script (in two stage records) and an image-verification command that did not exist. That is the value
of making documentation executable: the documents were wrong, and now they cannot be. (The commands are described here
rather than quoted, because quoting a bad command would itself trip the guard — which is the correct behaviour.)

## 4. The rule the script enforces

`node scripts/report/phase5-test-coverage.mjs` exits **1** when an id appears in no test, no document, and
not in this register. That is the drift alarm: someone removed a test, deleted a claim, or added a
requirement without recording its state. It never fails merely because something is uncovered, because
uncovered is a fact to report, not a build break.

## 5. Current numbers

| Bucket                                   | Count   |
| ---------------------------------------- | ------- |
| referenced by a test (`P5-001`…`P5-225`) | **123** |
| declared unevidenced in this register    | **43**  |
| mentioned in a phase document, no test   | **59**  |
| in none of the three (drift)             | **0**   |

`123 + 43 + 59 = 225`. The first number is the only one that reads as evidence. The second is the honest
residue: 15 vendor facts, 7 licence-gated, 8 needing a real browser, 6 deliberate, and 7 whole-suite
gates. Nothing is unassigned.

## 5a. Gaps closed by adding a control, not a test

Two entries left this register because the control they described did not exist:

| Id       | Control added                                                                                                                                                                                                    | Test                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `P5-196` | `ensureIdentity` writes a detached `automation.identity.created` audit event (provider and state only) when it creates a mapping — the first time a customer appears in the vendor's system is now in the record | `P5-196` in `automation-external-identities.test.ts` |
| `P5-200` | the audit key filter gained `api_?key`, `private_?key`, and `signing_?key`: it previously did not match an API-key-shaped key at all                                                                             | `P4-AUD-193/P5-200` in `audit.test.ts`               |

Rewriting a title would have moved a number without changing behaviour. Both of these needed code.

## 6. How the 33 citations were added

A pass in this stage mapped 33 ids to tests whose assertions already verified the requirement, and added
the id to that test's title — titles only, no assertion touched, no test weakened. Each addition was
justified by naming the assertion lines, and the unit, integration, and web suites were re-run afterwards
(437/437, 64/64 on the touched integration files, 27/27 embed). Where a test used fakes, the title's
existing wording saying so was preserved.

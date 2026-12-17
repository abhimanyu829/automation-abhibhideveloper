# Phase 5 — catalogue traceability

## 1. Why this document exists

The Phase 5 brief numbers its requirements (`P5-001` … `P5-225`). Tests cite those ids in their titles,
so coverage is machine-checkable:

```powershell
node scripts/report/phase5-test-coverage.mjs          # human summary
node scripts/report/phase5-test-coverage.mjs --json   # full per-id map
```

The script reports three buckets. The first is evidence; the other two are **not**:

| Bucket | Meaning |
| --- | --- |
| referenced by a test | a test exists whose title names the id |
| documented only | the id appears in a phase document — a claim, not evidence |
| neither | the id appears nowhere in this repository |

This register exists so that the third bucket is *governed* rather than forgotten. It lists every id that
is not cited by a test, states that no satisfaction is claimed for it, and gives the reason it is in that
state. The script fails if an id is in none of the three places, so a new gap cannot appear silently.

## 2. What this document does not do

It does not mark anything as passed. **No id listed here is satisfied.** Listing an id means "this
requirement is known to be unevidenced", which is the opposite of a claim. Where a requirement's
behaviour is exercised by a test that cites a *different* id, the honest position is still that this id is
not cited — a reader looking for `P5-133` should not have to infer it from `P5-131`.

## 3. Classification

### 3.1 Vendor-side facts that cannot be asserted by this repository

These describe the vendor instance or its commercial status. They are recorded in
`activepieces-capability-matrix.md` and `pre-implementation-audit.md` as observations with an evidence
class, and no automated test can assert them without a licensed instance to assert against.

P5-002 P5-003 P5-004 P5-013 P5-017 P5-018 P5-020 P5-021 P5-022 P5-023 P5-024 P5-025 P5-026 P5-028
P5-031

### 3.2 Behaviour exercised by a test that cites a different id

The behaviour exists and is tested; the id is simply not the one the test title carries. The fix is
mechanical (add the id to the title) and is not done yet, so the id is listed as unevidenced.

P5-035 P5-038 P5-039 P5-053 P5-056 P5-057 P5-059 P5-063 P5-065 P5-067 P5-069 P5-081 P5-089 P5-093
P5-095 P5-096 P5-104 P5-113 P5-114 P5-119 P5-123 P5-124 P5-125 P5-126 P5-129 P5-133 P5-134 P5-136
P5-137 P5-138 P5-141 P5-142 P5-146 P5-147 P5-151 P5-169 P5-170 P5-173 P5-175 P5-177 P5-178 P5-182
P5-185 P5-186 P5-196 P5-197 P5-200 P5-208 P5-209 P5-210 P5-211 P5-212 P5-213 P5-214 P5-216 P5-217
P5-218 P5-219 P5-220 P5-222 P5-223 P5-224

### 3.3 Blocked on a vendor capability, a licence, or infrastructure

Behaviour cannot be exercised until the named gate opens. Each is recorded in `known-limitations.md` with
the same owner.

P5-158 P5-159 P5-162

| Ids | Blocking condition | Owner |
| --- | --- | --- |
| `P5-158`, `P5-159`, `P5-162` | OAuth connection flow: no OAuth path exists in this edition | commercial (licence) + vendor edition |

## 4. The rule the script enforces

`node scripts/report/phase5-test-coverage.mjs` exits **1** when an id appears in no test, no document, and
not in this register. That is the drift alarm: it means someone removed a test, deleted a claim, or added
a requirement without recording its state. It never fails merely because something is uncovered, because
that is a fact to report, not a build break.

## 5. Current numbers

| Bucket | Count |
| --- | --- |
| referenced by a test (`P5-001`…`P5-225`) | **85** |
| declared unevidenced in this register | **81** |
| documented in a phase document, no test | **59** |
| in none of the three (drift) | **0** |

`85 + 81 + 59 = 225`. The first number is the only one that reads as evidence, and it is the number the
completion report quotes.

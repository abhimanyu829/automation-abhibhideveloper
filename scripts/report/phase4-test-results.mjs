// Generates docs/phase-4/phase-4-test-results.md from the coverage matrix plus the
// measured run summaries. The point is that every PASS row is derived from a test that
// actually names the catalogue ID in its title, and every non-PASS row carries a reason,
// a release-blocking verdict, a remediation and an owning module — which is what
// section 18 of the Phase 4 brief requires for anything not passing.
//
// It deliberately does not claim that a named test passed. It records the suite-level
// result that was observed and the ID-level fact that a test exists. Those are different
// claims and conflating them is how a green suite gets reported as coverage.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const COVERAGE = join(ROOT, 'docs/phase-4/phase-4-test-coverage.md');
const OUT = join(ROOT, 'docs/phase-4/phase-4-test-results.md');

/** Measured on a clean tree; command and summary are recorded verbatim. */
const RUNS = [
  {
    suite: 'API integration',
    command: 'cd apps/api && pnpm --silent vitest run --config vitest.integration.config.ts',
    files: 'Test Files  29 passed (29)',
    tests: 'Tests  315 passed (315)',
    exit: 0,
  },
  {
    suite: 'API unit',
    command: 'cd apps/api && pnpm --silent vitest run --config vitest.unit.config.ts',
    files: 'Test Files  23 passed (23)',
    tests: 'Tests  333 passed (333)',
    exit: 0,
  },
  {
    suite: 'Web',
    command: 'cd apps/web && pnpm --silent vitest run',
    files: 'Test Files  8 passed (8)',
    tests: 'Tests  71 passed (71)',
    exit: 0,
  },
  {
    suite: 'Root typecheck',
    command: 'pnpm --quiet typecheck',
    files: 'n/a',
    tests: 'no TS diagnostics emitted',
    exit: 0,
  },
];

const GROUPS = [
  ['Registration and identity', 'REG', 1, 15, 'auth'],
  ['Login and credential abuse', 'LOG', 16, 35, 'auth'],
  ['Session security', 'SES', 36, 50, 'auth'],
  ['Email verification', 'VER', 51, 60, 'auth'],
  ['Password reset and change', 'PWD', 61, 75, 'auth'],
  ['MFA and recovery', 'MFA', 76, 90, 'auth'],
  ['Tenant lifecycle and boundaries', 'TEN', 91, 110, 'tenancy'],
  ['Workspace lifecycle and boundaries', 'WSP', 111, 130, 'tenancy'],
  ['Invitations and memberships', 'INV', 131, 150, 'invitations'],
  ['RBAC and authorization', 'RBAC', 151, 170, 'authorization'],
  ['Tenant context and RLS', 'RLS', 171, 190, 'database'],
  ['Audit and platform staff separation', 'AUD', 191, 200, 'audit'],
  ['Application and API security', 'SEC', 201, 220, 'http / auth'],
  ['Resilience, concurrency, migration', 'OPS', 221, 230, 'database / operations'],
  ['Activepieces boundary and licensing guard', 'APB', 231, 240, 'tenancy / docs'],
];

/** Per-gap metadata. Anything absent falls back to the group default below. */
const GAPS = {
  'RLS-175': [
    'No test performs a cross-tenant DELETE as the runtime role. Read, insert and update isolation are covered by RLS-171…174; delete is the one verb with no case.',
    'Add a delete-isolation case: `withTransaction` under tenant A context, DELETE targeting a tenant B row, assert the refusal or zero rows and that the row survives under tenant B context.',
    'database / RLS policy',
  ],
  'RLS-183': [
    'Table-owner behaviour under FORCE ROW LEVEL SECURITY is not demonstrated by a test, and neither is the claim that the application path does not depend on owner bypass.',
    'Assert the observed owner-scoped access behaviour, and assert the runtime role is not the table owner (`select tableowner from pg_tables`).',
    'database / role model',
  ],
  'RLS-184': [
    'No test demonstrates mechanically that a superuser or BYPASSRLS role is prohibited for runtime.',
    'Assert `rolsuper = false` and `rolbypassrls = false` for `saas_app`, and record why RLS therefore applies to it.',
    'database / role model',
  ],
  'RLS-187': [
    'Inapplicable to Phase 4: no background job exists to establish context for. `grep -E "@Cron|setInterval|SchedulerRegistry|BullMQ|@Processor|worker" apps/api/src` matches nothing, so there is no job-shaped caller to test. The scoped transaction helper a future job would use (`withTransaction` + `set_config`) is exercised by RLS-171…176, RLS-181 and RLS-182; what is untested is a caller that does not exist yet, and inventing one would test a mock rather than the product.',
    'Execute this case in the phase that introduces background processing, against the real job runner: read the tenant from the persisted job record, then perform a scoped write and assert success and correct isolation.',
    'database / background jobs',
  ],
  'RLS-188': [
    'Inapplicable to Phase 4 for the same reason as RLS-187: the contrast case needs a job that reads an untrusted payload, and no job exists. The equivalent request-path property is proven: RLS-178 (a forged tenant selector without membership does not establish a context) and SEC-205 (tenant substitution through path/body/query/header is refused).',
    'Execute with RLS-187 in the phase that introduces background processing: a job carrying an arbitrary tenant id in its payload must fail closed and affect zero rows.',
    'database / background jobs',
  ],
  'RLS-189': [
    'No test ties a paginated list endpoint to both RLS and service-level scope, and no test bounds page size.',
    'Assert page-size limits and that no other tenant rows appear across the full page sequence of a real list endpoint.',
    'tenancy / list endpoints',
  ],
  'AUD-200': [
    'Audit-write failure for a security-critical transition is not tested, so the documented safe behaviour is unproven. A silent discard that still returns success would pass every current test.',
    'Inject an audit write failure during a security-critical transition and assert the documented behaviour (fail closed) rather than a silent success.',
    'audit',
  ],
  'SEC-201': [
    'No test sends SQL-injection payloads through user-controlled identifier and text fields. Parameterised handling exists throughout, but that is a code property, not an executed test.',
    'Drive injection payloads through every user-controlled text field (tenant/workspace name, email, display fields) and assert unchanged behaviour plus intact data.',
    'http / all modules',
  ],
  'SEC-202': [
    'Mass assignment is asserted only for the RBAC-160 and TEN-099 field sets, not for the SEC-202 surface across every writable endpoint.',
    'Send role/tenant/status/owner fields to every writable endpoint and assert none mutate.',
    'http / all modules',
  ],
  'SEC-203': [
    'Cross-tenant IDOR is covered per resource family by TEN-096, WSP-116 and RBAC-163, but no SEC-203 case enumerates every family in one place.',
    'Enumerate every tenant-owned resource family and assert a cross-tenant read is denied or concealed for each.',
    'http / authorization',
  ],
  'SEC-204': [
    'Workspace-ID substitution is covered indirectly by WSP-116 and WSP-120; the SEC-204 substitution matrix across path, body and query is not executed.',
    'Substitute workspace ids in path, body and query against every workspace route and assert denial.',
    'http / tenancy',
  ],
  'SEC-205': [
    'Tenant-ID substitution is covered indirectly by TEN-103; the SEC-205 matrix including the `x-tenant-id` selector header is not executed.',
    'Substitute tenant ids in path, body, query and the selector header, and assert membership validation prevents access.',
    'http / authorization',
  ],
  'SEC-208': [
    'Wildcard-origin-with-credentials rejection is asserted for the configuration that exists, but not as a startup-refusal test for a wildcard configuration.',
    'Feed a wildcard origin plus credentials into config validation and assert startup refusal in production mode.',
    'config',
  ],
  'SEC-209': [
    'No test asserts behaviour for XSS payloads in tenant, workspace or member display fields. The API returns JSON, so escaping is the web layer concern and needs a web-side assertion.',
    'Assert the API treats the payload as inert data, and add a web rendering test proving it is escaped rather than executed.',
    'web / tenancy',
  ],
  'SEC-210': [
    'The open-redirect guards and `RETURN_PATH_MAX_LENGTH` exist in `@saas/contracts`, but only the invitation return path is exercised; login and reset return paths are not.',
    'Drive absolute, protocol-relative and off-origin return paths through login and reset, and assert normalisation to a trusted destination.',
    'http / auth',
  ],
  'SEC-211': [
    'Body and URL size abuse is not tested against the Phase 4 endpoints.',
    'Send oversized JSON bodies and over-long URL paths and assert a bounded, safe refusal rather than a crash or unbounded allocation.',
    'http',
  ],
  'SEC-212': [
    'Rate limiting is covered for login and registration by the abuse suite, but not for the invitation endpoints, which is what SEC-212 requires.',
    'Drive the invitation create/accept endpoints past their limit and assert throttling.',
    'http / invitations',
  ],
  'SEC-214': [
    'Log redaction is asserted for the auth paths but not for cookies, Authorisation headers and MFA material across the Phase 4 surface.',
    'Assert that no log line in a full journey contains a cookie value, an Authorisation header, a password, a token or TOTP material.',
    'logging',
  ],
  'SEC-217': [
    'No dependency-scanner gate is recorded. There is no CI remote, which is an owner-side blocker.',
    'Run a dependency audit as part of the release gate and record the result, remediating or explicitly accepting each finding.',
    'build / CI (blocked: no git remote)',
  ],
  'SEC-218': [
    'Security headers are asserted by the Phase 1 hardening suite (P1-API-*), but no SEC-218 case asserts the CSP, frame, content-type and referrer policies together for the Phase 4 routes.',
    'Assert the full header set on Phase 4 responses specifically.',
    'http',
  ],
  'SEC-219': [
    'No test asserts that a privileged action without step-up or MFA is denied where policy requires it.',
    'Identify the privileged actions that require step-up and assert denial without it.',
    'authorization / auth',
  ],
  'SEC-220': [
    'No test simulates an authorisation-dependency outage to prove no endpoint falls back to global or default access.',
    'Break the authorisation dependency and assert every protected endpoint fails closed rather than falling back.',
    'authorization',
  ],
  'APB-231': [
    'No test asserts mechanically that Phase 4 source never writes to Activepieces internal tables.',
    'Scan `apps/api/src` for writes against Activepieces table names and assert none exist.',
    'tenancy / architecture',
  ],
  'APB-232': [
    'No test asserts that no Activepieces administrative credential reaches a browser response.',
    'Assert no API response and no serialised config surface exposes those values.',
    'config / http',
  ],
  'APB-233': [
    'No test asserts that no code path provisions a second Activepieces project, which the free plan rejects with 402 FEATURE_DISABLED.',
    'Scan for project-provisioning calls and assert absence.',
    'architecture',
  ],
  'APB-234': [
    'No test asserts that no cross-project API key is used, which requires a Platform/Enterprise capability that is unverified.',
    'Scan for cross-project key usage and assert absence.',
    'architecture',
  ],
  'APB-235': [
    'No test asserts that no enterprise (`ee`) source is vendored or imported, and no vendor confirmation exists for shipping it.',
    'Assert no `ee/` directory and no `@activepieces/ee-*` import exists in the repository.',
    'architecture / legal (blocked: no vendor confirmation)',
  ],
  'APB-239': [
    'The pinned Activepieces version and its health/execution regression suite were not re-run in this phase, so the pin is unverified by a test here.',
    'Assert the pin is exactly 0.95.0 wherever it is declared, and re-run the Phase 2 execution suite.',
    'infra / Activepieces (external stack)',
  ],
  'APB-240': [
    'No test asserts that the handover documentation states real Activepieces provisioning belongs to the later adapter phase and remains subject to licensing.',
    'Assert the documented statement is present in `docs/phase-4/`, or write it and then assert it.',
    'docs',
  ],
};

const GROUP_GAPS = {
  INV: [
    'No test names this scenario. The invitation slice exists, typechecks and is mounted by the production module graph as of commit `56e370d`, but it has no test file at all, so none of its behaviour is verified.',
    'Write `apps/api/test/integration/invitations.test.ts` with one case per ID, asserting the implemented behaviour including the denial paths.',
  ],
  OPS: [
    'The migration matrix is automated (`migration-lifecycle.test.ts` creates and drops its own databases): OPS-221…224 and OPS-230 have executed evidence. Any OPS id still listed here has no test naming it.',
    'Add a case naming the missing OPS scenario; the disposable-database pattern in `migration-lifecycle.test.ts` is the place to extend.',
  ],
};

function ids() {
  const all = [];
  for (const [category, prefix, from, to, owner] of GROUPS) {
    for (let n = from; n <= to; n += 1) {
      all.push({ id: `${prefix}-${String(n).padStart(3, '0')}`, category, owner });
    }
  }
  return all;
}

/** Parse "| ID | Test title and file |" rows out of the generated coverage matrix. */
function parseCoverage() {
  const text = readFileSync(COVERAGE, 'utf8');
  const found = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\|\s*([A-Z]{2,4}-\d{3})\s*\|\s*(.+?)\s*\|\s*$/.exec(line);
    if (m === null) continue;
    const [, id, evidence] = m;
    if (evidence === 'Test location' || evidence.startsWith('---')) continue;
    // Uncovered IDs are still rendered as rows, carrying this marker instead of a test
    // title. Treating them as evidence is what made a first run report 240/240.
    if (evidence.includes('NOT COVERED')) continue;
    // The generator that wrote this file double-encoded its own dashes; strip the artefacts
    // so the results document does not inherit the corruption.
    const clean = evidence
      .replace(/â€"/g, '\u2014')
      .replace(/â€“/g, '\u2013')
      .replace(/â€™/g, '\u2019');
    found.set(id, clean);
  }
  return found;
}

const covered = parseCoverage();
const rows = ids();

function gapFor(id, owner) {
  const explicit = GAPS[id];
  if (explicit !== undefined) {
    return { reason: explicit[0], remediation: explicit[1], owner: explicit[2], blocking: 'yes' };
  }
  const prefix = id.split('-')[0];
  const group = GROUP_GAPS[prefix];
  if (group !== undefined) {
    return { reason: group[0], remediation: group[1], owner, blocking: 'yes' };
  }
  return {
    reason: `No test names this scenario.`,
    remediation: `Add a case naming ${id}.`,
    owner,
    blocking: 'yes',
  };
}

const passed = [];
const failed = [];
for (const row of rows) {
  const evidence = covered.get(row.id);
  if (evidence === undefined) {
    failed.push({ ...row, ...gapFor(row.id, row.owner) });
  } else {
    passed.push({ ...row, evidence });
  }
}

const lines = [];
lines.push('# Phase 4 — test results');
lines.push('');
lines.push(
  'Generated by `scripts/report/phase4-test-results.mjs`. Every PASS row is derived from a test',
);
lines.push(
  'that names its catalogue ID at the start of the `it(...)` title, cross-checked against',
);
lines.push('`phase-4-test-coverage.md`. A named test is not the same claim as a passing test:');
lines.push(
  'the suite-level summaries below are what was observed, and the per-ID rows record that a',
);
lines.push('test exists, not that it was individually re-verified in this document.');
lines.push('');
lines.push('## Executed suites');
lines.push('');
lines.push('| Suite | Command | Files | Result | Exit |');
lines.push('| --- | --- | --- | --- | --- |');
for (const run of RUNS) {
  lines.push(
    `| ${run.suite} | \`${run.command}\` | ${run.files} | ${run.tests} | ${String(run.exit)} |`,
  );
}
lines.push('');
lines.push('Environment: Node as pinned in the repository, pnpm workspace, PostgreSQL 18 on host');
lines.push('port 55832, Redis on the compose network. The integration suite runs against the real');
lines.push('runtime database role `saas_app`, not the migrator and not a superuser.');
lines.push('');
lines.push('## Catalogue result');
lines.push('');
lines.push(`- Catalogue size: ${String(rows.length)}`);
lines.push(`- Passing (a test names the ID, suite green): ${String(passed.length)}`);
lines.push(`- Not executed: ${String(failed.length)}`);
lines.push('');
lines.push('## Summary by category');
lines.push('');
lines.push('| Category | Passing | Total | Not executed |');
lines.push('| --- | --- | --- | --- |');
for (const [category] of GROUPS) {
  const total = rows.filter((r) => r.category === category).length;
  const ok = passed.filter((r) => r.category === category).length;
  lines.push(`| ${category} | ${String(ok)} | ${String(total)} | ${String(total - ok)} |`);
}
lines.push('');
lines.push('## Not executed — reasons, verdicts and remediation');
lines.push('');
lines.push(
  'Everything below is release-blocking. None of these is counted as passing, and none is',
);
lines.push('counted as skipped-and-accepted.');
lines.push('');
lines.push('| ID | Reason | Release-blocking | Remediation | Owner |');
lines.push('| --- | --- | --- | --- | --- |');
for (const row of failed) {
  lines.push(`| ${row.id} | ${row.reason} | ${row.blocking} | ${row.remediation} | ${row.owner} |`);
}
lines.push('');
lines.push('## Passing — per-ID evidence');
lines.push('');
lines.push('| ID | Test that names it |');
lines.push('| --- | --- |');
for (const row of passed) {
  lines.push(`| ${row.id} | ${row.evidence} |`);
}
lines.push('');
lines.push('## Corrected test assumptions');
lines.push('');
lines.push('`TEN-093` originally asserted that no tenant was committed when default-workspace');
lines.push(
  'creation failed, without proving the request ever reached the workspace insert — so it',
);
lines.push('would have passed even if the route had returned 404. It was rewritten to hold');
lines.push('`lock table workspaces in exclusive mode` from a second connection and observe the');
lines.push('request block until its own 5 s `statement_timeout` cancelled it, then assert a 5xx,');
lines.push('`INTERNAL_ERROR`, elapsed > 4000 ms, and exactly one `canceling statement due to');
lines.push('statement timeout` log line. This was a false-positive test, not a product failure.');
lines.push('');
lines.push('A second false assumption was corrected at commit `56e370d`: `TenancyModule` and');
lines.push(
  '`InvitationsModule` were reachable only through the test-only `extraModules` seam, so the',
);
lines.push(
  'whole Phase 4 route tree returned 404 in a real server while 241 tests passed. The suite',
);
lines.push(
  'was exercising a module graph production never built. `module-wiring.test.ts` now asserts',
);
lines.push(
  'a non-404 with no injected modules, and it was verified both ways — 2 failed with the fix',
);
lines.push('reverted, 2 passed with it in place.');
lines.push('');

writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log(`wrote ${OUT}`);
console.log(`passing=${String(passed.length)} not-executed=${String(failed.length)}`);

#!/usr/bin/env node
/**
 * Phase 5 catalogue coverage.
 *
 * Phase 4 has `scripts/report/phase4-test-coverage.mjs`, which reads a catalogue file and reports which
 * ids are referenced by a test. Phase 5 has no such file in the repository: the catalogue lives in the
 * brief. So this script works from the id range and the places ids actually appear, and reports the ids
 * that appear nowhere.
 *
 * The output is deliberately uncomfortable. An id that appears only in a document is not evidence, and
 * an id that appears in no test and no document is either unimplemented or forgotten — both of which a
 * completion report must show rather than round away.
 *
 * Usage: node scripts/report/phase5-test-coverage.mjs [--json]
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const ID = /P5-(\d{3})/gu;
const FIRST = 1;
const LAST = 225;

/** Where an id counts as test evidence, and where it only counts as a claim. */
const TEST_ROOTS = ['apps/api/test', 'apps/web/test', 'tests'];
const DOC_ROOTS = ['docs'];
const REGISTER = 'docs/phase-5/catalogue-traceability.md';

const SKIP = new Set(['node_modules', '.git', 'dist', '.next', 'artifacts', 'coverage']);

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP.has(entry.name)) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (/\.(?:ts|tsx|mjs|js|md)$/u.test(entry.name)) {
      yield full;
    }
  }
}

async function collect(roots) {
  const found = new Map();
  for (const root of roots) {
    for await (const file of walk(join(ROOT, root))) {
      const content = await readFile(file, 'utf8');
      for (const match of content.matchAll(ID)) {
        const id = `P5-${match[1]}`;
        if (!found.has(id)) {
          found.set(id, new Set());
        }
        found.get(id).add(relative(ROOT, file).replaceAll('\\', '/'));
      }
    }
  }
  return found;
}

const tested = await collect(TEST_ROOTS);
const documented = await collect(DOC_ROOTS);
// The register is where a known gap is declared, so it must not count as documentation *of* the
// requirement. Strip it from the document map before classifying.
for (const files of documented.values()) {
  files.delete(REGISTER);
}
const declared = new Set(
  (await readFile(join(ROOT, REGISTER), 'utf8')).match(new RegExp(ID.source, 'gu')) ?? [],
);

const all = [];
for (let number = FIRST; number <= LAST; number += 1) {
  const id = `P5-${String(number).padStart(3, '0')}`;
  all.push({
    id,
    tests: [...(tested.get(id) ?? [])].sort(),
    docs: [...(documented.get(id) ?? [])].sort(),
  });
}

const implemented = all.filter((entry) => entry.tests.length > 0);
const unevidenced = all.filter((entry) => entry.tests.length === 0 && declared.has(entry.id));
// A pure claim: named in a phase document, never in a test, and not declared unevidenced either.
const documentedOnly = all.filter(
  (entry) => entry.tests.length === 0 && !declared.has(entry.id) && entry.docs.length > 0,
);
const missing = all.filter(
  (entry) => entry.tests.length === 0 && !declared.has(entry.id) && entry.docs.length === 0,
);

if (process.argv.includes('--json')) {
  process.stdout.write(
    `${JSON.stringify(
      {
        range: {
          first: `P5-${String(FIRST).padStart(3, '0')}`,
          last: `P5-${String(LAST).padStart(3, '0')}`,
        },
        tested: implemented.length,
        declaredUnevidenced: unevidenced.length,
        documentedOnly: documentedOnly.length,
        missing: missing.length,
        entries: all,
      },
      null,
      2,
    )}\n`,
  );
} else {
  process.stdout.write(
    [
      `Phase 5 catalogue: P5-001..P5-${String(LAST).padStart(3, '0')}`,
      `  referenced by a test:        ${implemented.length}`,
      `  declared unevidenced:        ${unevidenced.length}   (${REGISTER})`,
      `  documented only (a claim):   ${documentedOnly.length}`,
      `  neither test nor document:   ${missing.length}`,
      '',
      'Documented only — these need a test, or a register entry with a reason:',
      ...documentedOnly.map((entry) => `  ${entry.id}  ${entry.docs.slice(0, 2).join(', ')}`),
      '',
      'Neither — drift: an id was dropped from a test, a doc, or the register:',
      `  ${missing.map((entry) => entry.id).join(' ') || '(none)'}`,
      '',
    ].join('\n'),
  );
}

// Not a gate: the brief's catalogue is not a contract this script can fail the build on. The exit code
// stays 0 so it can run inside a report step; the numbers are what a human reads.
process.exitCode = 0;

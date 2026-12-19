#!/usr/bin/env node
/**
 * Dependency audit gate (`SEC-217`).
 *
 * The scenario asks that a scanner find a known-vulnerable direct or transitive dependency and
 * that it either be remediated or explicitly accepted. The interesting word is *explicitly*: a
 * scanner that nobody can make fail is decoration. This gate therefore has three parts:
 *
 *   1. it runs the real scan (`pnpm audit --json`) over the installed dependency graph, 588
 *      direct, dev and optional dependencies at the time of writing;
 *   2. it fails when any advisory is unaccepted, naming the advisory, the package and the
 *      severity — which is also the positive control, because `--input` lets a test feed it a
 *      report containing a deliberate finding and watch it fail;
 *   3. it refuses a register entry that has no justification, so "accept" always means someone
 *      wrote down why, in `docs/phase-4/accepted-advisories.json`.
 *
 * A scan cannot run without registry access. When the registry is unreachable the gate exits
 * non-zero with `scan unavailable` rather than reporting a clean tree: "we could not ask" is not
 * "there is nothing to find".
 *
 * Usage:
 *   node scripts/security/dependency-audit.mjs                  # scan and gate
 *   node scripts/security/dependency-audit.mjs --input report.json
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const REGISTER = path.join(REPO_ROOT, 'docs/phase-4/accepted-advisories.json');

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

// ── the accepted-advisory register ──────────────────────────────────────────

function readRegister() {
  if (!fs.existsSync(REGISTER)) {
    fail(`no accepted-advisory register at ${path.relative(REPO_ROOT, REGISTER)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(REGISTER, 'utf8'));
  } catch (error) {
    fail(`the accepted-advisory register is not valid JSON: ${String(error)}`);
  }
  if (!Array.isArray(parsed.accepted)) fail('the register has no "accepted" array');
  for (const entry of parsed.accepted) {
    if (typeof entry.id !== 'string' || entry.id.trim() === '') {
      fail('every accepted advisory needs a non-empty "id"');
    }
    if (typeof entry.justification !== 'string' || entry.justification.trim().length < 20) {
      fail(`advisory ${entry.id} has no real justification; an acceptance must say why`);
    }
    if (typeof entry.reviewedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(entry.reviewedAt)) {
      fail(`advisory ${entry.id} has no reviewedAt date (YYYY-MM-DD)`);
    }
  }
  return parsed;
}

// ── the scan ───────────────────────────────────────────────────────────────

function scan() {
  const inputIndex = process.argv.indexOf('--input');
  if (inputIndex !== -1) {
    const file = process.argv[inputIndex + 1];
    if (file === undefined) fail('--input needs a path');
    log(`Reading an audit report from ${file} instead of running a scan.`);
    return fs.readFileSync(path.resolve(file), 'utf8');
  }

  log('Scanning the installed dependency graph (pnpm audit)...');
  const result = spawnSync('pnpm', ['audit', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 32,
    shell: process.platform === 'win32',
  });
  const output = String(result.stdout ?? '').trim();
  if (result.status === 0 && output !== '') return output;

  // A non-zero exit is ambiguous: it can mean "vulnerabilities found" (whose report is still on
  // stdout) or "the registry could not be reached" (no report at all). Only the first is a
  // finding; the second must fail closed.
  if (output.startsWith('{')) return output;
  fail(`scan unavailable: ${String(result.stderr ?? '').trim() || 'no report was produced'}`);
}

// ── the gate ───────────────────────────────────────────────────────────────

const register = readRegister();
const raw = scan();

let report;
try {
  report = JSON.parse(raw);
} catch {
  fail('the audit report is not JSON');
}

const advisories = report.advisories ?? {};
const findings = Object.values(advisories).map((advisory) => ({
  id: String(advisory.id ?? ''),
  module: String(advisory.module_name ?? advisory.moduleName ?? 'unknown'),
  severity: String(advisory.severity ?? 'unknown'),
  title: String(advisory.title ?? ''),
  vulnerableVersions: String(advisory.vulnerable_versions ?? ''),
}));

const acceptedIds = new Set(register.accepted.map((entry) => entry.id));
const unaccepted = findings.filter((finding) => !acceptedIds.has(finding.id));

log(
  `Scan: ${String(report.metadata?.dependencies ?? '?')} direct + ` +
    `${String(report.metadata?.devDependencies ?? '?')} dev + ` +
    `${String(report.metadata?.optionalDependencies ?? '?')} optional dependencies.`,
);
log(
  `Findings: ${findings.length}; accepted: ${register.accepted.length}; unaccepted: ${unaccepted.length}.`,
);

if (unaccepted.length > 0) {
  process.stderr.write('error: unaccepted advisories:\n');
  for (const finding of unaccepted) {
    process.stderr.write(
      `  - ${finding.id} ${finding.severity} ${finding.module} (${finding.vulnerableVersions}): ${finding.title}\n`,
    );
  }
  process.stderr.write(
    'Remediate by upgrading the dependency, or record an acceptance with a justification and\n' +
      'a review date in docs/phase-4/accepted-advisories.json.\n',
  );
  process.exit(1);
}

log('Gate passed: no unaccepted advisories.');

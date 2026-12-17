import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The dependency-scan release gate (`SEC-217`).
 *
 * The catalogue asks for a scanner that finds a known-vulnerable dependency and for the finding
 * to be remediated or *explicitly* accepted. Both halves are exercised here: the real scan over
 * the installed graph, and a synthetic report containing a deliberate finding, which the gate
 * must refuse — otherwise the gate is decoration that can never fail.
 *
 * The synthetic report is written to a temporary directory and deleted, so no fixture that looks
 * like a vulnerable dependency is ever committed.
 */

const REPO_ROOT = resolve(process.cwd(), '../..');
const GATE = join(REPO_ROOT, 'scripts/security/dependency-audit.mjs');

interface GateRun {
  readonly status: number;
  readonly output: string;
}

function runGate(args: readonly string[]): GateRun {
  try {
    const output = execFileSync('node', [GATE, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 240_000,
      stdio: 'pipe',
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'p4-audit-'));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('dependency scan gate (SEC-217)', () => {
  it('SEC-217 the gate passes the installed dependency graph', () => {
    const result = runGate([]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(/Scan: \d+ direct \+ \d+ dev/u);
    expect(result.output).toMatch(/Gate passed: no unaccepted advisories/u);
  }, 240_000);

  it('SEC-217 the gate fails on an unaccepted advisory and names it', () => {
    const report = join(scratch, 'report.json');
    writeFileSync(
      report,
      JSON.stringify({
        advisories: {
          '9999': {
            id: 9999,
            module_name: 'deliberately-vulnerable-fixture',
            severity: 'high',
            title: 'synthetic advisory used to prove the gate can fail',
            vulnerable_versions: '>=1.0.0',
          },
        },
        metadata: { dependencies: 1, devDependencies: 0, optionalDependencies: 0 },
      }),
      'utf8',
    );

    const result = runGate(['--input', report]);
    expect(result.status, 'the gate accepted an unaccepted advisory').not.toBe(0);
    expect(result.output).toContain('9999');
    expect(result.output).toContain('deliberately-vulnerable-fixture');
    expect(result.output).toMatch(/unaccepted/iu);
  }, 120_000);

  it('SEC-217 every accepted advisory carries an id, a justification and a review date', () => {
    // The gate itself refuses a thin acceptance; this reads the register so a bad entry is
    // caught even when no advisory of that id is currently being reported.
    const register = JSON.parse(
      readFileSync(join(REPO_ROOT, 'docs/phase-4/accepted-advisories.json'), 'utf8'),
    ) as { accepted: { id?: string; justification?: string; reviewedAt?: string }[] };

    expect(Array.isArray(register.accepted)).toBe(true);
    for (const entry of register.accepted) {
      expect(typeof entry.id, 'an accepted advisory has no id').toBe('string');
      expect(
        (entry.justification ?? '').trim().length,
        `advisory ${String(entry.id)} has no real justification`,
      ).toBeGreaterThanOrEqual(20);
      expect(entry.reviewedAt, `advisory ${String(entry.id)} has no review date`).toMatch(
        /^\d{4}-\d{2}-\d{2}$/u,
      );
    }
  });
});

import { describe, expect, it } from 'vitest';
import { run } from '../repo/helpers';

/**
 * Object integrity (requirement 5.6): runs the real script against the local stack
 * (object storage at 127.0.0.1:59000). Exit 3 means BLOCKED and is reported as skipped with
 * its reason, never as a pass.
 */
describe('template object integrity (5.6)', () => {
  it('verify-object-integrity reports no mismatch or missing objects', (context) => {
    const result = run('node', ['infra/scripts/verify-object-integrity.mjs'], {
      timeoutMs: 120_000,
    });
    const output = `${result.stdout}${result.stderr}`;
    if (result.status === 3) {
      const reason = output.split('\n').find((line) => line.startsWith('BLOCKED')) ?? 'BLOCKED';
      context.skip(reason);
      return;
    }
    expect(output).toMatch(/objects checked: \d+/);
    expect(output).toMatch(/mismatch: 0/);
    expect(output).toMatch(/missing: 0/);
    expect(result.status).toBe(0);
  });
});

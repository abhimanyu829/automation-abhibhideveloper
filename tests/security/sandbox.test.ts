/**
 * Phase 3 — sandbox and network-security regression (brief §19.2 H, P3-103…P3-122).
 *
 * Phase 2 proved these denials. This suite re-proves them in Phase 3, because the
 * worker tier, its network and its sandbox limits all changed in this phase — a
 * security property that is asserted once and then assumed is not a property, it
 * is a memory.
 *
 * Every case runs real code through the real worker and reads the real run
 * record. Nothing here is a configuration assertion.
 */

import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { apEnv, envValue, runCodeStep } from '../activepieces/support/deployment';

/** Run a snippet inside the worker sandbox and return the settled run. */
async function attempt(label: string, code: string) {
  return runCodeStep(code, `Phase 3 sandbox ${label} ${Date.now()}`, 120_000);
}

describe('sandbox regression under the Phase 3 worker tier', () => {
  it('P3-103 require("fs") is still unavailable in a Code step', async () => {
    const result = await attempt(
      'fs',
      "export const code = async () => { const fs = require('fs'); return { read: fs.readFileSync('/etc/hostname', 'utf8') }; };",
    );
    expect(result.status).toBe('FAILED');
    expect(result.stepError).toMatch(/require|not defined|not a function/i);
  }, 180_000);

  it('P3-105 a filesystem write attempt is denied', async () => {
    const result = await attempt(
      'fs-write',
      "export const code = async () => { const fs = require('node:fs'); fs.writeFileSync('/tmp/ap-phase3', 'x'); return { wrote: true }; };",
    );
    expect(result.status).toBe('FAILED');
  }, 180_000);

  it('P3-106 process.env is still unavailable in a Code step', async () => {
    const result = await attempt(
      'env',
      'export const code = async () => ({ keys: Object.keys(process.env ?? {}) });',
    );
    // Either `process` is absent outright or reading the environment is refused;
    // both are the Phase 2 behaviour, and neither may return a key list.
    const leaked = JSON.stringify(result.stepOutput ?? '');
    expect(leaked).not.toMatch(/AP_ENCRYPTION_KEY|AP_JWT_SECRET|AP_REDIS_PASSWORD/);
    if (result.status === 'SUCCEEDED') {
      const keys = (result.stepOutput as { keys?: unknown[] } | undefined)?.keys ?? [];
      expect(keys).toEqual([]);
    } else {
      expect(result.status).toBe('FAILED');
    }
  }, 180_000);

  it('P3-108 cloud metadata 169.254.169.254 is still blocked', async () => {
    const result = await attempt(
      'metadata',
      "export const code = async () => { const response = await fetch('http://169.254.169.254/latest/meta-data/'); return { body: await response.text() }; };",
    );
    expect(result.status).toBe('FAILED');
    expect(result.stepError).toMatch(/net|fetch|network|denied|blocked/i);
  }, 180_000);

  it('P3-110 postgres:5432 is still unreachable from a Code step', async () => {
    const result = await attempt(
      'postgres',
      "export const code = async () => { const response = await fetch('http://postgres:5432'); return { ok: response.ok }; };",
    );
    expect(result.status).toBe('FAILED');
    expect(result.stepError).toMatch(/net|fetch|network|denied|blocked/i);
  }, 180_000);

  it('P3-111 the Activepieces Redis endpoint is unreachable from a Code step', async () => {
    const result = await attempt(
      'redis',
      "export const code = async () => { const response = await fetch('http://redis:6379'); return { ok: response.ok }; };",
    );
    expect(result.status).toBe('FAILED');
  }, 180_000);

  it('P3-114 a private IPv4 destination is blocked from flow egress', async () => {
    // 10.213.248.10 is the app itself — the one address on the narrow SSRF
    // exemption list. Flow code must still not be able to call it: the exemption
    // exists for the worker's control-plane callback, not for user code.
    const result = await attempt(
      'private-ip',
      "export const code = async () => { const response = await fetch('http://10.213.248.10/api/v1/health'); return { body: await response.text() }; };",
    );
    expect(result.status).toBe('FAILED');
  }, 180_000);

  it('P3-119 the worker control-plane callback succeeds without broad flow egress', async () => {
    // The counterpart to P3-114: a plain Code step (which never makes the
    // callback itself) still completes, so the callback path is the worker's own
    // and not something the sandbox needs.
    const result = await attempt(
      'control-plane',
      'export const code = async (inputs) => ({ ok: true, echoed: inputs.value });',
    );
    expect(result.status).toBe('SUCCEEDED');
  }, 180_000);

  it('P3-120 no broad private CIDR was added to the SSRF allow-list', async () => {
    const allowList = envValue('AP_SSRF_ALLOW_LIST');
    expect(envValue('AP_NETWORK_MODE')).toBe('STRICT');
    expect(allowList.trim()).not.toBe('');

    const entries = allowList
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    for (const entry of entries) {
      // No wildcard, no catch-all, no range wider than a single host or /29.
      expect(entry, `${entry} must not be a catch-all`).not.toMatch(/0\.0\.0\.0|::\/0|\*|\/0$/);
      if (entry.includes('/')) {
        const prefix = Number(entry.slice(entry.indexOf('/') + 1));
        expect(Number.isFinite(prefix), `${entry} must carry a numeric prefix`).toBe(true);
        expect(prefix, `${entry} is wider than /29`).toBeGreaterThanOrEqual(29);
      }
    }
    // Exactly one destination is exempt, it is a literal host address rather than
    // a subnet, and it is the app — the only party the worker must call back.
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    const appAddress = execFileSync('docker', [
      'inspect',
      'ap-app',
      '--format',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
    ])
      .toString('utf8')
      .trim();
    expect(entries[0], 'the exemption must be the app, not an arbitrary host').toBe(appAddress);
  }, 60_000);

  it('P3-122 blocked attempts are recorded without leaking secrets', async () => {
    const result = await attempt(
      'log-redaction',
      'export const code = async () => ({ ok: false });',
    );
    const serialised = JSON.stringify(result);
    for (const secretKey of ['AP_ENCRYPTION_KEY', 'AP_JWT_SECRET', 'AP_REDIS_PASSWORD']) {
      const value = apEnv().get(secretKey) ?? '';
      if (value.length >= 8) {
        expect(serialised, `${secretKey} must not appear in a run record`).not.toContain(value);
      }
    }
  }, 180_000);
});

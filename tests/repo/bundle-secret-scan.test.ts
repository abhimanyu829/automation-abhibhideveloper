import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from './helpers';

const script = 'scripts/security/bundle-secret-scan.mjs';
const roots: string[] = [];
const TOKEN = 'SENTINEL_RAZORPAY_KEY_SECRET_0123456789abcdef01234567';

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-scan-'));
  roots.push(dir);
  return dir;
}

function scan(dir: string) {
  return run('node', [script, '--scan-only', dir, '--sentinel', `RAZORPAY_KEY_SECRET=${TOKEN}`]);
}

afterAll(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

describe('bundle secret scan', () => {
  it('exits 1 and names the variable (never the value) when a sentinel is present', () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'static'));
    fs.writeFileSync(
      path.join(dir, 'static', 'chunk.bin'),
      Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from(TOKEN), Buffer.from([0])]),
    );
    const result = scan(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('RAZORPAY_KEY_SECRET: 1');
    expect(result.stdout + result.stderr).not.toContain(TOKEN);
  });

  it('exits 0 for a clean directory', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("hello");');
    const result = scan(dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RAZORPAY_KEY_SECRET: 0');
  });
});

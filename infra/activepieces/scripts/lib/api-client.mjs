/**
 * Minimal API client for the operational scripts.
 *
 * Deliberately separate from the test-support client: the scripts must be able to
 * run on a machine that has no checkout of the test suite, and importing test
 * helpers from infrastructure would invert the dependency.
 *
 * Secrets are read from the environment file and never printed.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INFRA_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const ENV_FILE = join(INFRA_DIR, '.env');

/** Read one value from the environment file. Never log the result. */
export function envValue(name, fallback = '') {
  if (!existsSync(ENV_FILE)) return fallback;
  for (const rawLine of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1);
  }
  return fallback;
}

const API_PORT = envValue('AP_PORT', '8080');
export const API_BASE = `http://127.0.0.1:${API_PORT}`;

export async function request(method, path, { token, body, timeoutMs = 30_000 } = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, text, body: parsed };
}

/** Sign in as the platform operator. Credentials come from the env file. */
export async function operatorToken() {
  const email = envValue('AP_OPERATOR_EMAIL');
  const password = envValue('AP_OPERATOR_PASSWORD');
  if (email === '' || password === '') {
    throw new Error('AP_OPERATOR_EMAIL / AP_OPERATOR_PASSWORD are not set in the environment file');
  }
  const response = await request('POST', '/api/v1/authentication/sign-in', {
    body: { email, password },
  });
  if (response.status !== 200) {
    throw new Error(`sign-in failed with HTTP ${response.status} (is the operator bootstrapped?)`);
  }
  return response.body.token;
}

/**
 * The project used for smoke checks. Prefers the dedicated validation project and
 * falls back to the operator's first project.
 */
export async function validationProjectId(token) {
  const response = await request('GET', '/api/v1/projects', { token });
  if (response.status !== 200) throw new Error(`GET /projects -> HTTP ${response.status}`);
  const projects = response.body.data ?? response.body;
  const list = Array.isArray(projects) ? projects : (projects.data ?? []);
  const preferred = list.find((project) => /validation/i.test(String(project.displayName)));
  return preferred?.id ?? list[0]?.id;
}

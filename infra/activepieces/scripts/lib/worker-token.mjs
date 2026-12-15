/**
 * Worker token minting for Activepieces 0.95.0.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * In 0.95.0 the worker process refuses to start without AP_WORKER_TOKEN
 * (packages/server/worker/src/lib/main.ts reads it with getOrThrow), and the app
 * verifies it with accessTokenManager.verifyPrincipal, i.e. a plain HS256
 * signature check against AP_JWT_SECRET.
 *
 * If AP_WORKER_TOKEN is absent the vendor's own docker-entrypoint.sh mints one
 * inside the container from AP_JWT_SECRET. That works, but it forces every
 * worker to hold the JWT *signing* secret — the same key that signs user
 * sessions. This module reproduces the vendor's derivation exactly, once, at
 * setup time, so the resulting pre-signed token can be handed to the worker and
 * the signing secret can stay in the app only (docs/phase-3 ADR-007).
 *
 * The claims below are copied from docker-entrypoint.sh in the pinned image:
 *
 *   jwt.sign({ id: crypto.randomUUID(), type: 'WORKER' }, process.env.AP_JWT_SECRET,
 *            { expiresIn: '100y', keyid: '1', algorithm: 'HS256', issuer: 'activepieces' })
 *
 * Nothing here invents a claim, a lifetime or an algorithm. If the pinned image
 * changes that derivation, this file is wrong and must change with it — which is
 * why validate-config.mjs verifies the signature and the claims on every run.
 */

import { createHmac, randomUUID } from 'node:crypto';

const ISSUER = 'activepieces';
const KEY_ID = '1';
const PRINCIPAL_TYPE = 'WORKER';
/** '100y' in jsonwebtoken is 100 years of 365 days. */
const EXPIRY_SECONDS = 100 * 365 * 24 * 60 * 60;

function base64url(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function sign(input, secret) {
  return createHmac('sha256', secret).update(input).digest('base64url');
}

/**
 * Mint a WORKER principal token, byte-compatible with the vendor entrypoint.
 *
 * @param {string} jwtSecret the AP_JWT_SECRET the app validates with
 * @param {number} [nowSeconds] injectable clock, for deterministic tests
 * @returns {string} the compact JWS
 */
export function mintWorkerToken(jwtSecret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof jwtSecret !== 'string' || jwtSecret.length === 0) {
    throw new Error('mintWorkerToken requires a non-empty AP_JWT_SECRET');
  }
  const header = { alg: 'HS256', typ: 'JWT', kid: KEY_ID };
  const payload = {
    id: randomUUID(),
    type: PRINCIPAL_TYPE,
    iss: ISSUER,
    iat: nowSeconds,
    exp: nowSeconds + EXPIRY_SECONDS,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  return `${signingInput}.${sign(signingInput, jwtSecret)}`;
}

function split(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  return parts;
}

/** Decode without verifying. Used for validation and assertions, never for trust. */
export function decodeWorkerToken(token) {
  const parts = split(token);
  if (parts === null) return null;
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
      payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
      signature: parts[2],
      signingInput: `${parts[0]}.${parts[1]}`,
    };
  } catch {
    return null;
  }
}

/**
 * Verify a worker token the way the app will: HS256 over the signing input, then
 * the claims the app cares about. Returns the problems found, empty when valid.
 */
export function verifyWorkerToken(token, jwtSecret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const problems = [];
  const decoded = decodeWorkerToken(token);
  if (decoded === null) return ['AP_WORKER_TOKEN is not a three-part JWT'];

  const { header, payload, signature, signingInput } = decoded;
  if (header.alg !== 'HS256') problems.push(`AP_WORKER_TOKEN alg is ${header.alg}, expected HS256`);
  if (header.kid !== KEY_ID)
    problems.push(`AP_WORKER_TOKEN kid is ${header.kid}, expected ${KEY_ID}`);
  if (payload.type !== PRINCIPAL_TYPE) {
    problems.push(`AP_WORKER_TOKEN type is ${payload.type}, expected ${PRINCIPAL_TYPE}`);
  }
  if (payload.iss !== ISSUER)
    problems.push(`AP_WORKER_TOKEN issuer is ${payload.iss}, expected ${ISSUER}`);
  if (typeof payload.exp !== 'number') problems.push('AP_WORKER_TOKEN has no numeric exp');
  else if (payload.exp <= nowSeconds) problems.push('AP_WORKER_TOKEN has expired');

  // The one check that stops a stale token after a secret rotation from
  // surfacing as a worker that mysteriously never authenticates.
  const expected = sign(signingInput, jwtSecret);
  if (expected !== signature) {
    problems.push(
      'AP_WORKER_TOKEN is not signed by the current AP_JWT_SECRET - re-run "pnpm ap:worker-token"',
    );
  }
  return problems;
}

export const WORKER_TOKEN_ISSUER = ISSUER;
export const WORKER_TOKEN_PRINCIPAL_TYPE = PRINCIPAL_TYPE;

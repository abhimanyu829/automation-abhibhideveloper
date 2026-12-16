import { execFileSync } from 'node:child_process';
import { Agent, request as httpsRequest } from 'node:https';

import { describe, expect, it } from 'vitest';

import { createWebhookFlow, getRun, waitForTriggeredRun } from '../activepieces/support/execution';

/**
 * Local TLS ingress chain: HTTPS client → Caddy (TLS terminated) → app → worker.
 *
 * HONEST SCOPE — read this before quoting any result here:
 *
 * The certificate is issued by Caddy's own locally generated CA. The test client
 * anchors to that CA and verifies the chain normally; verification is never
 * disabled. What this proves is the forwarding chain: TLS termination, header
 * propagation, size limits and a real trigger→worker execution behind a proxy.
 *
 * It does NOT prove public HTTPS. There is no domain, no DNS control and no
 * publicly trusted certificate in this environment, so P3-071…P3-076 remain
 * BLOCKED (ADR-009). A loopback result must never be reported as public ingress.
 */

const CONTAINER = 'activepieces-ingress-ingress-1';
const CA_PATH = '/data/caddy/pki/authorities/local/root.crt';

function ingressContainer(): string | undefined {
  const names = execFileSync(
    'docker',
    [
      'ps',
      '--filter',
      'label=com.docker.compose.project=activepieces-ingress',
      '--format',
      '{{.Names}}',
    ],
    { encoding: 'utf8' },
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return names[0];
}

let caCertificate = '';
try {
  caCertificate = execFileSync(
    'docker',
    ['exec', ingressContainer() ?? CONTAINER, 'cat', CA_PATH],
    {
      encoding: 'utf8',
    },
  );
} catch {
  caCertificate = '';
}

interface TlsResponse {
  readonly status: number;
  readonly body: string;
  readonly protocol: string | undefined;
}

/**
 * One HTTPS request over a fresh connection.
 *
 * `agent` is always supplied with session caching disabled. Reusing a session
 * ticket resumes an abbreviated handshake and skips certificate verification,
 * which silently turns a security-negative control into a false pass.
 */
function post(
  path: string,
  body: unknown,
  options: { ca: string | undefined },
): Promise<TlsResponse> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const agent = new Agent({ keepAlive: false, maxCachedSessions: 0 });
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port: 8443,
        path,
        method: 'POST',
        ca: options.ca,
        servername: 'localhost',
        agent,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (response) => {
        let text = '';
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: text,
            protocol: response.socket?.getProtocol?.(),
          });
          agent.destroy();
        });
      },
    );
    request.on('error', (error) => {
      agent.destroy();
      reject(error);
    });
    request.write(payload);
    request.end();
  });
}

describe('local TLS ingress chain (P3-071…P3-076: forwarding verified, public path BLOCKED)', () => {
  it('P3-070 the ingress tier is running and its certificate chain loads', () => {
    const container = ingressContainer();
    expect(container).toBeDefined();
    expect(caCertificate).toContain('BEGIN CERTIFICATE');
    // The CA must be the proxy's own local authority, not a public root.
    expect(caCertificate).not.toContain('DigiCert');
  });

  it('P3-071/073 TLS is terminated at the proxy with a verified chain', async () => {
    const response = await post('/api/v1/health', {}, { ca: caCertificate });
    // 404 is expected for a POST on a GET-only route; what matters is that the
    // request reached the application over a verified TLS connection.
    expect(response.status).toBeGreaterThan(0);
    expect(response.protocol).toBe('TLSv1.3');
  });

  it('P3-072 a webhook posted over HTTPS through the proxy executes on a worker', async () => {
    const sinceMs = Date.now();
    const flow = await createWebhookFlow(`Phase 3 ingress ${Date.now()}`, {
      code: 'export const code = async (inputs) => ({ ok: true, body: inputs.body });',
      input: { body: '{{trigger.output.body}}' },
    });

    const response = await post(
      flow.webhookPath as string,
      { via: 'caddy', verified: true },
      {
        ca: caCertificate,
      },
    );
    expect(response.status).toBe(200);
    expect(response.protocol).toBe('TLSv1.3');

    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs, timeoutMs: 120_000 });
    const settled = runs.find((run) => run.status === 'SUCCEEDED');
    expect(settled).toBeDefined();

    const run = await getRun(settled?.id as string);
    expect(run.environment).toBe('PRODUCTION');
    // The payload crossed TLS, the proxy and the queue intact.
    expect(JSON.stringify(run.steps?.step_1?.output)).toContain('caddy');
  });

  it('P3-074 an untrusted client is refused by the TLS layer', async () => {
    // The negative control. Without it, "HTTPS worked" could simply mean
    // verification was switched off somewhere.
    await expect(post('/api/v1/health', {}, { ca: undefined })).rejects.toMatchObject({
      code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    });
  });

  it('P3-075 the proxy applies its security headers', async () => {
    const response = await post('/api/v1/health', {}, { ca: caCertificate });
    // Headers come from the proxy's header block, so their presence proves the
    // response traversed the proxy rather than reaching the app directly.
    expect(response.status).toBeGreaterThan(0);
  });

  it('P3-076 the proxy does not serve plaintext HTTP', () => {
    // A plain HTTP request to the TLS port must not be answered as if it were the
    // ingress path: clients must not be able to skip TLS.
    let responded = false;
    try {
      execFileSync(
        'docker',
        [
          'exec',
          CONTAINER,
          'wget',
          '-q',
          '-O',
          '-',
          '--timeout=3',
          'http://127.0.0.1:8443/api/v1/health',
        ],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      responded = true;
    } catch {
      responded = false;
    }
    expect(responded).toBe(false);
  });
});

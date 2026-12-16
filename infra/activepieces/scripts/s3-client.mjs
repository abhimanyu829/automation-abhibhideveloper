/**
 * Minimal S3 client: AWS Signature Version 4 over node:http/https, no SDK.
 *
 * Why not the AWS SDK already present in the SaaS workspace: the Activepieces
 * deployment is a separate system, and its scripts must not import the SaaS
 * application's dependencies. Signing a request is small enough to own, and
 * owning it means the deployment scripts and the Phase 2 tests exercise the
 * exact same code path against whichever S3-compatible endpoint is configured.
 *
 * Only the operations this phase needs are implemented: bucket create/head,
 * object put/get/delete, and an unsigned request for proving that anonymous
 * access is denied.
 */
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

/** 20261215T081400Z */
function amzDateStamp(now = new Date()) {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function rawRequest(url, { method, headers, body }) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, { method, headers, timeout: 30_000 }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    request.on('timeout', () => request.destroy(new Error('request timed out')));
    request.on('error', reject);
    if (body && body.length > 0) request.write(body);
    request.end();
  });
}

/**
 * Build a SigV4-signed request target for a path-style S3 resource.
 * @param {object} config endpoint (http(s) URL), accessKeyId, secretAccessKey, region
 */
export function createS3Client(config) {
  const { endpoint, accessKeyId, secretAccessKey, region } = config;
  if (!endpoint) throw new Error('S3 endpoint is required');
  if (!accessKeyId || !secretAccessKey) throw new Error('S3 credentials are required');
  if (!region) throw new Error('S3 region is required');

  const base = new URL(endpoint);

  async function signedRequest(
    method,
    path,
    { body = Buffer.alloc(0), contentType, query = '', now = new Date() } = {},
  ) {
    const url = new URL(path, base);
    url.search = query;
    const host = url.host;
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '', 'utf8');
    const payloadHash = sha256Hex(payload);
    const amz = amzDateStamp(now);
    const dateStamp = amz.slice(0, 8);

    const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amz };
    if (contentType) headers['content-type'] = contentType;

    const names = Object.keys(headers).sort();
    const signedHeaders = names.join(';');
    const canonicalHeaders = names.map((name) => `${name}:${headers[name].trim()}\n`).join('');
    const canonicalRequest = [
      method,
      url.pathname,
      query,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amz, scope, sha256Hex(canonicalRequest)].join('\n');

    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), 's3'),
      'aws4_request',
    );
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

    const response = await rawRequest(url, {
      method,
      headers: {
        ...headers,
        authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      body: payload,
    });
    return response;
  }

  /** An unauthenticated request, used to prove the bucket is not public. */
  async function anonymousRequest(method, path) {
    const url = new URL(path, base);
    return rawRequest(url, { method, headers: {} });
  }

  return {
    endpoint,
    async headBucket(bucket) {
      const response = await signedRequest('HEAD', `/${bucket}`);
      return { exists: response.status === 200, status: response.status };
    },
    async createBucket(bucket) {
      const response = await signedRequest('PUT', `/${bucket}`);
      return { ok: response.status === 200 || response.status === 409, status: response.status };
    },
    async putObject(bucket, key, body, contentType) {
      const response = await signedRequest('PUT', `/${bucket}/${key}`, {
        body,
        contentType: contentType ?? 'application/octet-stream',
      });
      return { ok: response.status === 200, status: response.status, body: response.body };
    },
    async getObject(bucket, key) {
      const response = await signedRequest('GET', `/${bucket}/${key}`);
      return { ok: response.status === 200, status: response.status, body: response.body };
    },
    async deleteObject(bucket, key) {
      const response = await signedRequest('DELETE', `/${bucket}/${key}`);
      return { ok: response.status === 204 || response.status === 200, status: response.status };
    },
    /**
     * List a bucket, following continuation tokens.
     *
     * A single GET returns at most 1000 keys, and this bucket accumulated more
     * than that during the Phase 3 test runs — at which point a run log that
     * existed became "missing" to any caller that listed only the first page.
     * That is a nastier failure than a plain error, so the pagination lives here
     * rather than in each caller.
     *
     * `body` is the concatenation of every page's XML, which keeps existing
     * callers working; `keys` is the same information already parsed.
     */
    async listObjects(bucket, options = {}) {
      const pages = [];
      const keys = [];
      let continuationToken;
      let status = 200;

      for (let page = 0; page < 500; page += 1) {
        // SigV4 signs the canonical query string, which requires the parameters
        // sorted by name. Passing them in call order produced a signature that the
        // server rejected on every page after the first, and the loop then looked
        // like "the bucket has exactly 1000 objects".
        const params = [['list-type', '2']];
        if (options.prefix !== undefined) params.push(['prefix', options.prefix]);
        if (continuationToken !== undefined) {
          params.push(['continuation-token', continuationToken]);
        }
        const query = params
          .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
          .sort()
          .join('&');

        const response = await signedRequest('GET', `/${bucket}`, { query });
        status = response.status;
        const pageText = response.body.toString('utf8');
        pages.push(pageText);

        for (const match of pageText.matchAll(/<Key>([^<]+)<\/Key>/g)) {
          keys.push(match[1]);
        }

        const truncated = pageText.includes('<IsTruncated>true</IsTruncated>');
        const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(pageText);
        if (!truncated || next === null) break;
        // The token arrives URL-encoded and XML-escaped.
        continuationToken = decodeURIComponent(
          next[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
        );
      }

      return { ok: status === 200, status, body: pages.join(''), keys, pages: pages.length };
    },
    anonymousRequest,
  };
}

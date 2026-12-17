import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { AuthModule } from '../../src/auth/auth.module';
import { CacheService } from '../../src/cache/cache.service';
import type { AppConfig } from '../../src/config/parse-env';
import { DatabaseService } from '../../src/database/database.service';
import { withTransaction, type RequestScope } from '../../src/database/transaction';
import type { LogCapture } from './log-capture';
import { startTestApplication, type TestApplication } from './test-app';

/**
 * Harness for the identity endpoints.
 *
 * It boots the real application (`createApplication`) with `AuthModule` mounted on the
 * standard root module, so guards, the global prefix, the exception filter, the security
 * headers and the cookie policy are exactly the production ones. The only deliberate
 * differences are the capture directory for outgoing mail, which is a temp directory per
 * test file so an assertion cannot read another run's message.
 *
 * Why the module is mounted here rather than in `AppModule`: the identity module is wired
 * into the application by the release that ships it, and these tests must not depend on that
 * edit landing first. See `CreateApplicationOptions.extraModules`.
 */

/** Route prefix of the auth controller. */
export const AUTH_PREFIX = '/api/v1/auth';

/** A password that passes the contract's length rule. */
export const TEST_PASSWORD = 'correct horse battery staple';

/** A minimal view of an HTTP response: status, headers and parsed body. */
export interface HttpResult<Body = Record<string, unknown>> {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Body;
}

/** Reads the machine-readable error code out of an error envelope. */
export function errorCode(body: Record<string, unknown>): string | undefined {
  const error = body['error'];
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** Reads the human message out of an error envelope. */
export function errorMessage(body: Record<string, unknown>): string | undefined {
  const error = body['error'];
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' ? message : undefined;
}

/** Narrows an unknown body field to an object. */
export function objectField(
  body: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = body[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Narrows an unknown body field to a string. */
export function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' ? value : undefined;
}

function headerList(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string[] {
  const value = headers[name];
  if (typeof value === 'string') {
    return [value];
  }
  return Array.isArray(value) ? value : [];
}

/** The `Set-Cookie` lines of a response. */
export function setCookies(result: HttpResult): string[] {
  return headerList(result.headers, 'set-cookie');
}

/**
 * A browser-like client with its own cookie jar.
 *
 * Cookies are handled by hand rather than by supertest's agent because these tests need to
 * replay an *old* cookie (rotation, logout, fixation) and to inspect the attributes of each
 * `Set-Cookie` line, which an agent hides.
 */
export class AuthClient {
  private readonly jar = new Map<string, string>();

  constructor(private readonly harness: AuthHarness) {}

  /** The cookies this client currently holds. */
  snapshot(): Map<string, string> {
    return new Map(this.jar);
  }

  /** Replaces the jar with a previous snapshot, to replay a cookie the server has moved on from. */
  restore(snapshot: Map<string, string>): void {
    this.jar.clear();
    for (const [name, value] of snapshot) {
      this.jar.set(name, value);
    }
  }

  /** Drops every cookie, as a fresh browser profile would. */
  forget(): void {
    this.jar.clear();
  }

  /** The value of one cookie, for assertions that never print the session secret. */
  cookie(name: string): string | undefined {
    return this.jar.get(name);
  }

  async get(path: string): Promise<HttpResult> {
    return await this.send('get', path, undefined);
  }

  async post(path: string, body?: unknown): Promise<HttpResult> {
    return await this.send('post', path, body ?? {});
  }

  async del(path: string): Promise<HttpResult> {
    return await this.send('delete', path, undefined);
  }

  private cookieHeader(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  /** The CSRF cookie value, echoed as the double-submit header. */
  private csrfHeader(): string {
    return this.jar.get(this.harness.config.auth.csrfCookieName) ?? '';
  }

  private async send(
    method: 'get' | 'post' | 'delete',
    path: string,
    body: unknown,
  ): Promise<HttpResult> {
    const url = `${AUTH_PREFIX}${path}`;
    const base = this.harness.http();
    let pending = base[method](url);
    // The origin check runs on every state-changing request, including the ones that skip
    // the CSRF token comparison, so it is always sent.
    pending = pending.set('origin', this.harness.origin);
    if (this.jar.size > 0) {
      pending = pending.set('cookie', this.cookieHeader());
    }
    const csrf = this.csrfHeader();
    if (csrf !== '') {
      pending = pending.set('x-csrf-token', csrf);
    }
    if (body !== undefined) {
      pending = pending.send(body as object);
    }

    const response = await pending;
    this.absorb(response.headers as Record<string, string | string[] | undefined>);
    return {
      status: response.status,
      headers: response.headers as Record<string, string | string[] | undefined>,
      body: (response.body ?? {}) as Record<string, unknown>,
    };
  }

  /** Applies a response's `Set-Cookie` lines to the jar, honouring removals. */
  private absorb(headers: Record<string, string | string[] | undefined>): void {
    for (const line of headerList(headers, 'set-cookie')) {
      const [pair] = line.split(';');
      if (pair === undefined) {
        continue;
      }
      const separator = pair.indexOf('=');
      if (separator === -1) {
        continue;
      }
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const expired = /max-age=0\b/iu.test(line);
      if (expired || value === '') {
        this.jar.delete(name);
      } else {
        this.jar.set(name, value);
      }
    }
  }
}

/**
 * The caller's account id, read from `/auth/me`.
 *
 * The id is needed by tests that must reach into the database for a row this account owns.
 */
export async function currentUserId(client: AuthClient): Promise<string> {
  const me = await client.get('/me');
  if (me.status !== 200) {
    throw new Error(`/auth/me answered ${me.status} when an authenticated caller was expected`);
  }
  const user = objectField(me.body, 'user');
  const id = user === undefined ? undefined : stringField(user, 'id');
  if (id === undefined) {
    throw new Error('/auth/me returned no user id');
  }
  return id;
}

export interface AuthHarness {
  readonly app: INestApplication;
  readonly config: AppConfig;
  /** Everything the application logged during this run. */
  readonly logs: LogCapture;
  /** The origin every request is sent from; must be allowlisted for the CSRF check. */
  readonly origin: string;
  /** A fresh client with its own cookie jar. */
  client(): AuthClient;
  /** A unique address for this run, so rate-limit buckets never carry over between runs. */
  email(label: string): string;
  /** The newest captured message addressed to `recipient`. */
  capturedMessage(recipient: string): string;
  /** The one-time token from the newest captured message for `recipient`. */
  capturedToken(recipient: string): string;
  /** Every captured message addressed to `recipient`, newest first. */
  capturedMessages(recipient: string): string[];
  http(): ReturnType<TestApplication['http']>;
  /** Runs a statement as the application role, optionally inside a request scope. */
  sql<Row extends Record<string, unknown>>(
    statement: string,
    params?: readonly unknown[],
    scope?: RequestScope | null,
  ): Promise<Row[]>;
  close(): Promise<void>;
}

const TOKEN_PATTERN = /[?&]token=([A-Za-z0-9_-]{20,})/u;

/**
 * Boots the application for identity tests.
 *
 * One harness per test file: the app is expensive and the capture directory must be private
 * to the file so a token lookup cannot pick up another suite's message.
 */
export async function createAuthHarness(
  overrides: Readonly<Record<string, string | undefined>> = {},
): Promise<AuthHarness> {
  const mailDir = mkdtempSync(join(tmpdir(), 'saas-auth-mail-'));
  const application = await startTestApplication(
    { MAIL_CAPTURE_DIR: mailDir, ...overrides },
    { extraModules: [AuthModule] },
  );
  // Redis commands fail fast when the client is not ready; waiting here turns a cold
  // connection into a slower first request rather than a spurious rate-limit refusal.
  await application.app.get(CacheService).ready();

  const runId = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
  const database = application.app.get(DatabaseService);
  const allowedOrigin = application.config.api.allowedOrigins[0];
  if (allowedOrigin === undefined) {
    throw new Error('the test configuration has no allowlisted origin');
  }

  const messagesFor = (recipient: string): string[] => {
    const wanted = `To: ${recipient}`;
    const files = readdirSync(mailDir).sort().reverse();
    const found: string[] = [];
    for (const file of files) {
      const content = readFileSync(join(mailDir, file), 'utf8');
      if (content.includes(wanted)) {
        found.push(content);
      }
    }
    return found;
  };

  const harness: AuthHarness = {
    app: application.app,
    config: application.config,
    logs: application.logs,
    origin: allowedOrigin,
    client: () => new AuthClient(harness),
    email: (label) => `${label}.${runId}@example.test`,
    capturedMessages: messagesFor,
    capturedMessage: (recipient) => {
      const [newest] = messagesFor(recipient);
      if (newest === undefined) {
        throw new Error(`no captured mail for ${recipient}`);
      }
      return newest;
    },
    capturedToken: (recipient) => {
      const [newest] = messagesFor(recipient);
      const match = newest === undefined ? null : TOKEN_PATTERN.exec(newest);
      const token = match?.[1];
      if (token === undefined) {
        throw new Error(`no one-time token in the captured mail for ${recipient}`);
      }
      return token;
    },
    http: application.http,
    sql: async <Row extends Record<string, unknown>>(
      statement: string,
      params: readonly unknown[] = [],
      scope: RequestScope | null = null,
    ): Promise<Row[]> => {
      const client = await database.connect();
      try {
        return await withTransaction(client, scope, async (tx) => {
          const result = await tx.query<Row>(statement, [...params]);
          return result.rows;
        });
      } finally {
        client.release();
      }
    },
    close: async () => {
      await application.close();
      rmSync(mailDir, { recursive: true, force: true });
    },
  };

  return harness;
}

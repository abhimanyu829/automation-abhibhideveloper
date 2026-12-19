import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlertService, type AlertInput } from '../../src/observability/alert.service';
import { createLogger } from '../../src/common/logging/create-logger';
import { REDACT_PATHS } from '../../src/common/logging/redaction';
import { ConfigurationError, parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { envWith } from '../helpers/config-fixture';
import { captureLogs, type LogCapture } from '../helpers/log-capture';

const WEBHOOK = 'https://hooks.example.com/services/T000/B000/very-secret-path';
const RUNS = { numRuns: 100 };

function build(
  envOverrides: Record<string, string | undefined>,
  options: ConstructorParameters<typeof AlertService>[2],
): { service: AlertService; logs: LogCapture; config: AppConfig } {
  const config = parseEnvironment(envWith(envOverrides));
  const logs = captureLogs();
  const logger = createLogger({ config, destination: logs.destination, pretty: false });
  return { service: new AlertService(config, logger, options), logs, config };
}

const okResponse = (): Response => new Response(null, { status: 200 });

const alertInput = (overrides: Partial<AlertInput> = {}): AlertInput => ({
  code: 'DEPENDENCY_DOWN',
  severity: 'critical',
  component: 'redis',
  correlationId: 'req-1',
  ...overrides,
});

describe('alert service', () => {
  it('Property 1: Alert payload is allow-listed', async () => {
    // **Validates: Requirements 2.1**
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(
          fc.constantFrom(
            'password',
            'token',
            'apiKey',
            'secret',
            'authorization',
            'webhookUrl',
            'extra1',
            'extra2',
          ),
          fc.stringMatching(/^[A-Za-z0-9]{12,24}$/).map((v) => `LEAK${v}`),
          { minKeys: 1 },
        ),
        fc.constantFrom('warning', 'critical') as fc.Arbitrary<'warning' | 'critical'>,
        async (extras, severity) => {
          const bodies: string[] = [];
          const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
            bodies.push(String(init?.body));
            return okResponse();
          }) as typeof fetch;
          const { service, config } = build({ ALERT_WEBHOOK_URL: WEBHOOK }, { fetchImpl });
          const status = await service.raise({
            ...alertInput({ severity }),
            ...extras,
          } as AlertInput);
          expect(status).toBe('delivered');
          expect(bodies).toHaveLength(1);
          const body = bodies[0] as string;
          const parsed = JSON.parse(body) as Record<string, unknown>;
          expect(Object.keys(parsed).sort()).toEqual(
            ['code', 'component', 'correlationId', 'environment', 'severity', 'timestamp'].sort(),
          );
          expect(parsed.environment).toBe(config.environment);
          for (const value of Object.values(extras)) {
            expect(body).not.toContain(value);
          }
        },
      ),
      RUNS,
    );
  });

  it('Property 2: Cooldown suppresses repeats', async () => {
    // **Validates: Requirements 2.3**
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 10, max: 600 }),
        fc.array(fc.integer({ min: 0, max: 5000 }), { minLength: 1, maxLength: 30 }),
        fc.array(fc.boolean(), { minLength: 30, maxLength: 30 }),
        async (cooldownSeconds, gaps, failures) => {
          let clock = 0;
          const sentAt: number[] = [];
          let call = 0;
          const fetchImpl = (async () => {
            sentAt.push(clock);
            const fail = failures[call++ % failures.length] === true;
            if (fail) {
              throw new Error('boom');
            }
            return okResponse();
          }) as typeof fetch;
          const { service } = build(
            { ALERT_WEBHOOK_URL: WEBHOOK, ALERT_COOLDOWN_SECONDS: String(cooldownSeconds) },
            { now: () => clock, fetchImpl },
          );
          for (const gap of gaps) {
            clock += gap * 1000;
            await service.raise(alertInput());
          }
          const windowMs = cooldownSeconds * 1000;
          // Cooldown starts at each attempt (even failed ones), so sends are at least a window apart:
          // any window of cooldown length contains at most one send.
          for (let i = 1; i < sentAt.length; i += 1) {
            expect((sentAt[i] ?? 0) - (sentAt[i - 1] ?? 0)).toBeGreaterThanOrEqual(windowMs);
          }
          expect(sentAt.length).toBeGreaterThanOrEqual(1);
        },
      ),
      RUNS,
    );
  });

  it('Property 3: Redaction removes secrets', async () => {
    // **Validates: Requirements 4.1, 4.2**
    const plainKeys = REDACT_PATHS.filter((path) => /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(path));
    const nestedKeys = REDACT_PATHS.filter((path) =>
      /^\*\.[A-Za-z_][A-Za-z0-9_]*$/u.test(path),
    ).map((path) => path.slice(2));
    expect(plainKeys.length).toBeGreaterThan(10);
    expect(nestedKeys.length).toBeGreaterThan(5);
    const secret = fc.stringMatching(/^[A-Za-z0-9]{12,32}$/).map((value) => `SECRETVALUE${value}`);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...plainKeys),
        fc.constantFrom(...nestedKeys),
        secret,
        secret,
        async (topKey, nestedKey, topSecret, nestedSecret) => {
          const logs = captureLogs();
          const config = parseEnvironment(envWith({}));
          const logger = createLogger({ config, destination: logs.destination, pretty: false });
          logger.info({ [topKey]: topSecret, wrapper: { [nestedKey]: nestedSecret } }, 'event');
          const text = logs.text();
          expect(text).toContain('event');
          expect(text).not.toContain(topSecret);
          expect(text).not.toContain(nestedSecret);
        },
      ),
      RUNS,
    );
  });

  it('returns unconfigured and logs ALERT_DESTINATION_UNCONFIGURED without sending, ignoring cooldown', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return okResponse();
    }) as typeof fetch;
    const { service, logs } = build({ ALERT_WEBHOOK_URL: undefined }, { now: () => 0, fetchImpl });
    expect(service.configured).toBe(false);
    expect(await service.raise(alertInput())).toBe('unconfigured');
    expect(await service.raise(alertInput())).toBe('unconfigured');
    expect(calls).toBe(0);
    const matches = logs
      .lines()
      .filter((line) => JSON.stringify(line).includes('ALERT_DESTINATION_UNCONFIGURED'));
    expect(matches).toHaveLength(2);
  });

  it('returns failed without throwing and without the URL in logs when delivery errors', async () => {
    const fetchImpl = (async (url: string) => {
      throw new TypeError(`fetch failed for ${url}`);
    }) as unknown as typeof fetch;
    const { service, logs } = build({ ALERT_WEBHOOK_URL: WEBHOOK }, { fetchImpl });
    await expect(service.raise(alertInput())).resolves.toBe('failed');
    expect(logs.text()).not.toContain('very-secret-path');
    expect(logs.text()).not.toContain('hooks.example.com');
  });

  it('returns failed on a non-2xx response without the URL in logs', async () => {
    const fetchImpl = (async () => new Response(null, { status: 500 })) as typeof fetch;
    const { service, logs } = build({ ALERT_WEBHOOK_URL: WEBHOOK }, { fetchImpl });
    await expect(service.raise(alertInput())).resolves.toBe('failed');
    expect(logs.text()).not.toContain('very-secret-path');
  });

  it('returns failed when delivery times out', async () => {
    const fetchImpl = ((url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error(`timed out calling ${url}`), { name: 'TimeoutError' }));
        });
      })) as unknown as typeof fetch;
    const { service, logs } = build({ ALERT_WEBHOOK_URL: WEBHOOK }, { fetchImpl });
    await expect(service.raise(alertInput())).resolves.toBe('failed');
    expect(logs.text()).not.toContain('very-secret-path');
  }, 15_000);

  describe('ALERT_WEBHOOK_URL validation', () => {
    const cases: readonly [string, string][] = [
      ['invalid URL', 'not a url'],
      ['non-https scheme', 'http://hooks.example.com/secret-path-aaa'],
      ['embedded userinfo', 'https://user:pw-secret-bbb@hooks.example.com/hook'],
    ];
    for (const [label, value] of cases) {
      it(`rejects ${label}, naming the variable and not the value`, () => {
        let message = '';
        try {
          parseEnvironment(envWith({ ALERT_WEBHOOK_URL: value }));
        } catch (error) {
          expect(error).toBeInstanceOf(ConfigurationError);
          message = (error as Error).message;
        }
        expect(message).toContain('ALERT_WEBHOOK_URL');
        expect(message).not.toContain(value);
        expect(message).not.toContain('secret');
      });
    }
  });
});

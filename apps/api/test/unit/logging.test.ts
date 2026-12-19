import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/common/logging/create-logger';
import { runWithRequestContext } from '../../src/common/logging/request-context';
import { REDACTION_CENSOR } from '../../src/common/logging/redaction';
import { NestPinoLogger } from '../../src/common/logging/nest-logger';
import { captureLogs } from '../helpers/log-capture';

const LOGGING_CONFIG = {
  serviceName: 'saas-api',
  version: '0.1.0',
  environment: 'test' as const,
  logLevel: 'info' as const,
};

function makeLogger() {
  const capture = captureLogs();
  const logger = createLogger({
    config: LOGGING_CONFIG,
    destination: capture.destination,
    pretty: false,
  });
  return { logger, capture };
}

describe('structured logging (P1-OBS)', () => {
  it('P1-OBS-012 emits one JSON object per line with service metadata', () => {
    const { logger, capture } = makeLogger();

    logger.info({ operation: 'unit-test' }, 'hello');

    const lines = capture.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['msg']).toBe('hello');
    expect(lines[0]?.['service']).toBe('saas-api');
    expect(lines[0]?.['version']).toBe('0.1.0');
    expect(lines[0]?.['level']).toBe('info');
    expect(lines[0]?.['operation']).toBe('unit-test');
    expect(typeof lines[0]?.['time']).toBe('string');
  });

  it('P1-OBS-013 redacts credential fields wherever they appear', () => {
    const { logger, capture } = makeLogger();

    logger.info(
      {
        password: 'hunter2',
        apiKey: 'key-123',
        authorization: 'Bearer abc',
        storage: { secretAccessKey: 'secret-value' },
        safe: 'visible',
      },
      'credentials',
    );

    const line = capture.lines()[0] ?? {};
    expect(line['password']).toBe(REDACTION_CENSOR);
    expect(line['apiKey']).toBe(REDACTION_CENSOR);
    expect(line['authorization']).toBe(REDACTION_CENSOR);
    expect((line['storage'] as Record<string, unknown>)['secretAccessKey']).toBe(REDACTION_CENSOR);
    expect(line['safe']).toBe('visible');
  });

  it('P1-OBS-014 redacts connection URLs that embed credentials', () => {
    const { logger, capture } = makeLogger();

    logger.info(
      { databaseUrl: 'postgres://user:password@host:5432/db', redisUrl: 'redis://:pw@host:6379' },
      'urls',
    );

    const line = capture.lines()[0] ?? {};
    expect(line['databaseUrl']).toBe(REDACTION_CENSOR);
    expect(line['redisUrl']).toBe(REDACTION_CENSOR);
    expect(capture.text()).not.toContain('password@host');
  });

  it('redacts gateway, webhook, and alerting secrets at top level, nested, and in headers', () => {
    const { logger, capture } = makeLogger();

    logger.info(
      {
        webhookSecret: 'whsec-1',
        gatewayMasterKey: 'mk-1',
        req: { headers: { 'x-razorpay-signature': 'sig-1' } },
        request: { headers: { 'x-razorpay-signature': 'sig-2' } },
        razorpay: { keyId: 'rzp_id', keySecret: 'rzp-secret-1', webhookUrl: 'https://hooks/x' },
        alerts: { alertWebhookUrl: 'https://hooks/y', credentialRef: 'cred-1' },
        safe: 'visible',
      },
      'gateway',
    );

    const text = capture.text();
    for (const leaked of [
      'whsec-1',
      'mk-1',
      'sig-1',
      'sig-2',
      'rzp_id',
      'rzp-secret-1',
      'hooks/x',
      'hooks/y',
      'cred-1',
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(capture.lines()[0]?.['safe']).toBe('visible');
  });

  it('P1-OBS-015 attaches the active request id to every line', () => {
    const { logger, capture } = makeLogger();

    runWithRequestContext({ requestId: 'trace-abcdefg' }, () => {
      logger.info('inside request');
    });
    logger.info('outside request');

    const lines = capture.lines();
    expect(lines[0]?.['requestId']).toBe('trace-abcdefg');
    expect(lines[1]?.['requestId']).toBeUndefined();
  });

  it('P1-OBS-016 respects the configured level', () => {
    const capture = captureLogs();
    const logger = createLogger({
      config: { ...LOGGING_CONFIG, logLevel: 'warn' },
      destination: capture.destination,
      pretty: false,
    });

    logger.info('dropped');
    logger.warn('kept');

    const lines = capture.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['msg']).toBe('kept');
  });
});

describe('Nest logger bridge (P1-OBS)', () => {
  it('P1-OBS-017 forwards framework messages into the structured logger', () => {
    const { logger, capture } = makeLogger();

    new NestPinoLogger(logger).log('Mapped {/api/v1/health/live, GET} route');

    const line = capture.lines()[0] ?? {};
    expect(line['msg']).toBe('Mapped {/api/v1/health/live, GET} route');
  });

  it('P1-OBS-018 serializes non-string messages instead of discarding them', () => {
    const { logger, capture } = makeLogger();
    const bridge = new NestPinoLogger(logger);

    bridge.log({ custom: 'value' });
    bridge.error(new Error('driver exploded'));

    const lines = capture.lines();
    expect(lines[0]?.['msg']).toBe('{"custom":"value"}');
    expect(lines[1]?.['msg']).toBe('Error: driver exploded');
    expect(lines[1]?.['level']).toBe('error');
  });

  it('P1-OBS-019 bounds the size of a serialized message', () => {
    const { logger, capture } = makeLogger();

    new NestPinoLogger(logger).log('x'.repeat(5000));

    const message = String(capture.lines()[0]?.['msg'] ?? '');
    expect(message.length).toBeLessThanOrEqual(2001);
    expect(message.endsWith('…')).toBe(true);
  });
});

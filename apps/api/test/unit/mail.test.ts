import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { Logger } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { LoggingModule } from '../../src/common/logging/logging.module';
import { PlatformConfigModule } from '../../src/config/config.module';
import { parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { MailModule } from '../../src/mail/mail.module';
import {
  MailService,
  type MailSendResult,
  type MailServiceOptions,
  type MailTransport,
  type MailTransportFactory,
  type OutgoingMail,
  type SmtpTransportSettings,
} from '../../src/mail/mail.service';
import { envWith, PRODUCTION_ENV } from '../helpers/config-fixture';

/**
 * Mail delivery behaviour (P4-MAIL).
 *
 * These assertions are about what the caller and the outside world can observe: which
 * outcome is returned, whether a transport was reached at all, what landed in the capture
 * sink, and what the log lines contain. The transport is a fake because the point of the
 * port is that delivery is replaceable; nothing here asserts on the service's internals.
 */

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'saas-mail-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface LogRecord {
  readonly level: string;
  readonly bindings: Record<string, unknown>;
  readonly payload: unknown;
  readonly message: unknown;
}

/** Stands in for the pino logger so assertions read exact structured records. */
function recordingLogger(): { readonly logger: Logger; readonly records: LogRecord[] } {
  const records: LogRecord[] = [];

  const build = (bindings: Record<string, unknown>): Logger => {
    const log =
      (level: string) =>
      (payload?: unknown, message?: unknown): void => {
        records.push({ level, bindings, payload, message });
      };
    const fake = {
      trace: log('trace'),
      debug: log('debug'),
      info: log('info'),
      warn: log('warn'),
      error: log('error'),
      fatal: log('fatal'),
      child: (childBindings: Record<string, unknown>) => build(childBindings),
    };
    // The fake implements the slice of the pino API this service uses, not the whole type.
    return fake as unknown as Logger;
  };

  return { logger: build({ component: 'test' }), records };
}

interface Harness {
  readonly service: MailService;
  readonly sent: OutgoingMail[];
  readonly settings: SmtpTransportSettings[];
  readonly records: LogRecord[];
}

/** Builds a service whose transport is a fake, plus everything the fake observed. */
function harness(
  config: AppConfig,
  respond: (message: OutgoingMail) => Promise<MailSendResult> = async () => ({
    messageId: 'provider-message-1',
  }),
  options: MailServiceOptions = {},
): Harness {
  const sent: OutgoingMail[] = [];
  const settings: SmtpTransportSettings[] = [];
  const { logger, records } = recordingLogger();

  const transport: MailTransport = {
    sendMail: (message) => {
      sent.push(message);
      return respond(message);
    },
    close: () => undefined,
  };
  const transportFactory: MailTransportFactory = (value) => {
    settings.push(value);
    return transport;
  };

  return {
    service: new MailService(config, logger, { ...options, transportFactory }),
    sent,
    settings,
    records,
  };
}

function captureConfig(directory: string): AppConfig {
  return parseEnvironment(envWith({ MAIL_DRIVER: 'capture', MAIL_CAPTURE_DIR: directory }));
}

const SMTP_ENV: Readonly<Record<string, string>> = {
  MAIL_DRIVER: 'smtp',
  MAIL_FROM_ADDRESS: 'no-reply@example.com',
  MAIL_SMTP_HOST: 'smtp.example.com',
};

function smtpConfig(overrides: Readonly<Record<string, string | undefined>> = {}): AppConfig {
  return parseEnvironment(envWith({ ...SMTP_ENV, ...overrides }));
}

/**
 * Rewrites mail settings on an already-parsed configuration.
 *
 * Used only for states the validator refuses to produce (a capture sink outside
 * development, smtp without a sender address). The service has to survive those
 * combinations anyway, because a configuration object can also be assembled by tooling.
 */
function withMail(config: AppConfig, patch: Partial<AppConfig['mail']>): AppConfig {
  return { ...config, mail: { ...config.mail, ...patch } };
}

const VERIFICATION = {
  to: 'user@example.com',
  displayName: 'Ada Lovelace',
  link: 'https://app.example.com/verify?token=abc123',
  expiresInMinutes: 15,
} as const;

describe('mail delivery (P4-MAIL)', () => {
  it('P4-MAIL-001 disabled driver reports unavailable/disabled and writes nothing', async () => {
    const directory = temporaryDirectory();
    const config = parseEnvironment(envWith({ MAIL_CAPTURE_DIR: directory }));

    expect(config.mail.driver).toBe('disabled');
    const { service, sent, settings, records } = harness(config);

    const outcome = await service.sendVerificationEmail(VERIFICATION);

    expect(outcome).toEqual({ status: 'unavailable', reason: 'disabled' });
    expect(readdirSync(directory)).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(settings).toHaveLength(0);
    expect(records).toHaveLength(1);
    expect(records[0]?.payload).toMatchObject({ outcome: 'unavailable', reason: 'disabled' });
  });

  it('P4-MAIL-002 capture driver writes one file per message into the capture directory', async () => {
    const directory = join(temporaryDirectory(), 'capture');
    const { service } = harness(captureConfig(directory));
    const link = 'https://app.example.com/reset?token=reset-token-1';

    expect(await service.sendPasswordResetEmail({ ...VERIFICATION, link })).toEqual({
      status: 'delivered',
    });

    const firstFiles = readdirSync(directory);
    expect(firstFiles).toHaveLength(1);
    expect(firstFiles[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{8}\.txt$/u);
    expect(readFileSync(join(directory, firstFiles[0] ?? ''), 'utf8')).toContain(link);

    expect(await service.sendPasswordResetEmail({ ...VERIFICATION, link })).toEqual({
      status: 'delivered',
    });

    const secondFiles = readdirSync(directory);
    expect(secondFiles).toHaveLength(2);
    expect(new Set(secondFiles).size).toBe(2);
  });

  it('P4-MAIL-003 capture driver is refused in staging and production, writing nothing', async () => {
    for (const environment of ['staging', 'production'] as const) {
      const directory = join(temporaryDirectory(), 'refused');
      const base = parseEnvironment(envWith({ NODE_ENV: environment }, PRODUCTION_ENV));
      expect(base.mail.driver).toBe('smtp');
      const { service, sent } = harness(
        withMail(base, { driver: 'capture', captureDir: directory }),
      );

      const outcome = await service.sendVerificationEmail(VERIFICATION);

      expect(outcome).toEqual({ status: 'unavailable', reason: 'not_configured' });
      expect(existsSync(directory)).toBe(false);
      expect(sent).toHaveLength(0);
    }
  });

  it('P4-MAIL-004 smtp driver delivers through one lazily built transport', async () => {
    const { service, sent, settings, records } = harness(smtpConfig());

    expect(await service.sendVerificationEmail(VERIFICATION)).toEqual({ status: 'delivered' });
    expect(await service.sendPasswordResetEmail(VERIFICATION)).toEqual({ status: 'delivered' });

    expect(sent).toHaveLength(2);
    expect(sent[0]?.from).toBe('no-reply@example.com');
    expect(sent[0]?.to).toBe('user@example.com');
    expect(sent[0]?.subject).toBe('Verify your email address');
    expect(settings).toHaveLength(1);
    expect(settings[0]).toMatchObject({ host: 'smtp.example.com', port: 587, secure: false });
    expect(settings[0]?.auth).toBeUndefined();
    expect(records).toHaveLength(2);
    expect(records[0]?.payload).toMatchObject({
      outcome: 'delivered',
      providerMessageId: 'provider-message-1',
    });
  });

  it('P4-MAIL-005 a 550 recipient rejection maps to failed/rejected', async () => {
    const rejection = Object.assign(new Error('550 5.1.1 mailbox unavailable'), {
      responseCode: 550,
      code: 'EENVELOPE',
    });
    const { service, sent } = harness(smtpConfig(), () => Promise.reject(rejection));

    const outcome = await service.sendVerificationEmail(VERIFICATION);

    expect(outcome).toEqual({ status: 'failed', reason: 'rejected' });
    expect(sent).toHaveLength(1);
  });

  it('P4-MAIL-006 a send that never settles times out instead of hanging', async () => {
    const { service, sent } = harness(
      smtpConfig(),
      () => new Promise<MailSendResult>(() => undefined),
      { timeoutMs: 50 },
    );

    const startedAt = Date.now();
    const outcome = await service.sendVerificationEmail(VERIFICATION);

    expect(outcome).toEqual({ status: 'failed', reason: 'timeout' });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40);
    expect(sent).toHaveLength(1);
  });

  it('P4-MAIL-007 a generic transport error maps to failed/transport_error', async () => {
    const { service } = harness(smtpConfig(), () =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET' })),
    );

    expect(await service.sendVerificationEmail(VERIFICATION)).toEqual({
      status: 'failed',
      reason: 'transport_error',
    });
  });

  it('P4-MAIL-008 a missing sender address is unavailable, never a crash', async () => {
    const { service, sent, settings, records } = harness(
      withMail(smtpConfig(), { fromAddress: null }),
    );

    expect(await service.sendVerificationEmail(VERIFICATION)).toEqual({
      status: 'unavailable',
      reason: 'not_configured',
    });
    expect(sent).toHaveLength(0);
    expect(settings).toHaveLength(0);
    expect(records).toHaveLength(1);
  });

  it('P4-MAIL-009 a missing smtp host is unavailable, never a crash', async () => {
    const base = smtpConfig();
    const { service, sent } = harness(withMail(base, { smtp: { ...base.mail.smtp, host: null } }));

    expect(await service.sendVerificationEmail(VERIFICATION)).toEqual({
      status: 'unavailable',
      reason: 'not_configured',
    });
    expect(sent).toHaveLength(0);
  });

  it('P4-MAIL-010 a recipient is rejected before any transport is reached', async () => {
    const { service, sent } = harness(smtpConfig());

    for (const to of [
      '',
      '   ',
      'not-an-address',
      'a@b, c@d.com'.trim(),
      'a@b.com\nBcc: x@y.com',
    ]) {
      expect(await service.sendVerificationEmail({ ...VERIFICATION, to })).toEqual({
        status: 'failed',
        reason: 'rejected',
      });
    }
    expect(sent).toHaveLength(0);
  });

  it('P4-MAIL-011 escapes HTML while keeping the plain-text link verbatim', async () => {
    const { service, sent } = harness(smtpConfig());
    const displayName = `<script>alert('xss')</script>`;
    const link = 'https://app.example.com/verify?token=abc&next=<script>';

    const outcome = await service.sendVerificationEmail({
      ...VERIFICATION,
      displayName,
      link,
    });

    expect(outcome).toEqual({ status: 'delivered' });
    const message = sent[0];
    expect(message).toBeDefined();
    expect(message?.html).not.toContain('<script>');
    expect(message?.html).toContain('&lt;script&gt;');
    expect(message?.html).toContain('&#39;xss&#39;');
    expect(message?.html).toContain('&amp;next=');
    expect(message?.text).toContain(displayName);
    expect(message?.text).toContain(link);
  });

  it('P4-MAIL-012 log lines carry no recipient address and no smtp password', async () => {
    const password = 'placeholder-smtp-password';
    const recipient = 'someone@example.com';
    const rejection = Object.assign(new Error(`550 rejected ${recipient} at RCPT TO`), {
      responseCode: 550,
    });
    const { service, sent, settings, records } = harness(
      smtpConfig({ MAIL_SMTP_USER: 'mailer', MAIL_SMTP_PASSWORD: password }),
      () => Promise.reject(rejection),
    );

    const outcome = await service.sendPasswordResetEmail({
      ...VERIFICATION,
      to: recipient,
      link: 'https://app.example.com/reset?token=secret-token',
    });

    expect(outcome).toEqual({ status: 'failed', reason: 'rejected' });
    expect(sent).toHaveLength(1);
    // Proves the credentials really were configured, so their absence below is meaningful.
    expect(settings[0]?.auth).toEqual({ user: 'mailer', pass: password });

    expect(records.length).toBeGreaterThan(0);
    const logged = JSON.stringify(records);
    expect(logged).not.toContain(recipient);
    expect(logged).not.toContain(password);
    expect(logged).not.toContain('example.com');
    expect(logged).not.toContain('secret-token');

    const allowedKeys = new Set(['mailId', 'outcome', 'reason', 'providerMessageId']);
    for (const record of records) {
      for (const key of Object.keys(record.payload as Record<string, unknown>)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
    }
  });

  it('P4-MAIL-013 the module provides and exports the service inside a DI graph', async () => {
    const directory = temporaryDirectory();
    const { logger } = recordingLogger();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PlatformConfigModule.forRoot(captureConfig(directory)),
        LoggingModule.forRoot(logger),
        MailModule,
      ],
    }).compile();

    const service = moduleRef.get(MailService);

    expect(service).toBeInstanceOf(MailService);
    expect(await service.sendVerificationEmail(VERIFICATION)).toEqual({ status: 'delivered' });
    expect(readdirSync(directory)).toHaveLength(1);
    await moduleRef.close();
  });
});

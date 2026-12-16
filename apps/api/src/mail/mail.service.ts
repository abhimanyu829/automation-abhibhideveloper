import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Inject, Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import type { Logger } from 'pino';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import {
  invitationEmail,
  passwordResetEmail,
  singleLine,
  verificationEmail,
  type InvitationEmailContent,
  type PasswordResetEmailContent,
  type VerificationEmailContent,
} from './mail-templates';

/** Default upper bound for a single send, in milliseconds. */
export const DEFAULT_SEND_TIMEOUT_MS = 10_000;

/**
 * What happened to one message.
 *
 * `unavailable` and `failed` are distinct on purpose: `unavailable` means no delivery
 * was even attempted (the driver is off or unconfigured), while `failed` means an
 * attempt was made and did not succeed. Callers map both onto `MAIL_UNAVAILABLE` but
 * only `failed` is worth an alert.
 */
export type MailOutcome =
  | { readonly status: 'delivered' }
  | { readonly status: 'unavailable'; readonly reason: 'disabled' | 'not_configured' }
  | { readonly status: 'failed'; readonly reason: 'rejected' | 'timeout' | 'transport_error' };

/** A fully rendered message. Both bodies are sent as they are. */
export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface OutgoingMail extends MailMessage {
  readonly from: string;
}

/** The part of a transport reply this service reads. */
export interface MailSendResult {
  readonly messageId?: string | undefined;
  readonly rejected?: readonly string[] | undefined;
}

/**
 * Transport port.
 *
 * Deliberately narrow: the service needs one send primitive, so tests (and a future
 * provider swap) can supply their own implementation without a nodemailer dependency.
 */
export interface MailTransport {
  sendMail(message: OutgoingMail): Promise<MailSendResult>;
  close?(): void;
}

/** Provider-neutral SMTP settings handed to the transport factory. */
export interface SmtpTransportSettings {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly auth?: { readonly user: string; readonly pass: string } | undefined;
  readonly connectionTimeout: number;
  readonly greetingTimeout: number;
  readonly socketTimeout: number;
}

export type MailTransportFactory = (settings: SmtpTransportSettings) => MailTransport;

/** Injectable seams. Production uses the defaults; tests override every one of them. */
export interface MailServiceOptions {
  /** Replaces nodemailer so every failure branch is reachable without a server. */
  readonly transportFactory?: MailTransportFactory | undefined;
  /** Upper bound for a single send, in milliseconds. Defaults to 10 seconds. */
  readonly timeoutMs?: number | undefined;
  /** Clock used for capture file names. */
  readonly now?: (() => Date) | undefined;
}

export interface VerificationEmailRequest extends VerificationEmailContent {
  readonly to: string;
}

export interface PasswordResetEmailRequest extends PasswordResetEmailContent {
  readonly to: string;
}

export interface InvitationEmailRequest extends InvitationEmailContent {
  readonly to: string;
}

/**
 * A single address only: this port never fans a message out, and a comma or semicolon in
 * the recipient field would silently widen the audience of a password-reset link.
 */
const RECIPIENT_PATTERN = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/u;

/** RFC 5321 upper bound for a forward-path. */
const MAX_ADDRESS_LENGTH = 254;

const TIMEOUT_PATTERN = /timed?\s*out/iu;

/** Rejection wording that nodemailer and SMTP servers use for a refused recipient. */
const REJECTION_PATTERN = /no recipients|invalid recipient|recipient rejected|550/iu;

const SEND_TIMED_OUT = Symbol('mail-send-timed-out');

/**
 * The `EmailSender` port for email verification, password reset and workspace
 * invitations.
 *
 * The one rule everything else follows: never claim a delivery that did not happen. A
 * verification mail that silently vanishes is recoverable (the user can ask again); a
 * mail the API reports as sent that never arrives is not, because nothing retries it.
 * Every path therefore returns an explicit outcome, and every outcome is logged exactly
 * once without the recipient address, the SMTP credentials or the provider's raw error
 * text — an SMTP dialogue echoes the recipient back, and authentication failures
 * sometimes echo the username.
 */
@Injectable()
export class MailService implements OnModuleDestroy {
  private readonly logger: Logger;
  private readonly mail: AppConfig['mail'];
  private readonly environment: AppConfig['environment'];
  private readonly timeoutMs: number;
  private readonly transportFactory: MailTransportFactory;
  private readonly now: () => Date;
  private transporter: MailTransport | null = null;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Optional() options: MailServiceOptions = {},
  ) {
    this.logger = rootLogger.child({ component: 'mail' });
    this.mail = config.mail;
    this.environment = config.environment;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.transportFactory = options.transportFactory ?? defaultTransportFactory;
    this.now = options.now ?? (() => new Date());
  }

  async sendVerificationEmail(request: VerificationEmailRequest): Promise<MailOutcome> {
    const rendered = verificationEmail({
      displayName: request.displayName,
      link: request.link,
      expiresInMinutes: request.expiresInMinutes,
    });
    return this.send({ to: request.to, ...rendered });
  }

  async sendPasswordResetEmail(request: PasswordResetEmailRequest): Promise<MailOutcome> {
    const rendered = passwordResetEmail({
      displayName: request.displayName,
      link: request.link,
      expiresInMinutes: request.expiresInMinutes,
    });
    return this.send({ to: request.to, ...rendered });
  }

  async sendInvitationEmail(request: InvitationEmailRequest): Promise<MailOutcome> {
    const rendered = invitationEmail({
      invitedByName: request.invitedByName,
      organisationName: request.organisationName,
      roleLabel: request.roleLabel,
      link: request.link,
      expiresInMinutes: request.expiresInMinutes,
    });
    return this.send({ to: request.to, ...rendered });
  }

  /**
   * Low-level send. `text` and `html` are used verbatim, so a caller that interpolates
   * user-controlled values must render them through the templates in
   * `mail-templates.ts`, which escape the HTML side.
   */
  async send(message: MailMessage): Promise<MailOutcome> {
    const mailId = randomUUID();

    // A disabled driver cannot deliver anything, so it is reported before the recipient
    // is inspected: there is no delivery attempt to reject.
    if (this.mail.driver === 'disabled') {
      return this.record({ status: 'unavailable', reason: 'disabled' }, mailId);
    }

    // Checked before any I/O: an empty or malformed address must never reach a transport,
    // where a permissive relay could accept it or an SMTP dialogue would echo it back.
    if (!isDeliverableRecipient(message.to)) {
      return this.record({ status: 'failed', reason: 'rejected' }, mailId);
    }

    if (this.mail.driver === 'capture') {
      return this.deliverToCaptureSink(mailId, message);
    }
    return this.deliverOverSmtp(mailId, message);
  }

  onModuleDestroy(): void {
    this.transporter?.close?.();
    this.transporter = null;
  }

  /**
   * Emits exactly one structured log line and returns the outcome.
   *
   * The logged fields are restricted to the outcome category, the stable reason and a
   * message id. Nothing else is logged, at any level, by design: log lines travel to
   * aggregators and third-party sinks, and a recipient address is personal data.
   */
  private record(outcome: MailOutcome, mailId: string, providerMessageId?: string): MailOutcome {
    const fields: Record<string, unknown> = { mailId, outcome: outcome.status };
    if (outcome.status !== 'delivered') {
      fields.reason = outcome.reason;
    }
    if (providerMessageId !== undefined) {
      fields.providerMessageId = providerMessageId;
    }
    if (outcome.status === 'delivered') {
      this.logger.info(fields, 'Mail delivered');
    } else if (outcome.status === 'unavailable') {
      this.logger.warn(fields, 'Mail transport unavailable');
    } else {
      this.logger.error(fields, 'Mail delivery failed');
    }
    return outcome;
  }

  private async deliverToCaptureSink(mailId: string, message: MailMessage): Promise<MailOutcome> {
    // Defence in depth: configuration validation already refuses a capture sink outside
    // development and test. This guard exists because a configuration object can also be
    // assembled by tooling or a test, and reporting a file on disk as a delivered email in
    // staging or production would be exactly the lie this port exists to prevent.
    if (isProductionLike(this.environment)) {
      return this.record({ status: 'unavailable', reason: 'not_configured' }, mailId);
    }

    const directory = this.mail.captureDir;
    const createdAt = this.now();
    try {
      await mkdir(directory, { recursive: true });
      // Owner-only permissions: a captured message holds a live verification or reset
      // link, which is as good as a password for the account it unlocks.
      await writeFile(
        join(directory, captureFileName(createdAt)),
        renderCaptureFile(message, this.mail.fromAddress ?? 'mail-capture@localhost', createdAt),
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch {
      // In capture mode the sink is the transport, so a failed write is a failed delivery
      // rather than something to swallow.
      return this.record({ status: 'failed', reason: 'transport_error' }, mailId);
    }
    return this.record({ status: 'delivered' }, mailId);
  }

  private async deliverOverSmtp(mailId: string, message: MailMessage): Promise<MailOutcome> {
    const from = this.mail.fromAddress;
    const host = this.mail.smtp.host;
    if (from === null || host === null) {
      // Never a crash: a caller that cannot get a verification email receives an honest
      // outcome it can surface, instead of a 500 from an account-creation request.
      return this.record({ status: 'unavailable', reason: 'not_configured' }, mailId);
    }

    let result: MailSendResult | typeof SEND_TIMED_OUT;
    try {
      result = await raceWithDeadline(
        this.transport(host).sendMail({ ...message, from }),
        this.timeoutMs,
      );
    } catch (error) {
      return this.record(classifySendFailure(error), mailId);
    }

    if (result === SEND_TIMED_OUT) {
      return this.record({ status: 'failed', reason: 'timeout' }, mailId);
    }
    const rejected = result.rejected;
    if (rejected !== undefined && rejected.length > 0) {
      // A resolved send can still report per-recipient rejections. The provider did not
      // take the message, so calling that a delivery would be false.
      return this.record({ status: 'failed', reason: 'rejected' }, mailId);
    }
    return this.record({ status: 'delivered' }, mailId, result.messageId);
  }

  private transport(host: string): MailTransport {
    // Built once and kept: nodemailer's transporter owns connection reuse, and rebuilding
    // it per message would open a fresh TCP (and TLS) handshake for every verification
    // email at exactly the moment the API is busy.
    if (this.transporter === null) {
      this.transporter = this.transportFactory(this.transportSettings(host));
    }
    return this.transporter;
  }

  private transportSettings(host: string): SmtpTransportSettings {
    const { port, secure, user, password } = this.mail.smtp;
    const settings: SmtpTransportSettings = {
      host,
      port,
      secure,
      // Bounded at every stage, so a hung or silent server cannot pin a request open even
      // if the outer deadline is raised later.
      connectionTimeout: this.timeoutMs,
      greetingTimeout: this.timeoutMs,
      socketTimeout: this.timeoutMs,
    };
    if (user !== null && password !== null) {
      // Credentials are attached only when a user is configured: an empty auth object
      // makes an unauthenticated relay fail with EAUTH instead of sending.
      return { ...settings, auth: { user, pass: password } };
    }
    return settings;
  }
}

function defaultTransportFactory(settings: SmtpTransportSettings): MailTransport {
  const transport = createTransport({
    ...settings,
    // nodemailer's console logger stays off: this service logs through pino, and
    // nodemailer's own log lines quote the SMTP dialogue, recipient included.
    logger: false,
    debug: false,
  });
  return {
    sendMail: (message) => transport.sendMail(message),
    close: () => {
      transport.close();
    },
  };
}

/**
 * Races a send against a deadline.
 *
 * Resolves to `SEND_TIMED_OUT` instead of throwing, so a timeout stays distinguishable
 * from a transport rejection. The underlying send is not cancelled (nodemailer handles its
 * own socket timeouts); the race simply stops waiting, and `Promise.race` absorbs any late
 * rejection so a straggler cannot become an unhandled rejection.
 */
async function raceWithDeadline(
  send: Promise<MailSendResult>,
  timeoutMs: number,
): Promise<MailSendResult | typeof SEND_TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<typeof SEND_TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(SEND_TIMED_OUT), Math.max(1, timeoutMs));
      timer.unref();
    });
    return await Promise.race([send, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Maps a transport rejection onto a stable category.
 *
 * Only the category is reported, never the provider's message: an SMTP dialogue carries
 * the recipient address and, for authentication failures, sometimes the credentials.
 */
function classifySendFailure(error: unknown): MailOutcome {
  const code = textField(error, 'code');
  const name = textField(error, 'name');
  const message = textField(error, 'message');

  if (
    code === 'ETIMEDOUT' ||
    name === 'TimeoutError' ||
    TIMEOUT_PATTERN.test(code) ||
    TIMEOUT_PATTERN.test(message)
  ) {
    return { status: 'failed', reason: 'timeout' };
  }
  const responseCode = numberField(error, 'responseCode');
  if (responseCode !== null && responseCode >= 500 && responseCode <= 599) {
    return { status: 'failed', reason: 'rejected' };
  }
  if (REJECTION_PATTERN.test(message)) {
    return { status: 'failed', reason: 'rejected' };
  }
  return { status: 'failed', reason: 'transport_error' };
}

interface ErrorFields {
  readonly name?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
  readonly responseCode?: unknown;
}

function fieldOf(error: unknown, key: keyof ErrorFields): unknown {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  return (error as ErrorFields)[key];
}

function textField(error: unknown, key: keyof ErrorFields): string {
  const value = fieldOf(error, key);
  return typeof value === 'string' ? value : '';
}

function numberField(error: unknown, key: keyof ErrorFields): number | null {
  const value = fieldOf(error, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isDeliverableRecipient(address: string): boolean {
  return (
    address.length > 0 && address.length <= MAX_ADDRESS_LENGTH && RECIPIENT_PATTERN.test(address)
  );
}

function isProductionLike(environment: AppConfig['environment']): boolean {
  return environment === 'staging' || environment === 'production';
}

/**
 * `<ISO timestamp>-<random 8 hex>.txt`.
 *
 * Colons and dots are replaced because an ISO timestamp is not a legal Windows file name;
 * the leading timestamp keeps a capture directory readable in send order, and the random
 * suffix keeps two messages written in the same millisecond apart.
 */
function captureFileName(createdAt: Date): string {
  const timestamp = createdAt.toISOString().replace(/[:.]/gu, '-');
  return `${timestamp}-${randomBytes(4).toString('hex')}.txt`;
}

/**
 * Renders a message as a text-only MIME document.
 *
 * This is a development sink, not a mail server: the file exists so an engineer can read
 * what would have been sent. Body parts are written verbatim (they were rendered and
 * escaped upstream), while header values are collapsed to a single line so a display name
 * containing a newline cannot inject headers of its own.
 */
function renderCaptureFile(message: MailMessage, from: string, createdAt: Date): string {
  const boundary = `capture-${randomBytes(8).toString('hex')}`;
  return [
    `From: ${singleLine(from)}`,
    `To: ${singleLine(message.to)}`,
    `Subject: ${singleLine(message.subject)}`,
    `Date: ${createdAt.toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    message.text,
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    message.html,
    `--${boundary}--`,
    '',
  ].join('\n');
}

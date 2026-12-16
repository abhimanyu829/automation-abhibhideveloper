import type { EnvSource } from '../../src/config/parse-env';

/**
 * Minimal environment that parses successfully.
 *
 * Values are obvious throwaway placeholders. They are never used to connect to
 * anything: unit tests only validate parsing behaviour.
 */
export const MINIMAL_ENV: Readonly<Record<string, string>> = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://saas_app:placeholder_pw@127.0.0.1:55832/saas',
  REDIS_URL: 'redis://:placeholder_pw@127.0.0.1:56379',
  STORAGE_ENDPOINT: 'http://127.0.0.1:59000',
  STORAGE_BUCKET: 'saas-test-private',
  STORAGE_ACCESS_KEY_ID: 'placeholder-access',
  STORAGE_SECRET_ACCESS_KEY: 'placeholder-secret-value',
  // Phase 4: the seed-encryption key is genuinely required — a default would be
  // indistinguishable from a real key and would end up protecting real seeds.
  AUTH_MFA_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};

/**
 * Environment that satisfies every production guard.
 *
 * Deliberately includes each hardening rule (TLS everywhere, no superuser role,
 * virtual-host style, explicit origins, no docs, no diagnostics, real mail
 * delivery) so the test also documents what production is expected to look like.
 */
export const PRODUCTION_ENV: Readonly<Record<string, string>> = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://saas_app:placeholder_pw@db.internal:5432/saas',
  DATABASE_SSL: 'true',
  REDIS_URL: 'rediss://:placeholder_pw@cache.internal:6379',
  STORAGE_ENDPOINT: 'https://s3.internal.example',
  STORAGE_BUCKET: 'saas-production-private',
  STORAGE_ACCESS_KEY_ID: 'placeholder-access',
  STORAGE_SECRET_ACCESS_KEY: 'placeholder-secret-value',
  STORAGE_FORCE_PATH_STYLE: 'false',
  API_PUBLIC_BASE_URL: 'https://api.example.com',
  WEB_ALLOWED_ORIGINS: 'https://app.example.com',
  AUTH_MFA_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  AUTH_EMAIL_LINK_BASE_URL: 'https://app.example.com',
  MAIL_DRIVER: 'smtp',
  MAIL_FROM_ADDRESS: 'no-reply@example.com',
  MAIL_SMTP_HOST: 'smtp.example.com',
};

/** Builds an env source from a base fixture plus overrides; `undefined` deletes a key. */
export function envWith(
  overrides: Readonly<Record<string, string | undefined>>,
  base: Readonly<Record<string, string>> = MINIMAL_ENV,
): EnvSource {
  const merged: Record<string, string | undefined> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

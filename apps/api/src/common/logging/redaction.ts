/**
 * Single, central redaction policy for structured logs.
 *
 * Every key listed here is censored anywhere it appears in a logged object,
 * including nested objects one level deep. This is the only place redaction
 * paths should be defined, so a future module cannot quietly log a token.
 *
 * The rule of thumb used when adding paths: if a value could authenticate a
 * user, unlock a resource, or identify infrastructure internals, it is redacted.
 */
export const REDACT_PATHS: readonly string[] = [
  // Authentication & authorization material
  'password',
  'currentPassword',
  'newPassword',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'sessionToken',
  'apiKey',
  'secret',
  'clientSecret',
  'authorization',
  'cookie',
  'set-cookie',

  // Infrastructure connection material
  'databaseUrl',
  'DATABASE_URL',
  'migrationDatabaseUrl',
  'MIGRATION_DATABASE_URL',
  'redisUrl',
  'REDIS_URL',
  'accessKeyId',
  'STORAGE_ACCESS_KEY_ID',
  'secretAccessKey',
  'STORAGE_SECRET_ACCESS_KEY',
  'privateKey',
  'connectionString',

  // Payment gateway, webhook, and alerting secrets
  '["x-razorpay-signature"]',
  'razorpayKeyId',
  'razorpayKeySecret',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'keyId',
  'keySecret',
  'webhookSecret',
  'gatewayMasterKey',
  'GATEWAY_MASTER_KEY',
  'masterKey',
  'alertWebhookUrl',
  'ALERT_WEBHOOK_URL',
  'webhookUrl',
  'credentialRef',
  'credentialReference',

  // Common HTTP placements
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-razorpay-signature"]',
  'request.headers.authorization',
  'request.headers.cookie',
  'request.headers["x-razorpay-signature"]',
  'headers["x-razorpay-signature"]',
  'res.headers["set-cookie"]',

  // One level of nesting (e.g. { config: { password } })
  '*.password',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.secret',
  '*.authorization',
  '*.cookie',
  '*.accessKeyId',
  '*.secretAccessKey',
  '*.databaseUrl',
  '*.redisUrl',
  '*.connectionString',
  '*.razorpayKeyId',
  '*.razorpayKeySecret',
  '*.keyId',
  '*.keySecret',
  '*.webhookSecret',
  '*.gatewayMasterKey',
  '*.masterKey',
  '*.alertWebhookUrl',
  '*.webhookUrl',
  '*.credentialRef',
  '*.credentialReference',
];

/**
 * Censor text used in place of a redacted value. Log aggregators search for the
 * exact token when auditing whether a secret ever reached the log pipeline.
 */
export const REDACTION_CENSOR = '[Redacted]';

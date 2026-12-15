import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Logger } from 'pino';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { DEFAULT_PROBE_TIMEOUT_MS, measure, withTimeout, type ProbeResult } from '../common/probe';
import { failedProbe } from '../common/dependency-error';
import {
  assertAllowedContentType,
  assertKeyInNamespace,
  DEFAULT_ALLOWED_CONTENT_TYPES,
} from './object-key';

/** Namespace reserved for platform-owned objects in Phase 1. */
export const PLATFORM_NAMESPACE = 'platform';

export interface PutObjectOptions {
  readonly key: string;
  readonly body: Buffer | string;
  readonly contentType: string;
  readonly allowedContentTypes?: readonly string[];
}

/**
 * Provider-neutral private object-storage access.
 *
 * Security posture:
 *  - the bucket is private; every access is server-side and authenticated,
 *  - credentials never leave the API process,
 *  - keys are validated against a namespace before any operation,
 *  - content type and size are enforced before upload,
 *  - signed URLs (when used) are short-lived and capped by configuration.
 *
 * Phase 1 exposes only the primitives needed to prove the integration works;
 * user-facing uploads belong to a later phase.
 */
@Injectable()
export class StorageService implements OnModuleDestroy {
  private readonly client: S3Client;
  private readonly logger: Logger;
  private readonly bucket: string;
  private readonly namespace = PLATFORM_NAMESPACE;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
  ) {
    this.logger = rootLogger.child({ component: 'storage' });
    this.bucket = config.storage.bucket;

    const settings: S3ClientConfig = {
      endpoint: config.storage.endpoint,
      region: config.storage.region,
      forcePathStyle: config.storage.forcePathStyle,
      credentials: {
        accessKeyId: config.storage.accessKeyId,
        secretAccessKey: config.storage.secretAccessKey,
      },
      // Compatibility with non-AWS S3 servers (and third-party gateways) that
      // reject the newer default checksum headers.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 2,
    };

    this.client = new S3Client(settings);
  }

  /** Bounded readiness probe against the configured private bucket. */
  async probe(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
    try {
      const { durationMs } = await measure(async () => {
        await withTimeout(
          this.client.send(new HeadBucketCommand({ Bucket: this.bucket })),
          timeoutMs,
          'storage probe timed out',
        );
      });
      return { ok: true, latencyMs: durationMs, message: null };
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? { name: error.name } : error, bucket: this.bucket },
        'Storage probe failed',
      );
      return failedProbe(error, null);
    }
  }

  /**
   * Creates the bucket when it is absent.
   *
   * Gated by `STORAGE_AUTO_CREATE_BUCKET`, which configuration validation refuses
   * to accept outside development and test: production buckets are provisioned
   * by infrastructure-as-code, never by the application.
   */
  async ensureBucketExists(): Promise<{ created: boolean }> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { created: false };
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      this.logger.info({ bucket: this.bucket }, 'Created private object-storage bucket');
      return { created: true };
    }
  }

  /** Uploads an object after validating key, content type, and size. */
  async putObject(options: PutObjectOptions): Promise<{ key: string; bytes: number }> {
    assertKeyInNamespace(options.key, this.namespace);
    assertAllowedContentType(
      options.contentType,
      options.allowedContentTypes ?? DEFAULT_ALLOWED_CONTENT_TYPES,
    );

    const payload =
      typeof options.body === 'string' ? Buffer.from(options.body, 'utf8') : options.body;
    if (payload.byteLength === 0) {
      throw new Error('Refusing to store an empty object');
    }
    if (payload.byteLength > this.config.storage.maxObjectBytes) {
      throw new Error(
        `Object exceeds the configured maximum of ${this.config.storage.maxObjectBytes} bytes`,
      );
    }

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: options.key,
        Body: payload,
        ContentType: options.contentType,
        ContentLength: payload.byteLength,
      }),
    );

    this.logger.debug({ key: options.key, bytes: payload.byteLength }, 'Object stored');
    return { key: options.key, bytes: payload.byteLength };
  }

  /** Reads an object back. Returns the buffered body and stored content type. */
  async getObject(key: string): Promise<{ body: Buffer; contentType: string | null }> {
    assertKeyInNamespace(key, this.namespace);
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = await result.Body?.transformToByteArray();
    return {
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(body),
      contentType: result.ContentType ?? null,
    };
  }

  /** Deletes an object. */
  async deleteObject(key: string): Promise<void> {
    assertKeyInNamespace(key, this.namespace);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    this.logger.debug({ key }, 'Object deleted');
  }

  /**
   * Creates a short-lived signed download URL.
   *
   * TTL is clamped to the configured maximum so a caller can never mint a
   * long-lived, widely shareable link to a private object.
   */
  async getSignedDownloadUrl(key: string, ttlSeconds?: number): Promise<string> {
    assertKeyInNamespace(key, this.namespace);
    const requested = ttlSeconds ?? this.config.storage.signedUrlTtlSeconds;
    const ttl = Math.max(15, Math.min(requested, this.config.storage.signedUrlTtlSeconds));
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: ttl,
    });
  }

  onModuleDestroy(): void {
    this.client.destroy();
    this.logger.debug('Object-storage client destroyed');
  }
}

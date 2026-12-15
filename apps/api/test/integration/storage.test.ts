import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StorageService } from '../../src/storage/storage.service';
import { ObjectKeyError, buildObjectKey } from '../../src/storage/object-key';
import { PLATFORM_NAMESPACE } from '../../src/storage/storage.service';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

let app: TestApplication;
let storage: StorageService;

beforeAll(async () => {
  app = await startTestApplication();
  storage = app.app.get(StorageService);
});

afterAll(async () => {
  await app.close();
});

/** Unique key per run so a failed run never blocks the next one. */
function probeKey(suffix = 'payload.txt'): string {
  return buildObjectKey(PLATFORM_NAMESPACE, ['integration', `${Date.now()}-${suffix}`]);
}

describe('private object storage (P1-STO)', () => {
  it('P1-STO-001 connects to the configured private bucket', async () => {
    const probe = await storage.probe();

    expect(probe.ok).toBe(true);
    expect(app.config.storage.bucket).toBe('saas-local-private');
    expect(app.config.storage.forcePathStyle).toBe(true);
  });

  it('P1-STO-002/003 writes a test object and reads back the exact bytes', async () => {
    const key = probeKey();
    const contents = `phase-1 storage integration ${new Date().toISOString()}`;

    const written = await storage.putObject({ key, body: contents, contentType: 'text/plain' });
    expect(written.key).toBe(key);
    expect(written.bytes).toBe(Buffer.byteLength(contents));

    const read = await storage.getObject(key);
    expect(read.body.toString('utf8')).toBe(contents);
    expect(read.contentType).toContain('text/plain');
  });

  it('P1-STO-004 deletes the test object when cleanup is requested', async () => {
    const key = probeKey('deletable.txt');
    await storage.putObject({ key, body: 'delete me', contentType: 'text/plain' });

    await storage.deleteObject(key);

    await expect(storage.getObject(key)).rejects.toMatchObject({ name: 'NoSuchKey' });
  });

  it('P1-STO-005 anonymous access to the private object is denied', async () => {
    const key = probeKey('anonymous.txt');
    await storage.putObject({ key, body: 'private', contentType: 'text/plain' });
    try {
      const anonymousUrl = `${app.config.storage.endpoint}/${app.config.storage.bucket}/${key}`;
      const response = await fetch(anonymousUrl);

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('private');
    } finally {
      await storage.deleteObject(key);
    }
  });

  it('P1-STO-007 key generation prevents namespace escape', async () => {
    await expect(
      storage.putObject({
        key: 'tenant-other/integration/escape.txt',
        body: 'nope',
        contentType: 'text/plain',
      }),
    ).rejects.toBeInstanceOf(ObjectKeyError);

    await expect(storage.getObject('platform/../tenant-other/x.txt')).rejects.toBeInstanceOf(
      ObjectKeyError,
    );
  });

  it('P1-STO-008 a disallowed content type is rejected before upload', async () => {
    await expect(
      storage.putObject({
        key: probeKey('script.sh'),
        body: '#!/bin/sh\necho hi',
        contentType: 'application/x-sh',
      }),
    ).rejects.toBeInstanceOf(ObjectKeyError);
  });

  it('P1-STO-010 a signed URL is short-lived, works once, and stays private', async () => {
    const key = probeKey('signed.txt');
    await storage.putObject({ key, body: 'signed access', contentType: 'text/plain' });
    try {
      const url = await storage.getSignedDownloadUrl(key, 15);
      const parsed = new URL(url);

      expect(parsed.searchParams.get('X-Amz-Expires')).toBe('15');
      expect(url).toContain('X-Amz-Signature');

      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('signed access');

      // A signature-free URL for the same object is still denied.
      const unsigned = await fetch(
        `${app.config.storage.endpoint}/${app.config.storage.bucket}/${key}`,
      );
      expect(unsigned.status).toBe(403);
    } finally {
      await storage.deleteObject(key);
    }
  });

  it('P1-STO-011 storage operations never leak the secret key into logs', () => {
    expect(app.logs.text()).not.toContain(app.config.storage.secretAccessKey);
    expect(app.logs.text()).not.toContain('X-Amz-Signature');
  });
});

describe('object size limit (P1-STO)', () => {
  it('P1-STO-009 an object above the configured limit is rejected', async () => {
    const limited = await startTestApplication({
      STORAGE_MAX_OBJECT_BYTES: '1024',
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const limitedStorage = limited.app.get(StorageService);

      await expect(
        limitedStorage.putObject({
          key: buildObjectKey(PLATFORM_NAMESPACE, ['integration', 'too-big.txt']),
          body: 'x'.repeat(2048),
          contentType: 'text/plain',
        }),
      ).rejects.toThrow(/exceeds the configured maximum/);
    } finally {
      await limited.close();
    }
  });
});

describe('invalid storage credentials (P1-STO)', () => {
  it('P1-STO-006 invalid credentials fail safely without exposing the secret', async () => {
    const wrongSecret = 'completely-wrong-storage-secret';
    const broken = await startTestApplication({
      STORAGE_SECRET_ACCESS_KEY: wrongSecret,
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const brokenStorage = broken.app.get(StorageService);
      const probe = await brokenStorage.probe();

      expect(probe.ok).toBe(false);
      expect(typeof probe.message).toBe('string');
      expect(probe.message).not.toContain(wrongSecret);
      expect(broken.logs.text()).not.toContain(wrongSecret);
    } finally {
      await broken.close();
    }
  });
});

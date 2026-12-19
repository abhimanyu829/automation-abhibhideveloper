import { Inject, Injectable } from '@nestjs/common';
import { buildObjectKey } from '../storage/object-key';
import { PLATFORM_NAMESPACE, StorageService } from '../storage/storage.service';
import { digestOf } from './template-deployment.service';

/**
 * Where template packages live.
 *
 * Every package is one private object under the platform namespace, addressed by the template and
 * version ids — never by anything a caller supplied, and never by the archive's own file name. The
 * key is therefore unguessable without a staff-visible row, which is the property `TPL-21` checks:
 * a customer who guesses a key has no path to it, because no customer endpoint returns one and the
 * bucket is private.
 *
 * The contentType is fixed. `application/zip` is on the storage allowlist and says exactly what the
 * object is; accepting a caller's content type would let an upload claim to be something it is not.
 */
@Injectable()
export class TemplateStorageService {
  private static readonly CONTENT_TYPE = 'application/zip';

  constructor(@Inject(StorageService) private readonly storage: StorageService) {}

  /** The one place a package key is constructed. */
  keyFor(templateId: string, versionId: string): string {
    return buildObjectKey(PLATFORM_NAMESPACE, ['templates', templateId, versionId, 'package.zip']);
  }

  /** Stores the bytes and returns the key and the computed digest of what was written. */
  async store(
    templateId: string,
    versionId: string,
    bytes: Buffer,
  ): Promise<{ key: string; sha256: string; bytes: number }> {
    const key = this.keyFor(templateId, versionId);
    const stored = await this.storage.putObject({
      key,
      body: bytes,
      contentType: TemplateStorageService.CONTENT_TYPE,
      allowedContentTypes: [TemplateStorageService.CONTENT_TYPE],
    });
    return { key: stored.key, sha256: digestOf(bytes), bytes: stored.bytes };
  }

  /**
   * Reads a stored package back and proves it is the one recorded.
   *
   * Used by the integrity check rather than by a customer download: nothing in Phase 6 serves a
   * package to a customer, because a package that cannot be imported is not a customer artefact.
   */
  async readVerified(
    key: string,
    expectedSha256: string,
  ): Promise<{ bytes: Buffer; verified: boolean }> {
    const object = await this.storage.getObject(key);
    return { bytes: object.body, verified: digestOf(object.body) === expectedSha256 };
  }

  /**
   * Best-effort removal of an object no row refers to.
   *
   * Used when a write fails after the upload succeeded. A failure here is logged by the storage
   * service and not rethrown: the caller is already handling the original error, and replacing it
   * with "delete failed" would hide the cause of the failure it is trying to report.
   */
  async deleteQuietly(key: string): Promise<void> {
    try {
      await this.storage.deleteObject(key);
    } catch {
      // Deliberately swallowed; see the comment above.
    }
  }
}

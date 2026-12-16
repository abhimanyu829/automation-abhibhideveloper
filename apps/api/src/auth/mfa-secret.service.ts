import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';

/**
 * Envelope encryption for TOTP seeds.
 *
 * A TOTP seed is a long-lived shared secret: if it leaks, an attacker can generate valid
 * codes for that account forever. It is therefore encrypted at rest with AES-256-GCM,
 * authenticated with associated data that binds the key id and purpose — so a ciphertext
 * lifted from one row cannot be replayed into another column or another purpose.
 *
 * The nonce is random per encryption (never reused: GCM fails catastrophically on nonce
 * reuse) and stored beside the ciphertext. The key id is stored per row so a key rotation
 * can decrypt old rows while new rows are written under the new key; the actual key never
 * touches the database.
 *
 * Only the seed is encrypted here. Nothing else needs envelope encryption yet, and adding
 * a generic "encrypt anything" helper would invite its use on data that should simply not
 * be stored.
 */
export interface SealedSecret {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly authTag: Buffer;
  readonly keyId: string;
}

/** GCM standard nonce length in bytes. */
const NONCE_BYTES = 12;

/** The associated data binds a ciphertext to its purpose and key. */
function associatedData(keyId: string): Buffer {
  return Buffer.from(`mfa-totp-seed|${keyId}`, 'utf8');
}

@Injectable()
export class MfaSecretService {
  private readonly key: Buffer;
  private readonly keyId: string;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.key = Buffer.from(config.auth.mfaEncryptionKey, 'hex');
    this.keyId = config.auth.mfaEncryptionKeyId;
    if (this.key.length !== 32) {
      // Defence in depth: the configuration validator already enforces 64 hex characters.
      throw new Error('AUTH_MFA_ENCRYPTION_KEY must decode to exactly 32 bytes');
    }
  }

  seal(plaintext: string): SealedSecret {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(associatedData(this.keyId));
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(plaintext, 'utf8')),
      cipher.final(),
    ]);
    return {
      ciphertext,
      nonce,
      authTag: cipher.getAuthTag(),
      keyId: this.keyId,
    };
  }

  /**
   * Decrypts a sealed seed.
   *
   * Throws when the tag does not verify, when the key id does not match the configured
   * key, or when the record is incomplete. Callers must treat any failure as "MFA cannot
   * be validated" and fail closed — never as "no MFA configured".
   */
  open(sealed: Partial<SealedSecret>): string {
    const { ciphertext, nonce, authTag, keyId } = sealed;
    if (!ciphertext || !nonce || !authTag || keyId === undefined) {
      throw new Error('sealed MFA secret is incomplete');
    }
    if (keyId !== this.keyId) {
      throw new Error(
        `sealed MFA secret uses key id "${keyId}" but only "${this.keyId}" is configured`,
      );
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce);
    decipher.setAAD(associatedData(keyId));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

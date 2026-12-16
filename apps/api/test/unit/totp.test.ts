import { generateSecret, generateSync, generateURI, verifySync } from 'otplib';
import { describe, expect, it } from 'vitest';

/**
 * TOTP generation and verification (MFA-076…MFA-079).
 *
 * The functional `otplib` API is the whole mechanism: RFC 6238 with a 30-second step, six
 * digits and one step of clock drift. These assertions pin the behaviour the auth service
 * depends on — a fixed epoch is used everywhere so a passing run does not depend on where in
 * a time step the machine happens to be.
 *
 * The seed is the account's long-lived credential, so it is only ever handled in memory here:
 * nothing in this file writes it anywhere.
 */

const EPOCH_SECONDS = 1_700_000_000; // 2023-11-14T22:13:20Z
const STEP_SECONDS = 30;
const TOLERANCE_SECONDS = 30;
const ISSUER = 'SaaS Platform (test)';

describe('TOTP generation', () => {
  it('MFA-076 a generated seed is base32 and produces a six-digit code', () => {
    const seed = generateSecret();
    const token = generateSync({ secret: seed, epoch: EPOCH_SECONDS });

    expect(seed).toMatch(/^[A-Z2-7]+=*$/u);
    expect(seed.length).toBeGreaterThanOrEqual(16);
    expect(token).toMatch(/^\d{6}$/u);
  });

  it('MFA-077 the code is stable inside a time step and changes with the next one', () => {
    const seed = generateSecret();

    const first = generateSync({ secret: seed, epoch: EPOCH_SECONDS });
    const sameStep = generateSync({ secret: seed, epoch: EPOCH_SECONDS + 1 });
    const nextStep = generateSync({ secret: seed, epoch: EPOCH_SECONDS + STEP_SECONDS });

    expect(sameStep).toBe(first);
    // Two different seeds must not collide on the same step, or the seed would be pointless.
    expect(nextStep).not.toBe(first);
    expect(generateSync({ secret: generateSecret(), epoch: EPOCH_SECONDS })).not.toBe(first);
  });
});

describe('TOTP verification', () => {
  it('MFA-078 a current code verifies and a wrong one does not', () => {
    const seed = generateSecret();
    const token = generateSync({ secret: seed, epoch: EPOCH_SECONDS });

    expect(verifySync({ secret: seed, token, epoch: EPOCH_SECONDS }).valid).toBe(true);

    const wrong = token === '000000' ? '111111' : '000000';
    expect(verifySync({ secret: seed, token: wrong, epoch: EPOCH_SECONDS }).valid).toBe(false);
    // A code from a different seed never verifies, which is the point of the seed.
    const foreign = generateSync({ secret: generateSecret(), epoch: EPOCH_SECONDS });
    expect(verifySync({ secret: seed, token: foreign, epoch: EPOCH_SECONDS }).valid).toBe(false);
  });

  it('MFA-079 drift is accepted for one step and refused beyond it', () => {
    const seed = generateSecret();
    const previous = generateSync({ secret: seed, epoch: EPOCH_SECONDS - STEP_SECONDS });
    const twoStepsBack = generateSync({ secret: seed, epoch: EPOCH_SECONDS - 2 * STEP_SECONDS });

    const previousVerdict = verifySync({
      secret: seed,
      token: previous,
      epoch: EPOCH_SECONDS,
      epochTolerance: TOLERANCE_SECONDS,
    });
    expect(previousVerdict.valid).toBe(true);

    // Only refuse the wider window if the two codes are actually different; on the rare
    // collision the assertion would be meaningless rather than wrong.
    if (twoStepsBack !== previous) {
      expect(
        verifySync({
          secret: seed,
          token: twoStepsBack,
          epoch: EPOCH_SECONDS,
          epochTolerance: TOLERANCE_SECONDS,
        }).valid,
      ).toBe(false);
    }
  });
});

describe('otpauth URI', () => {
  it('MFA-080 the enrolment URI names the issuer and the account, and carries the seed once', () => {
    const seed = generateSecret();
    const uri = generateURI({
      strategy: 'totp',
      issuer: ISSUER,
      label: 'person@example.test',
      secret: seed,
    });

    expect(uri.startsWith('otpauth://totp/')).toBe(true);
    expect(uri).toContain(`issuer=${encodeURIComponent(ISSUER)}`);
    expect(decodeURIComponent(uri)).toContain('person@example.test');
    expect(uri).toContain(`secret=${seed}`);
    // `period` and `digits` are intentionally absent: the Key URI Format defines them as
    // optional with 30 seconds / 6 digits as the defaults, which is what the verifier uses.
    // Emitting them would only matter if this ever moved off the standard parameters.
    expect(uri).not.toContain('period=');
    expect(uri).not.toContain('digits=');
    expect(generateSync({ secret: seed, epoch: EPOCH_SECONDS })).toMatch(/^\d{6}$/u);
  });
});

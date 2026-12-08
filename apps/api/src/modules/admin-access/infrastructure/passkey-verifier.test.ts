import { describe, expect, test } from 'bun:test';
import { AdminWebAuthnAssertionSchema } from '@1minitman/contracts';
import { softwareAuthenticator } from '../software-authenticator.test-support';
import { createPasskeyVerifier, PASSKEY_ALGORITHMS } from './passkey-verifier';

// GAP-MOD01-23: the API offers only algorithms whose signatures fit the assertion schema, so a
// passkey that enrols can always sign in. A library default must not widen the offer.

/** The largest signature, in bytes, each offered COSE algorithm can produce. */
const MAX_SIGNATURE_BYTES: Record<number, number> = {
  [-8]: 64, // EdDSA (Ed25519)
  [-7]: 72, // ES256, DER-encoded
  [-257]: 1024, // RS256, up to an 8192-bit key
};

const assertionWithSignature = (chars: number) => ({
  id: 'AA',
  rawId: 'AA',
  type: 'public-key' as const,
  response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'A'.repeat(chars) },
});

describe('passkey algorithms (GAP-MOD01-23)', () => {
  test('registration offers exactly EdDSA, ES256 and RS256, in that order', async () => {
    const verifier = createPasskeyVerifier('http://localhost:5173');
    const { options } = await verifier!.registrationOptions({
      adminId: '00000000-0000-4000-8000-000000000001',
      email: 'someone@console.test',
      exclude: [],
    });
    const offered = (options as { pubKeyCredParams: { alg: number }[] }).pubKeyCredParams;
    expect(offered.map((p) => p.alg)).toEqual([-8, -7, -257]);
    expect(offered.map((p) => p.alg)).toEqual([...PASSKEY_ALGORITHMS]);
  });

  test("every offered algorithm's largest signature passes the assertion schema", () => {
    for (const alg of PASSKEY_ALGORITHMS) {
      const bytes = MAX_SIGNATURE_BYTES[alg];
      expect(bytes).toBeDefined();
      const chars = Math.ceil((bytes! * 4) / 3);
      expect(AdminWebAuthnAssertionSchema.safeParse(assertionWithSignature(chars)).success).toBe(
        true,
      );
    }
  });

  test('an ML-DSA-44 signature (2,420 bytes) is over the bound, so ML-DSA is not offered', () => {
    const chars = Math.ceil((2420 * 4) / 3);
    expect(AdminWebAuthnAssertionSchema.safeParse(assertionWithSignature(chars)).success).toBe(
      false,
    );
    expect(PASSKEY_ALGORITHMS).not.toContain(-48);
  });

  const ORIGIN = 'http://localhost:5173';
  const register = async (algorithm: 'ES256' | 'ML-DSA-44') => {
    const verifier = createPasskeyVerifier(ORIGIN)!;
    const { challenge } = await verifier.registrationOptions({
      adminId: '00000000-0000-4000-8000-000000000002',
      email: 'someone@console.test',
      exclude: [],
    });
    return verifier.verifyRegistration({
      response: softwareAuthenticator(ORIGIN, algorithm).register({ challenge }),
      challenge,
    });
  };

  test('registration accepts an offered algorithm (ES256)', async () => {
    expect(await register('ES256')).not.toBeNull();
  });

  test('registration refuses an ML-DSA-44 passkey, so none can enrol and then fail to sign in', async () => {
    expect(await register('ML-DSA-44')).toBeNull();
  });
});

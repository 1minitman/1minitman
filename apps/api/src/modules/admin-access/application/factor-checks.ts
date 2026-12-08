import type { FieldCipher } from '../../../platform/crypto';
import { matchTotp } from '../domain/totp';
import type {
  Caller,
  PasskeyVerifier,
  SignInFactor,
  SignInRepository,
  SignInState,
} from './sign-in-ports';

// The second-factor checks shared by sign-in (MOD-01-API-04b, -04c) and step-up (MOD-01-API-05).

/** What a check gives: the factor that passed, or the failure reason for the record. */
export type CheckResult = { factorId: string | null; signCount?: number } | string;

export const TOTP_SECRET_COLUMN = 'admin_mfa_factors.totp_secret_enc';

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * Rule 12: a code from the factor's app, ±1 step, each step usable once. Throws
 * `FieldEncryptionError` when the secret cannot be read.
 */
export const checkTotp = async (
  deps: { cipher: FieldCipher; state: Pick<SignInState, 'claimTotpStep'>; now: Date },
  factors: SignInFactor[],
  factorId: string,
  code: string,
): Promise<CheckResult> => {
  const factor = factors.find((f) => f.id === factorId && f.kind === 'totp' && f.totpSecretEnc);
  if (!factor) return 'wrong_totp';
  const secret = await deps.cipher.decrypt(TOTP_SECRET_COLUMN, factor.id, factor.totpSecretEnc!);
  try {
    const step = matchTotp(secret, code, deps.now);
    if (step === null) return 'wrong_totp';
    return (await deps.state.claimTotpStep(factor.id, step))
      ? { factorId: factor.id }
      : 'wrong_totp';
  } finally {
    secret.fill(0);
  }
};

/**
 * Rule 13: the assertion, with user verification, against a challenge used once. A counter that
 * did not go up refuses and raises `passkey_anomaly`; 0 on both sides is an authenticator
 * without a counter.
 */
export const checkPasskey = async (
  deps: {
    verifier: PasskeyVerifier;
    repository: Pick<SignInRepository, 'passkeyAnomaly'>;
    caller: Caller;
  },
  adminId: string,
  factors: SignInFactor[],
  challenge: string | null,
  response: unknown,
): Promise<CheckResult> => {
  if (!challenge) return 'passkey_no_challenge';
  const id = deps.verifier.credentialIdOf(response);
  const factor = id
    ? factors.find((f) => f.kind === 'webauthn' && f.passkey && sameBytes(f.passkey.id, id))
    : undefined;
  if (!factor?.passkey) return 'wrong_passkey';
  const verified = await deps.verifier.verifyAuthentication({
    response,
    challenge,
    credential: factor.passkey,
  });
  if (!verified) return 'wrong_passkey';
  const stored = factor.passkey.signCount;
  const received = verified.signCount;
  if ((stored > 0 || received > 0) && received <= stored) {
    await deps.repository.passkeyAnomaly({
      caller: deps.caller,
      adminId,
      factorId: factor.id,
      stored,
      received,
    });
    return 'passkey_sign_count';
  }
  return { factorId: factor.id, signCount: received };
};

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { PasskeyCredential, PasskeyVerifier } from '../application/sign-in-ports';

// WebAuthn through `@simplewebauthn/server` (1MM-RES-01 §11; MOD-01-API-04c, rule 13).

/** The relying-party name shown by the authenticator. */
export const PASSKEY_RP_NAME = '1minitman admin';
/**
 * The COSE algorithms offered and accepted (GAP-MOD01-23): EdDSA, ES256, RS256. Passed
 * explicitly, because the library's default adds ML-DSA whenever the runtime supports it, and an
 * ML-DSA signature (2,420 bytes and up) is larger than the assertion schema's `signature` bound,
 * so such a passkey would enrol and then never sign in. Widen this only with that bound.
 */
export const PASSKEY_ALGORITHMS: readonly number[] = [-8, -7, -257];
/** **Recommendation** (GAP-MOD01-16): the browser's own ceremony time-out. */
export const PASSKEY_TIMEOUT_MS = 120_000;

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const fromB64url = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));
const descriptor = (c: PasskeyCredential) => ({ id: b64url(c.id), transports: c.transports });

/**
 * A verifier for the console at `origin` (`https://admin.<domain>`), whose host is the
 * relying-party id; null when no origin is set (passkeys off, TOTP still works).
 */
export const createPasskeyVerifier = (origin: string): PasskeyVerifier | null => {
  if (!origin) return null;
  const rpID = new URL(origin).hostname;
  return {
    async authenticationOptions(allow) {
      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: allow.map(descriptor),
        userVerification: 'required',
        timeout: PASSKEY_TIMEOUT_MS,
      });
      return { options, challenge: options.challenge };
    },
    credentialIdOf(response) {
      const id = (response as { id?: unknown } | null)?.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
      return fromB64url(id);
    },
    async verifyAuthentication({ response, challenge, credential }) {
      try {
        const result = await verifyAuthenticationResponse({
          response: response as AuthenticationResponseJSON,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          // Counter 0 here: the library would throw on a regression; the use case compares
          // the counters itself so it can raise the alert (rule 13).
          credential: {
            ...descriptor(credential),
            publicKey: new Uint8Array(credential.publicKey),
            counter: 0,
          },
          requireUserVerification: true,
        });
        if (!result.verified || !result.authenticationInfo.userVerified) return null;
        return { signCount: result.authenticationInfo.newCounter };
      } catch {
        return null;
      }
    },
    async registrationOptions({ adminId, email, exclude }) {
      const options = await generateRegistrationOptions({
        rpName: PASSKEY_RP_NAME,
        rpID,
        userName: email,
        userID: new Uint8Array(Buffer.from(adminId.replaceAll('-', ''), 'hex')),
        excludeCredentials: exclude.map(descriptor),
        attestationType: 'none',
        supportedAlgorithmIDs: [...PASSKEY_ALGORITHMS],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        timeout: PASSKEY_TIMEOUT_MS,
      });
      return { options, challenge: options.challenge };
    },
    async verifyRegistration({ response, challenge }) {
      try {
        const result = await verifyRegistrationResponse({
          response: response as RegistrationResponseJSON,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
          supportedAlgorithmIDs: [...PASSKEY_ALGORITHMS],
        });
        if (!result.verified) return null;
        const { credential, aaguid } = result.registrationInfo;
        return {
          id: fromB64url(credential.id),
          publicKey: new Uint8Array(credential.publicKey),
          signCount: credential.counter,
          transports: credential.transports ?? [],
          aaguid: aaguid === '00000000-0000-0000-0000-000000000000' ? null : aaguid,
        };
      } catch {
        return null;
      }
    },
  };
};

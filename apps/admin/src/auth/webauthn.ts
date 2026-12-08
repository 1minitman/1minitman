import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';

/** Whether this browser can use a passkey at all. */
export const passkeysSupported = () => browserSupportsWebAuthn();

export type PasskeyFailure = 'cancelled' | 'unsupported' | 'duplicate' | 'failed';

/** Thrown when the browser's passkey prompt did not produce a credential. */
export class PasskeyError extends Error {
  constructor(public readonly failure: PasskeyFailure) {
    super(failure);
    this.name = 'PasskeyError';
  }
}

// The browser reports a dismissed prompt, a timeout and a refusal all as NotAllowedError.
const classify = (error: unknown): PasskeyFailure => {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') return 'cancelled';
  if (name === 'NotSupportedError') return 'unsupported';
  if (name === 'InvalidStateError') return 'duplicate';
  return 'failed';
};

/** The passkey prompt for sign-in and step-up: returns the assertion for the API. */
export const askForPasskey = async (options: unknown) => {
  if (!passkeysSupported()) throw new PasskeyError('unsupported');
  try {
    return await startAuthentication({
      optionsJSON: options as PublicKeyCredentialRequestOptionsJSON,
    });
  } catch (error) {
    throw new PasskeyError(classify(error));
  }
};

/** The passkey prompt for adding one: returns the attestation for the API. */
export const createPasskey = async (options: unknown) => {
  if (!passkeysSupported()) throw new PasskeyError('unsupported');
  try {
    return await startRegistration({
      optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
    });
  } catch (error) {
    throw new PasskeyError(classify(error));
  }
};

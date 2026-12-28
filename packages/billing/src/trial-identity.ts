// The trial identity key (MOD-10-API-06, P-0513, TRX-300 keyed; api-coordinator 15 Dec 2026).
// HMAC-SHA256 under the server secret TRIAL_IDENTITY_KEY of a fixed context and the member's live
// face dedupe fingerprint: the same person across accounts, never the fingerprint itself, and not
// recomputable from the database (the key is kept after erasure). It is computed here, never in
// SQL, so the secret never enters the database. The fingerprint is never logged or put in errors.
import { createHash, createHmac } from 'node:crypto';

export const TRIAL_IDENTITY_CONTEXT = '1minitman.trial.v1:';

export interface TrialIdentitySettings {
  /** TRIAL_IDENTITY_KEY; empty when unset. */
  secret: string;
  /** APP_ENV. */
  appEnv: string;
}

/**
 * The 32-byte key, or null: no fingerprint, or no secret outside local (the web trial then answers
 * 503 and a store trial is flagged `identity_unavailable`). On `local` without the secret it is the
 * unkeyed sha256 of the same message (GAP-MOD10-96). Staging used to take that fallback too; since
 * P-1162 (TRX-936) it behaves as production, and both services refuse to start without the key there.
 */
export const trialIdentityKey = (
  fingerprint: Uint8Array | null | undefined,
  { secret, appEnv }: TrialIdentitySettings,
): Buffer | null => {
  if (!fingerprint || fingerprint.length === 0) return null;
  const message = Buffer.concat([
    Buffer.from(TRIAL_IDENTITY_CONTEXT, 'utf8'),
    Buffer.from(fingerprint),
  ]);
  const key = secret.trim();
  if (key) return createHmac('sha256', key).update(message).digest();
  if (appEnv !== 'local') return null;
  return createHash('sha256').update(message).digest();
};

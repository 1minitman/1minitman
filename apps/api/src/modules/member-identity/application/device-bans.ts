import { ProblemError } from '../../../platform/errors';

// A17 device bans enforced at sign-in and sign-up (P-0864, TRX-638; closes GAP-MOD09-68; [ADM A17];
// MOD-09's device ban, `risk_devices.banned_at`, keyed by the SHA-256 of the app's install id, the
// same hash as `devices.fingerprint_hash`). A banned device is refused with `device_unavailable`
// (403), which says nothing of a ban (coordinator, 22 Dec 2026): not `integrity_failed`, whose
// "update the app" invites the reinstall that makes a new install id. A reinstall still evades a ban
// (GAP-MOD09-97, the owner's decision on a stronger device signal).

export interface DeviceBans {
  /** Whether the device of this fingerprint hash (64 hex characters) is banned. */
  isBanned(fingerprintHash: string): Promise<boolean>;
}

/**
 * Refuses a banned device before anything else on an auth path: no code is sent, no counter is
 * touched and no account is looked up for it.
 */
export const refuseBannedDevice = async (bans: DeviceBans, fingerprintHash: string) => {
  if (await bans.isBanned(fingerprintHash)) throw new ProblemError('device_unavailable');
};

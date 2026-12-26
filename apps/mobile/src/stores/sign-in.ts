import { create } from 'zustand';
import type { LinkRequired, Provider } from '@/lib/auth/oauth';
import type { PhoneCodeSent, ResetStarted, ResetToken } from '@/lib/auth/recovery';
import type { CodeChannel, CodeSent } from '@/lib/auth/sign-in';

/**
 * One sign-in in progress across L1, L2, L3 and L4 (MOD-03-MOB-06), a password reset across R1 to
 * R4 and a phone sign-in across P1 and L3 (MOD-03-MOB-07). In memory only: pending and reset
 * tokens are single use and short-lived, so nothing here is written to disk, and a cold start
 * begins at L1 again. The e-mail stays so L1 and R1 keep it after a wrong password (L1·E) or a
 * back step; a password never leaves its screen.
 */
interface SignInState {
  email: string;
  /** Set while an unseen device is being confirmed (L2, L3). */
  pending: { token: string; expiresAt: string; channels: CodeChannel[] } | null;
  /** The channel the code went by, and what the API answered (L3). */
  sent: { channel: CodeChannel; code: CodeSent } | null;
  /** Set while L3 takes a phone sign-in's code (P1): the number and its challenge. */
  phone: { e164: string; challengeId: string } | null;
  /** A password reset in progress: R2's code timing, then R3's token. */
  recovery: { started: ResetStarted | null; token: ResetToken | null };
  /** Why the reset started again at R1 (a spent token), shown there once. */
  recoveryNotice: string | null;
  /**
   * Why the sign-in started again at L1 or P1 (a spent or expired pending or link token, or an
   * expired code), shown there once (P-1028 (TRX-804) M5).
   */
  signInNotice: string | null;
  /** S2: the account a provider's e-mail belongs to, to prove before linking (MOD-03-MOB-04). */
  providerLink: { provider: Provider; link: LinkRequired } | null;
  /** S1·E: the provider whose login no account uses. */
  notLinked: Provider | null;
  /** A lockout's end, for X1. */
  lockedUntil: string | null;
  /** Whether the sign-in that just finished confirmed a new device (L4's notice). */
  newDevice: boolean;
  setEmail: (email: string) => void;
  confirmDevice: (pending: NonNullable<SignInState['pending']>) => void;
  codeSent: (channel: CodeChannel, code: CodeSent) => void;
  phoneCodeSent: (e164: string, sent: PhoneCodeSent) => void;
  resetStarted: (email: string, started: ResetStarted) => void;
  resetVerified: (token: ResetToken) => void;
  /** The token was spent or ran out: back to R1 with the reason. */
  resetEnded: (notice: string) => void;
  clearRecoveryNotice: () => void;
  /** The pending, link or phone sign-in can no longer finish: back to L1 or P1 with the reason. */
  signInEnded: (notice: string) => void;
  clearSignInNotice: () => void;
  linkProvider: (provider: Provider, link: LinkRequired) => void;
  providerNotLinked: (provider: Provider) => void;
  locked: (until: string) => void;
  signedIn: (newDevice: boolean) => void;
  reset: () => void;
}

const noRecovery = { started: null, token: null };

const initial = {
  email: '',
  pending: null,
  sent: null,
  phone: null,
  recovery: noRecovery,
  recoveryNotice: null,
  signInNotice: null,
  providerLink: null,
  notLinked: null,
  lockedUntil: null,
  newDevice: false,
};

export const useSignInStore = create<SignInState>()((set) => ({
  ...initial,
  setEmail: (email) => set({ email }),
  confirmDevice: (pending) => set({ pending, sent: null, phone: null }),
  codeSent: (channel, code) => set({ sent: { channel, code } }),
  // A phone code is a text message; the new challenge replaces any earlier one.
  phoneCodeSent: (e164, { challenge_id: challengeId, ...code }) =>
    set({ phone: { e164, challengeId }, pending: null, sent: { channel: 'sms', code } }),
  resetStarted: (email, started) =>
    set({ email, recovery: { started, token: null }, recoveryNotice: null }),
  resetVerified: (token) => set((state) => ({ recovery: { ...state.recovery, token } })),
  resetEnded: (recoveryNotice) => set({ recovery: noRecovery, recoveryNotice }),
  clearRecoveryNotice: () => set({ recoveryNotice: null }),
  signInEnded: (signInNotice) =>
    set({ signInNotice, pending: null, sent: null, phone: null, providerLink: null }),
  clearSignInNotice: () => set({ signInNotice: null }),
  linkProvider: (provider, link) => set({ providerLink: { provider, link }, notLinked: null }),
  providerNotLinked: (provider) => set({ notLinked: provider, providerLink: null }),
  locked: (lockedUntil) => set({ lockedUntil, pending: null, sent: null, phone: null }),
  // Pending and reset tokens are spent: only the e-mail and the notice flag remain.
  signedIn: (newDevice) =>
    set({
      newDevice,
      pending: null,
      sent: null,
      phone: null,
      recovery: noRecovery,
      providerLink: null,
      notLinked: null,
      lockedUntil: null,
      signInNotice: null,
    }),
  reset: () => set({ ...initial }),
}));

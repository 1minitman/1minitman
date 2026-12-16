import { create } from 'zustand';
import type { CodeChannel, CodeSent } from '@/lib/auth/sign-in';

/**
 * One sign-in in progress across L1, L2, L3 and L4 (MOD-03-MOB-06). In memory only: the pending
 * token is single use and short-lived, so nothing here is written to disk, and a cold start
 * begins at L1 again. The e-mail stays so L1 keeps it after a wrong password (L1·E) or a back
 * step; the password never leaves the L1 screen.
 */
interface SignInState {
  email: string;
  /** Set while an unseen device is being confirmed (L2, L3). */
  pending: { token: string; expiresAt: string; channels: CodeChannel[] } | null;
  /** The channel L2 sent the code by, and what the API answered (L3). */
  sent: { channel: CodeChannel; code: CodeSent } | null;
  /** A lockout's end, for X1. */
  lockedUntil: string | null;
  /** Whether the sign-in that just finished confirmed a new device (L4's notice). */
  newDevice: boolean;
  setEmail: (email: string) => void;
  confirmDevice: (pending: NonNullable<SignInState['pending']>) => void;
  codeSent: (channel: CodeChannel, code: CodeSent) => void;
  locked: (until: string) => void;
  signedIn: (newDevice: boolean) => void;
  reset: () => void;
}

const initial = { email: '', pending: null, sent: null, lockedUntil: null, newDevice: false };

export const useSignInStore = create<SignInState>()((set) => ({
  ...initial,
  setEmail: (email) => set({ email }),
  confirmDevice: (pending) => set({ pending, sent: null }),
  codeSent: (channel, code) => set({ sent: { channel, code } }),
  locked: (lockedUntil) => set({ lockedUntil, pending: null, sent: null }),
  // The pending token is spent: only the e-mail and the notice flag remain.
  signedIn: (newDevice) => set({ newDevice, pending: null, sent: null, lockedUntil: null }),
  reset: () => set({ ...initial }),
}));

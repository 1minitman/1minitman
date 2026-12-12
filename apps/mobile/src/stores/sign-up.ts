import { create } from 'zustand';

/**
 * What E1 hands E2 (MOD-03-MOB-03): the address the code went to and the times the API answered
 * (`resend_at`, `expires_at`). Memory only: nothing here is written to disk, and a cold start
 * goes back to E1.
 */
export interface SentCode {
  email: string;
  resendAt: string;
  expiresAt: string;
  /** The code's lifetime in minutes, from `expires_at` when it was sent. */
  minutes: number;
}

interface SignUpState {
  sent: SentCode | null;
  setSent: (sent: SentCode) => void;
  clear: () => void;
}

export const useSignUpStore = create<SignUpState>()((set) => ({
  sent: null,
  setSent: (sent) => set({ sent }),
  clear: () => set({ sent: null }),
}));

import type { MeSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { create } from 'zustand';

type Me = z.infer<typeof MeSchema>;

/** What the guards need to know about the signed-in member (`GET /v1/me`). */
export type SessionMember = Pick<
  Me,
  'id' | 'status' | 'onboarding_step' | 'onboarding_completed_at' | 'locale'
> &
  /** For greetings such as L4's "Welcome back, {name}" (MOD-03-MOB-06); never shown to others. */
  Partial<Pick<Me, 'first_name'>>;

/**
 * Who is signed in. The access token (15 minutes) lives in memory only and is never written to
 * disk; a cold start uses the refresh token in secure storage (1MM-STD-12 section 3.1). The auth
 * client (`lib/auth`, MOD-03-MOB-01) writes here and the API client reads from here.
 */
interface SessionState {
  accessToken: string | null;
  /** When the access token stops working, in epoch milliseconds; null when unknown. */
  accessTokenExpiresAt: number | null;
  member: SessionMember | null;
  setAccessToken: (token: string, expiresAt?: number | null) => void;
  setMember: (member: SessionMember) => void;
  clear: () => void;
}

export const useSessionStore = create<SessionState>()((set) => ({
  accessToken: null,
  accessTokenExpiresAt: null,
  member: null,
  setAccessToken: (accessToken, expiresAt = null) =>
    set({ accessToken, accessTokenExpiresAt: expiresAt }),
  setMember: (member) => set({ member }),
  clear: () => set({ accessToken: null, accessTokenExpiresAt: null, member: null }),
}));

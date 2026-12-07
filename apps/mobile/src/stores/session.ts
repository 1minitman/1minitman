import { create } from 'zustand';

/**
 * Who is signed in. The access token (15 minutes) lives in memory only and is never written to
 * disk; a cold start uses the refresh token in secure storage (1MM-STD-12 section 3.1).
 * Sign-in, refresh and sign-out are built by the auth module (MOD-03); this is the place they
 * write to and the API client reads from.
 */
interface SessionState {
  accessToken: string | null;
  setAccessToken: (token: string) => void;
  clear: () => void;
}

export const useSessionStore = create<SessionState>()((set) => ({
  accessToken: null,
  setAccessToken: (accessToken) => set({ accessToken }),
  clear: () => set({ accessToken: null }),
}));

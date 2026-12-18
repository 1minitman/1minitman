import { create } from 'zustand';

/**
 * Members D1 should no longer show because the member dealt with them elsewhere: reacted to or
 * hid them from D4 (P-0678). Kept for the app's run only; the server leaves them out of the next
 * deck it serves anyway.
 */
interface DeckState {
  gone: ReadonlySet<string>;
  done: (userId: string) => void;
  /** At sign-out: the next member starts with nothing skipped. */
  reset: () => void;
}

export const useDeckStore = create<DeckState>()((set) => ({
  gone: new Set(),
  done: (userId) => set((state) => ({ gone: new Set(state.gone).add(userId) })),
  reset: () => set({ gone: new Set() }),
}));

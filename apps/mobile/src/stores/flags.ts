import { create } from 'zustand';

/**
 * The public feature flags the shell reads, by their `feature_flags` key. The values here are
 * what the app shows before it has been told anything: the Groups tab is visible, and calls are
 * off (`calls.enabled`, a kill switch that stays off until the owner turns it on, OD-20). The
 * configuration (`lib/config.ts`, P-0714) writes the values `GET /v1/config` returns, from its
 * cache at launch and from each answer; nothing in this file calls the API.
 */
export interface ShellFlags {
  'groups.enabled': boolean;
  /** MF4 and D9's call button (P-0816): hidden while off; calls themselves come after launch. */
  'calls.enabled': boolean;
  /** MF6 Spotlight (P-0910): unreachable while off; off until the configuration says on. */
  'spotlight.enabled': boolean;
  /**
   * A5 (P-0946): off, sign-ups are paused and A5 offers none (the API refuses them too,
   * `registration_closed`); open until the configuration says otherwise.
   */
  'registration.open': boolean;
  /**
   * P-1110 (TRX-884; MOD-10, survey P-1097/P-1109): the in-app link to the web checkout, only
   * where the stores allow it. Off, the app offers no web purchase at all.
   */
  'payments.flutterwave_link_out': boolean;
}

export const FLAG_DEFAULTS: ShellFlags = {
  'groups.enabled': true,
  'calls.enabled': false,
  'spotlight.enabled': false,
  'registration.open': true,
  'payments.flutterwave_link_out': false,
};

interface FlagsState {
  flags: ShellFlags;
  /** Only the flags named are changed; a flag the answer leaves out keeps its value. */
  setFlags: (flags: Partial<ShellFlags>) => void;
  reset: () => void;
}

export const useFlagsStore = create<FlagsState>()((set) => ({
  flags: FLAG_DEFAULTS,
  setFlags: (flags) => set((state) => ({ flags: { ...state.flags, ...flags } })),
  reset: () => set({ flags: FLAG_DEFAULTS }),
}));

export const useFlag = (key: keyof ShellFlags): boolean =>
  useFlagsStore((state) => state.flags[key]);

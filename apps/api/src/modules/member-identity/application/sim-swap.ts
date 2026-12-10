import type { Logger } from '../../../platform/logger';

/*
 * The SIM-swap signal of rule 15 (MOD-03-API-followup-sim-swap-signal, P-0217; GAP-MOD03-77).
 *
 * A number "turns off on a detected SIM swap" [TR §13.2]: phone sign-in asks the signal before a
 * code leaves, and again before the session opens; a swap turns the number's sign-in off
 * (`sim_swap_detected_at`, `sign_in_enabled = false`). A number change consults the same port
 * when it is built.
 *
 * No vendor is chosen (GAP-MOD03-77, PLACEHOLDER), so there is no adapter that detects anything.
 * `SIM_SWAP_SIGNAL` picks one of two stand-ins:
 * - `off` (default): no signal; phone sign-in behaves exactly as without this port.
 * - `console`: every check is logged, without the number, and none finds a swap. Refused in
 *   production by the environment schema.
 *
 * Production signs nobody in by phone while no vendor answers (stance (a), coordinator, 10 Dec
 * 2026): `phoneSignInBlocked`. Only an adapter that names a vendor lifts the block; no flag does.
 */

/** Answers whether the number's SIM was swapped recently, by the vendor's own measure. */
export interface SimSwapSignal {
  /** The vendor that answers, or null for a stand-in that detects nothing. */
  readonly vendor: string | null;
  /** True on a recent swap. Throws when the vendor cannot answer: the caller fails closed. */
  recentSwap(e164: string): Promise<boolean>;
}

/** `SIM_SWAP_SIGNAL` (`config/env.ts`). */
export type SimSwapSignalMode = 'off' | 'console';

/** Logs each check (the last two digits only) and finds no swap. Never a vendor. */
export const consoleSimSwapSignal = (logger: Logger): SimSwapSignal => ({
  vendor: null,
  recentSwap: (e164) => {
    logger.info('SIM-swap check (console stand-in): no swap', { number: `…${e164.slice(-2)}` });
    return Promise.resolve(false);
  },
});

/** The signal `SIM_SWAP_SIGNAL` names; `off` is none at all. */
export const simSwapSignalFor = (
  mode: SimSwapSignalMode,
  logger: Logger,
): SimSwapSignal | undefined => (mode === 'console' ? consoleSimSwapSignal(logger) : undefined);

/**
 * Production refuses phone sign-in until a vendor answers (GAP-MOD03-77). Every other
 * environment keeps it as it is.
 */
export const phoneSignInBlocked = (appEnv: string, signal: SimSwapSignal | undefined): boolean =>
  appEnv === 'production' && !signal?.vendor;

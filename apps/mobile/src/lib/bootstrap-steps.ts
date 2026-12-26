import { session } from './auth/session';
import { configStep } from './config';

/**
 * One thing the app must do before its first screen. `run` gets a signal that ends when the
 * attempt is replaced or takes longer than the request timeout; a step passes it to its request.
 * A step that throws `no_connection` or `timeout` shows the offline screen (A0·E); any other
 * failure shows the start-up error with "Try again".
 */
export interface BootstrapStep {
  /** For logs and tests, such as "config". */
  name: string;
  run: (signal: AbortSignal) => Promise<void>;
}

/**
 * MOD-03-MOB-01: a stored refresh token becomes the member's session again, so the first screen
 * is chosen by their account status. No answer shows the offline screen and keeps the token; a
 * session the server has ended leaves the device signed out.
 */
export const sessionStep: BootstrapStep = {
  name: 'session',
  run: async (signal) => {
    await session.restore(signal);
  },
};

/**
 * Every start-up step. They run side by side (P-1101); this order decides which failure is shown
 * when more than one fails (after a blocking OB1 state, which always wins). The list is written here, in code, on purpose: a
 * step added at run time could arrive after the splash had already finished and be skipped
 * without anyone noticing. A module adds its step by importing it into this array.
 *
 * The configuration comes first (MOD-02-MOB-01, P-0714): its flags and limits are known before
 * any screen, and its call is unsigned, made before the session is restored.
 */
export const BOOTSTRAP_STEPS: readonly BootstrapStep[] = [configStep, sessionStep];

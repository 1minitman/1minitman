import { ProblemError } from '../../../platform/errors';
import type { NumberTypeLookup } from '../application/phone-step-ports';

/**
 * PLACEHOLDER (GAP-MOD06-14): no number-type lookup vendor is chosen. Outside production every
 * number is `unknown` and accepted (rule 5 cannot refuse VoIP yet); in production the phone step
 * answers 503 until the owner picks a vendor and an adapter replaces this one.
 */
export const placeholderNumberLookup = (appEnv: string): NumberTypeLookup => ({
  lookup: () =>
    appEnv === 'production'
      ? Promise.reject(new ProblemError('dependency_unavailable'))
      : Promise.resolve({ type: 'unknown', carrier: null }),
});

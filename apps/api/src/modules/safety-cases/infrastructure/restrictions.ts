import { ProblemError } from '../../../platform/errors';
import type { RestrictionPort } from '../application/ports';

/**
 * PLACEHOLDER (GAP-MOD09-40): MOD-05's restrict, suspend and ban commands (#395, #403) are not on
 * `develop`, so a case decision that sanctions a member answers 503 `dependency_unavailable` and
 * changes nothing (the transaction rolls back). Swap this for an adapter over MOD-05's commands
 * when they merge. It refuses the same way in every environment: no sanction is faked.
 */
export const unavailableRestrictions: RestrictionPort = {
  apply() {
    return Promise.reject(
      new ProblemError('dependency_unavailable', {
        detail: 'Sanctions from a case are not available yet. Dismiss or escalate instead.',
      }),
    );
  },
};

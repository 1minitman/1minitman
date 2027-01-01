import { errorLabel, type Logger } from '../../../platform/logger';

/** Attempts at the deny-list write after a revoke commits (P-1395). */
export const DENY_ATTEMPTS = 3;

/**
 * Puts revoked sessions on the Redis deny list after the revoking transaction commits (P-1395,
 * TRX-1170; P-1390's audit). The database revoke is the authority: the member guard's status read
 * and the realtime gateway refuse a revoked session whatever the deny list says, so the deny list
 * is only the fast path and its write never holds a member transaction open. It is tried up to
 * `DENY_ATTEMPTS` times; if every attempt fails the error is logged and the request still
 * succeeds, since the sessions are already refused.
 */
export const denyAfterCommit = async (
  deny: (sessionIds: string[]) => Promise<void>,
  sessionIds: string[],
  logger: Pick<Logger, 'error'> | undefined,
  what: string,
): Promise<boolean> => {
  if (sessionIds.length === 0) return true;
  let last: unknown;
  for (let attempt = 1; attempt <= DENY_ATTEMPTS; attempt += 1) {
    try {
      await deny(sessionIds);
      return true;
    } catch (error) {
      last = error;
    }
  }
  logger?.error(`session deny list not written after ${what}; the database revoke refuses them`, {
    error: errorLabel(last),
    sessions: sessionIds.length,
  });
  return false;
};

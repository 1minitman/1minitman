import type { Tx } from '@1minitman/db';
import type { SQL } from 'drizzle-orm';

// A new `users` row for an e-mail that may already have a live account (sign-up and OAuth).
// `ON CONFLICT (email)` would need SELECT on `users.email`, which the member API login does not
// hold (P-0459, TRX-251), so the insert runs in a savepoint and a duplicate of the live-account
// index (`uq_users_email`) reads as "taken", as DO NOTHING did. Any other error is raised.

export const LIVE_EMAIL_INDEX = 'uq_users_email';

/** The violated constraint's name, from the driver's error or drizzle's wrapper of it. */
export const constraintOf = (error: unknown): string | undefined => {
  const e = error as { constraint_name?: string; cause?: { constraint_name?: string } } | null;
  return e?.cause?.constraint_name ?? e?.constraint_name;
};

/** The insert's returned rows, or none when the e-mail already has a live account. */
export const insertUnlessEmailTaken = async <T extends Record<string, unknown>>(
  tx: Tx,
  insert: SQL,
): Promise<T[]> => {
  try {
    return [...(await tx.transaction((savepoint) => savepoint.execute<T>(insert)))] as T[];
  } catch (error) {
    if (constraintOf(error) === LIVE_EMAIL_INDEX) return [];
    throw error;
  }
};

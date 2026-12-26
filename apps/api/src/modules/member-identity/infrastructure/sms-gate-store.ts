import type { Database } from '@1minitman/db';
import type { Logger } from '../../../platform/logger';
import type { SmsCapReached } from '../application/sms-gate';
import { sql } from 'drizzle-orm';
import { countryOfNumber } from './credential-store';

/** P-1051 (TRX-827): the SMS gate's country of a number, by `countries.dial_code` (0278). */
export const postgresNumberCountry =
  (database: Database) =>
  async (e164: string): Promise<string | null> => {
    const [row] = await database.db.execute<{ iso2: string | null }>(
      sql`SELECT ${countryOfNumber(e164)} AS iso2`,
    );
    return row?.iso2 ?? null;
  };

/**
 * P-1051 (TRX-827): the ops notice when a paid-text cap is reached (`raise_sms_cap_alert`, 0321),
 * to the admins who hold `jobs.read`; the database dedupes by cap, subject and window start. A
 * failure is logged, never thrown: the member's answer does not wait on it.
 */
export const postgresSmsCapAlert =
  (database: Database, logger: Pick<Logger, 'error' | 'warn'>) =>
  async (cap: SmsCapReached): Promise<void> => {
    logger.warn('paid-text cap reached', { policy: cap.policy, subject: cap.subject });
    try {
      await database.db.execute(
        sql`SELECT raise_sms_cap_alert(${cap.policy}, ${cap.subject}, ${cap.windowStart.toISOString()}::timestamptz)`,
      );
    } catch (error) {
      logger.error('paid-text cap notice not raised', {
        policy: cap.policy,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

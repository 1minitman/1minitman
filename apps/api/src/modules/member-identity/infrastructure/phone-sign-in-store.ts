import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { PhoneAccount, PhoneSignInStore } from '../application/phone-sign-in';
import type { AccountStatus } from '../application/sign-in';

// The rows of phone sign-in (MOD-03-API-07) [SQL]: a number signs its member in only when it is
// the member's current number, verified, `sign_in_enabled` and without a SIM swap, and the account
// is not deleted (GAP-MOD03-37, -67).

type Row = {
  id: string;
  status: string;
  onboarding_step: number | null;
  locale: string;
  e164: string;
};

const SIGNS_IN = sql`p.released_at IS NULL AND p.verified_at IS NOT NULL AND p.sign_in_enabled
                     AND p.sim_swap_detected_at IS NULL AND u.deleted_at IS NULL`;

const SELECT = sql`SELECT u.id::text AS id, u.status::text AS status, u.onboarding_step,
                          u.locale::text AS locale, p.e164
                     FROM phone_numbers p JOIN users u ON u.id = p.user_id`;

const toAccount = (row: Row | undefined): PhoneAccount | null =>
  row
    ? {
        id: row.id,
        status: row.status as AccountStatus,
        onboardingStep: row.onboarding_step,
        locale: row.locale as PhoneAccount['locale'],
        e164: row.e164,
      }
    : null;

export const createPhoneSignInStore = (database: Database): PhoneSignInStore => ({
  async accountByPhone(e164) {
    const [row] = await database.db.execute<Row>(
      sql`${SELECT} WHERE p.e164 = ${e164} AND ${SIGNS_IN}`,
    );
    return toAccount(row);
  },

  async accountById(tx: Tx, memberId) {
    const [row] = await tx.execute<Row>(
      sql`${SELECT} WHERE p.user_id = ${memberId}::uuid AND ${SIGNS_IN}`,
    );
    return toAccount(row);
  },

  async markSimSwap(memberId, e164) {
    // Both columns at once: the table refuses sign-in on a swapped number [SQL].
    await withMemberTx(database, memberId, (tx) =>
      tx.execute(sql`
        UPDATE phone_numbers SET sim_swap_detected_at = now(), sign_in_enabled = false
         WHERE user_id = ${memberId}::uuid AND e164 = ${e164} AND released_at IS NULL
           AND sim_swap_detected_at IS NULL`),
    );
  },
});

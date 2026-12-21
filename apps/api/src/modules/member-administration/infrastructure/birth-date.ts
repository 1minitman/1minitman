import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// MOD-05's birth-date write (P-0757; MOD-16 plan rule 28: "the edit itself is MOD-05's command";
// 1MM-DB-06 §6). Not reachable from `PATCH /members/{id}` (MOD-05 rule 8 keeps refusing a birth
// date there): MOD-16's rectification executor calls it inside its approved, audited transaction,
// after its own checks. `birth_date_locked_at` is kept, so the database's age check at the lock
// date stays exact.

/** The profile's birth date, locked, or null when the member has no profile. */
export const lockBirthDate = async (tx: Tx, memberId: string): Promise<string | null> => {
  const [row] = (await tx.execute(sql`
    SELECT birth_date::text AS birth_date FROM profiles
     WHERE user_id = ${memberId}::uuid FOR UPDATE`)) as unknown as { birth_date: string }[];
  return row?.birth_date ?? null;
};

/** Whether `date` makes the member at least 18 on the day the birth date was locked. */
export const adultAtLock = async (tx: Tx, memberId: string, date: string): Promise<boolean> => {
  const [row] = (await tx.execute(sql`
    SELECT age_years(${date}::date, (birth_date_locked_at AT TIME ZONE 'UTC')::date) >= 18 AS adult
      FROM profiles WHERE user_id = ${memberId}::uuid`)) as unknown as { adult: boolean }[];
  return row?.adult === true;
};

/** Sets the birth date; answers whether a profile row changed. */
export const rectifyBirthDate = async (
  tx: Tx,
  memberId: string,
  date: string,
): Promise<boolean> => {
  const changed = (await tx.execute(sql`
    UPDATE profiles SET birth_date = ${date}::date, updated_at = now()
     WHERE user_id = ${memberId}::uuid
     RETURNING 1`)) as unknown as unknown[];
  return changed.length === 1;
};

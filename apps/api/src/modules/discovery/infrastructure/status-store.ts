import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { StatusStore } from '../application/status';
import type { Presence } from '../domain/status';

// D2's two columns on `profiles` (MOD-07-API-07, P-0433): `presence_pref` and `status_note`
// (CHECK at most 40). `status_note_expires_at` is left alone: no source says when a note ends
// (GAP-MOD07-25).

export const postgresStatusStore = (database: Database): StatusStore => ({
  locale: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ locale: string }>(
        sql`SELECT locale::text AS locale FROM users WHERE id = ${memberId}::uuid`,
      );
      return row?.locale ?? 'en';
    }),
  save: (memberId, presence, note) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ presence: Presence; note: string | null }>(sql`
        UPDATE profiles SET presence_pref = ${presence}::presence_t, status_note = ${note}
         WHERE user_id = ${memberId}::uuid
         RETURNING presence_pref::text AS presence, status_note AS note`);
      if (!row) throw new ProblemError('illegal_state', { detail: 'There is no profile yet.' });
      return row;
    }),
  read: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ presence: Presence; note: string | null }>(sql`
        SELECT presence_pref::text AS presence, status_note AS note
          FROM profiles WHERE user_id = ${memberId}::uuid`);
      return row ?? null;
    }),
});

import type { MemberRevealField } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { remoteConfig } from '@1minitman/db/schema';
import { eq, sql } from 'drizzle-orm';
import { withAuditedAdminTx } from '../../admin-access';
import {
  MEMBER_PII_REVEAL_ACTION,
  PII_READ_PERMISSION,
  REVEAL_SECONDS_KEY,
  revealSeconds,
  type RevealInput,
  type RevealOutcome,
  type RevealStore,
} from '../application/reveal';
import { memberInScope } from './member-scope';

// The reveal on the admin pool (MOD-05-API-01). One transaction reads the member, checks scope,
// writes the audit row and reads the window; a member it may not show writes nothing.

/** A member's row as the reveal reads it. */
interface MemberRow extends Record<string, unknown> {
  email: string | null;
  phone: string | null;
  birth_date: string | null;
  first_name: string | null;
  last_name: string | null;
}

/**
 * The member's phone: the number they hold now (not released), the most recently verified first.
 * `phone_numbers` allows one account per number, not one number per account.
 */
const readMember = async (tx: Tx, memberId: string): Promise<MemberRow | undefined> => {
  const rows = await tx.execute<MemberRow>(sql`
    SELECT u.email::text AS email, u.first_name, u.last_name, p.birth_date::text AS birth_date,
           (SELECT n.e164::text FROM phone_numbers n
             WHERE n.user_id = u.id AND n.released_at IS NULL
             ORDER BY n.verified_at DESC NULLS LAST, n.created_at DESC
             LIMIT 1) AS phone
      FROM users u
      LEFT JOIN profiles p ON p.user_id = u.id
     WHERE u.id = ${memberId}::uuid`);
  return rows[0];
};

const valueOf = (row: MemberRow, field: MemberRevealField): string | null => {
  switch (field) {
    case 'email':
      return row.email;
    case 'phone':
      return row.phone;
    case 'birth_date':
      return row.birth_date;
    case 'first_name':
      return row.first_name;
    case 'last_name':
      return row.last_name;
  }
};

/** Thrown inside the transaction so it rolls back with nothing written. */
class NotRevealable extends Error {}

export const createRevealStore = (database: Database): RevealStore => ({
  async reveal({ context, memberId, fields }: RevealInput): Promise<RevealOutcome> {
    try {
      return await withAuditedAdminTx(database, context, async (tx, audit) => {
        // Rule 2 (the guard let a scoped grant in): unknown, erased or outside scope is 404.
        const inScope = await memberInScope(
          database,
          context.adminId,
          PII_READ_PERMISSION,
          memberId,
          tx,
        );
        const member = inScope ? await readMember(tx, memberId) : undefined;
        if (!member) throw new NotRevealable();
        // Rule 3: the row names the fields shown, never their values (`revealed`, DEC-054).
        await audit({
          action: MEMBER_PII_REVEAL_ACTION,
          targetType: 'users',
          targetId: memberId,
          revealed: fields,
        });
        const [window] = await tx
          .select({
            value: remoteConfig.value,
            min: remoteConfig.minValue,
            max: remoteConfig.maxValue,
          })
          .from(remoteConfig)
          .where(eq(remoteConfig.key, REVEAL_SECONDS_KEY))
          .limit(1);
        return {
          ok: true as const,
          values: Object.fromEntries(fields.map((field) => [field, valueOf(member, field)])),
          seconds: revealSeconds(window),
        };
      });
    } catch (error) {
      if (error instanceof NotRevealable) return { ok: false, code: 'not_found' };
      throw error;
    }
  },
});

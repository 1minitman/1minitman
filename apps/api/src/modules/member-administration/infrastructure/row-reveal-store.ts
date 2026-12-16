import type { Database, Tx } from '@1minitman/db';
import { remoteConfig } from '@1minitman/db/schema';
import { eq, sql } from 'drizzle-orm';
import { withAuditedAdminTx } from '../../admin-access';
import type {
  RowRevealInput,
  RowRevealOutcome,
  RowRevealStore,
} from '../application/member-360-ports';
import {
  MEMBER_PII_REVEAL_ACTION,
  PII_READ_PERMISSION,
  REVEAL_SECONDS_KEY,
  revealSeconds,
  type RevealDeniedCause,
} from '../application/reveal';
import { memberScope } from './member-scope';
import { recordRevealDenied } from './reveal-store';

// The row-level reveal on the admin pool (MOD-05-API-03a). One transaction checks scope, reads
// the row only when it is the member's, writes the audit row and reads the window; a member or a
// row it may not show writes nothing there, and then (MOD-05-API-03b, TRX-218) one
// `member.pii.reveal.denied` row naming the fields and the row, in a transaction of its own.

type Values = Record<string, string | null>;

/** The row's fields as stored, or undefined when the row is not the member's. */
const readRow = async (
  tx: Tx,
  memberId: string,
  request: RowRevealInput['request'],
): Promise<Values | undefined> => {
  if ('device_id' in request.target) {
    const rows = await tx.execute<{ last_ip: string | null }>(sql`
      SELECT host(d.last_ip) AS last_ip FROM devices d
       WHERE d.id = ${request.target.device_id}::uuid AND d.user_id = ${memberId}::uuid`);
    return rows[0];
  }
  const rows = await tx.execute<{ ip: string | null; user_agent: string | null }>(sql`
    SELECT host(r.ip) AS ip, r.user_agent FROM consent_records r
     WHERE r.id = ${request.target.consent_id}::uuid AND r.user_id = ${memberId}::uuid`);
  return rows[0];
};

/** Thrown inside the transaction so it rolls back with nothing written. */
class NotRevealable extends Error {
  constructor(readonly denial: RevealDeniedCause) {
    super(denial);
  }
}

export const createRowRevealStore = (database: Database): RowRevealStore => ({
  async reveal({ context, memberId, request }: RowRevealInput): Promise<RowRevealOutcome> {
    try {
      return await withAuditedAdminTx(database, context, async (tx, audit) => {
        // Rule 2: unknown, erased or outside scope is 404; so is a row of another member.
        const scope = await memberScope(
          database,
          context.adminId,
          PII_READ_PERMISSION,
          memberId,
          tx,
        );
        if (scope !== 'in_scope') throw new NotRevealable(scope);
        // A row of another member, or none, is `not_found` like an unknown member.
        const row = await readRow(tx, memberId, request);
        if (!row) throw new NotRevealable('not_found');
        // Rule 3: the row names the fields shown and the row they came from, never a value.
        await audit({
          action: MEMBER_PII_REVEAL_ACTION,
          targetType: 'users',
          targetId: memberId,
          before: null,
          after: { revealed: [...new Set(request.fields)].sort(), ...request.target },
          plain: ['revealed'],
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
          values: Object.fromEntries(
            request.fields.map((field) => [field, (row as Values)[field] ?? null]),
          ),
          seconds: revealSeconds(window),
        };
      });
    } catch (error) {
      if (!(error instanceof NotRevealable)) throw error;
      await recordRevealDenied(database, context, {
        memberId,
        fields: request.fields,
        cause: error.denial,
        target: request.target as Record<string, string>,
      });
      return { ok: false, code: 'not_found' };
    }
  },
});

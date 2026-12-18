import type { AdminSanctionOptions } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { suggestLadderStep } from '../../safety-ladder';
import type { MemberScope } from '../application/member-actions-ports';
import { parseSanctionDurations } from '../domain/sanctions';
import { allowedSanctionActions } from './sanction-store';

// `GET /admin/v1/members/{id}/sanction-options` (P-0695, TRX-472; GAP-MOD05-19): what the A11
// dialogs offer for one member, to a holder of any of the three sanction permissions. The reasons
// are the active `sanction` reasons with a member message (a sanction needs one, rule 15), each
// with the actions it allows (server-side: a `minor` reason is a ban only, P-0673) and the ladder's
// suggestion for this member (rule 26). No personal data; a read, not audited.

export const SANCTION_PERMISSIONS = ['users.restrict', 'users.suspend', 'users.ban'] as const;

export interface SanctionOptionsDeps {
  database: Database;
  scope: MemberScope;
  /** `safety.sanction_durations`, read per call. */
  durations: () => Promise<unknown>;
}

export const postgresSanctionOptions = ({ database, scope, durations }: SanctionOptionsDeps) => ({
  async read(adminId: string, memberId: string): Promise<AdminSanctionOptions> {
    // Rule 2: the member is in the scope of at least one of the admin's sanction permissions.
    let reachable = false;
    for (const permission of SANCTION_PERMISSIONS) {
      if (await scope.inScope(adminId, permission, memberId)) {
        reachable = true;
        break;
      }
    }
    if (!reachable) throw new ProblemError('not_found');
    const offered = parseSanctionDurations(await durations());
    // A plain read (nothing is written, so nothing is audited; MOD-01 rule 37 is for writes).
    const reasons = await database.db.transaction(async (tx) => {
      const rows = await tx.execute<{
        code: string;
        category: AdminSanctionOptions['reasons'][number]['category'];
        label_key: string;
        member_message_key: string;
        is_permanent: boolean;
      }>(sql`
        SELECT code, category, label_key, member_message_key, is_permanent FROM decision_reasons
         WHERE domain = 'sanction' AND is_active AND member_message_key IS NOT NULL
         ORDER BY sort, code`);
      const out: AdminSanctionOptions['reasons'] = [];
      for (const row of rows) {
        const suggestion = await suggestLadderStep(tx, memberId, row.code);
        out.push({
          ...row,
          allowed_actions: allowedSanctionActions(row.category),
          suggestion: suggestion ? { step: suggestion.step, prior: suggestion.prior } : null,
        });
      }
      return out;
    });
    return {
      reasons,
      durations: {
        restrict_hours: [...offered.restrictHours],
        suspend_days: [...offered.suspendDays],
      },
    };
  },
});

export type SanctionOptions = ReturnType<typeof postgresSanctionOptions>;

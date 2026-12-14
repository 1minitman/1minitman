import { withMemberTx, type Database } from '@1minitman/db';
import { translate } from '@1minitman/i18n';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { AgeCheckState, AgeCheckSubmitter } from '../application/ports';

// `submit_age_check()` (migration 0112) in the member's own transaction; its coded refusals become
// the contract's problems.

const REFUSALS: Record<string, () => ProblemError> = {
  MP101: () => new ProblemError('not_found'),
  MP102: () => new ProblemError('media_not_ready', { detail: 'the ID is still being processed' }),
  MP103: () => new ProblemError('illegal_state', { detail: 'no age check is waiting for an ID' }),
  MP104: () => new ProblemError('already_requested'),
};

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;

const iso = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string).toISOString();

export const postgresAgeCheckSubmitter = (database: Database): AgeCheckSubmitter => ({
  async submit(memberId, mediaId) {
    const title = translate('en', 'admin.safety.notification.age_check_submitted') as string;
    try {
      const [row] = await withMemberTx(database, memberId, (tx) =>
        tx.execute<Record<string, unknown>>(sql`
          SELECT status, due_at, submitted_at
            FROM submit_age_check(${memberId}::uuid, ${mediaId}::uuid, ${title})`),
      );
      return {
        status: row!.status as AgeCheckState['status'],
        due_at: iso(row!.due_at),
        submitted_at: iso(row!.submitted_at),
      };
    } catch (error) {
      const refusal = REFUSALS[codeOf(error) ?? ''];
      if (refusal) throw refusal();
      throw error;
    }
  },
});

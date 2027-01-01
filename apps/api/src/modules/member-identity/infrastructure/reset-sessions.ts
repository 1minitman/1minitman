import {
  allowIdle,
  forgetEndedSessionsPushTokens,
  withMemberTx,
  type Database,
} from '@1minitman/db';
import { denyListIdleMs } from '../../../platform/redis-timeouts';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { errorLabel, type Logger } from '../../../platform/logger';
import type { SessionEnder, SessionStarter } from '../application/password-reset';
import type { SessionTokens } from './token-sessions';

// The password reset's session ports (P-0998, TRX-773; MOD-03-API-05 rule 12, TRX-143 D) on the
// member token service. Before this the composition root wired none, so R3 answered 503 for
// every address. `endAll` ends every live session of the member as the password change's
// "sign out other sessions" does (`password-change.ts`), with no session kept: under the rows'
// lock it writes the deny list first, then the ended devices' push tokens go (GAP-MOD03-87) and
// the rows are revoked `password_changed`. A deny list that cannot be written answers 503 and
// rolls the transaction back, so no old session outlives a reset. `start` opens this device's
// session with `auth_method = reset`.

export const resetSessionPorts = (deps: {
  database: Database;
  tokens: SessionTokens;
  logger?: Logger;
}): { ender: SessionEnder; starter: SessionStarter } => ({
  ender: {
    async endAll(memberId) {
      await withMemberTx(deps.database, memberId, async (tx) => {
        const rows = await tx.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM sessions
           WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL
           FOR UPDATE`);
        const ids = rows.map((row) => row.id);
        if (ids.length === 0) return;
        // P-1390: the deny list writes one Redis command per session inside this transaction; P-1395
        // writes it after the commit.
        await allowIdle(tx, denyListIdleMs(ids.length), 'session deny list');
        try {
          await deps.tokens.deny(ids);
        } catch (error) {
          deps.logger?.error('session deny list not written, password reset refused', {
            error: errorLabel(error),
          });
          throw new ProblemError('dependency_unavailable');
        }
        await forgetEndedSessionsPushTokens(tx, memberId, ids);
        await deps.tokens.revoke(tx, { memberId, reason: 'password_changed', sessionIds: ids });
      });
    },
  },
  starter: {
    start: ({ memberId, ip, clientKind }) =>
      withMemberTx(deps.database, memberId, (tx) =>
        deps.tokens.startSession(tx, { memberId, authMethod: 'reset', ip, clientKind }),
      ),
  },
});

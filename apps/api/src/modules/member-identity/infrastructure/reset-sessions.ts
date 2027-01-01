import { forgetEndedSessionsPushTokens, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { type Logger } from '../../../platform/logger';
import type { SessionEnder, SessionStarter } from '../application/password-reset';
import type { SessionTokens } from './token-sessions';
import { denyAfterCommit } from '../../../platform/auth/deny-after-commit';

// The password reset's session ports (P-0998, TRX-773; MOD-03-API-05 rule 12, TRX-143 D) on the
// member token service. Before this the composition root wired none, so R3 answered 503 for
// every address. `endAll` ends every live session of the member as the password change's
// "sign out other sessions" does (`password-change.ts`), with no session kept: under the rows'
// lock the ended devices' push tokens go (GAP-MOD03-87) and the rows are revoked
// `password_changed`; after the commit they go on the deny list, retried (P-1395, TRX-1170). The
// database revoke is the authority, so no old session outlives a reset even when the deny-list
// write fails. `start` opens this device's session with `auth_method = reset`.

export const resetSessionPorts = (deps: {
  database: Database;
  tokens: SessionTokens;
  logger?: Logger;
}): { ender: SessionEnder; starter: SessionStarter } => ({
  ender: {
    async endAll(memberId) {
      const ended = await withMemberTx(deps.database, memberId, async (tx) => {
        const rows = await tx.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM sessions
           WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL
           FOR UPDATE`);
        const ids = rows.map((row) => row.id);
        if (ids.length === 0) return ids;
        await forgetEndedSessionsPushTokens(tx, memberId, ids);
        await deps.tokens.revoke(tx, { memberId, reason: 'password_changed', sessionIds: ids });
        return ids;
      });
      await denyAfterCommit(deps.tokens.deny, ended, deps.logger, 'a password reset');
    },
  },
  starter: {
    start: ({ memberId, ip, clientKind }) =>
      withMemberTx(deps.database, memberId, (tx) =>
        deps.tokens.startSession(tx, { memberId, authMethod: 'reset', ip, clientKind }),
      ),
  },
});

import type { Database } from '@1minitman/db';
import { adminMfaFactors, adminSessions } from '@1minitman/db/schema';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import type { OwnSessionRow, SessionRepository } from '../application/sessions';
import { sessionState } from '../domain/session';
import { withAuditedAdminTx } from './audit-writer';
import { reauthWindowFromConfig } from './pipeline-ports';
import { contextOf } from './signin-repository';

// Database side of step-up, keep-alive and own sessions (MOD-01-API-05, rules 6 and 18–20).

/** **Recommendation** (GAP-MOD01-18 (f)): how many of their own sessions an admin sees. */
export const OWN_SESSIONS_LIMIT = 50;

/** A refusal inside an audited transaction: rolled back, nothing written. */
class Refused extends Error {
  constructor(readonly reason: 'not_found' | 'ended') {
    super(reason);
  }
}

export const createSessionRepository = (database: Database): SessionRepository => {
  const { db } = database;
  const readWindow = reauthWindowFromConfig(database);
  return {
    async reauthWindowMinutes() {
      const minutes = Number(await readWindow());
      return Number.isInteger(minutes) && minutes > 0 ? minutes : null;
    },

    async session(sessionId) {
      const [row] = await db
        .select({
          id: adminSessions.id,
          mfaFactorId: adminSessions.mfaFactorId,
          reauthAt: adminSessions.reauthAt,
          createdAt: adminSessions.createdAt,
          idleExpiresAt: adminSessions.idleExpiresAt,
          expiresAt: adminSessions.expiresAt,
        })
        .from(adminSessions)
        .where(eq(adminSessions.id, sessionId))
        .limit(1);
      return row ?? null;
    },

    async stepUpSucceeded({ caller, adminId, sessionId, factorId, signCount, at }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          await tx
            .update(adminSessions)
            .set({ mfaVerifiedAt: at, reauthAt: at })
            .where(eq(adminSessions.id, sessionId));
          await tx
            .update(adminMfaFactors)
            .set({
              lastUsedAt: at,
              ...(signCount === undefined ? {} : { webauthnSignCount: signCount }),
            })
            .where(eq(adminMfaFactors.id, factorId));
          await audit({
            action: 'admin.stepup.success',
            targetType: 'admin_session',
            targetId: sessionId,
            after: { mfa_factor_id: factorId },
            plain: ['mfa_factor_id'],
          });
        },
      );
    },

    async stepUpFailed({ caller, adminId, sessionId, reason }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (_tx, audit) => {
          await audit({
            action: 'admin.stepup.fail',
            targetType: 'admin_session',
            targetId: sessionId,
            after: { failure_reason: reason },
            plain: ['failure_reason'],
          });
        },
      );
    },

    async keepAlive(sessionId, idleExpiresAt, at) {
      // Only a live session moves; the absolute end caps the idle expiry (rule 18).
      const [row] = await db
        .update(adminSessions)
        .set({ idleExpiresAt, lastSeenAt: at })
        .where(
          and(
            eq(adminSessions.id, sessionId),
            isNull(adminSessions.revokedAt),
            gt(adminSessions.idleExpiresAt, at),
            gt(adminSessions.expiresAt, at),
          ),
        )
        .returning({ idleExpiresAt: adminSessions.idleExpiresAt });
      return row ? row.idleExpiresAt : null;
    },

    async ownSessions(adminId) {
      const rows = await db
        .select({
          id: adminSessions.id,
          createdAt: adminSessions.createdAt,
          lastSeenAt: adminSessions.lastSeenAt,
          idleExpiresAt: adminSessions.idleExpiresAt,
          expiresAt: adminSessions.expiresAt,
          revokedAt: adminSessions.revokedAt,
          revokeReason: adminSessions.revokeReason,
          ip: adminSessions.ip,
          ipCountry: adminSessions.ipCountry,
          ipCity: adminSessions.ipCity,
          userAgent: adminSessions.userAgent,
          factorKind: adminMfaFactors.kind,
          factorLabel: adminMfaFactors.label,
        })
        .from(adminSessions)
        .leftJoin(adminMfaFactors, eq(adminMfaFactors.id, adminSessions.mfaFactorId))
        .where(eq(adminSessions.adminId, adminId))
        .orderBy(desc(adminSessions.createdAt))
        .limit(OWN_SESSIONS_LIMIT);
      return rows as OwnSessionRow[];
    },

    async revokeOwn({ caller, adminId, sessionId, targetId, at }) {
      const reason = targetId === sessionId ? 'sign_out' : 'sign_out_others';
      try {
        return await withAuditedAdminTx(
          database,
          contextOf(caller, adminId, sessionId),
          async (tx, audit) => {
            const [row] = await tx
              .select({
                revokedAt: adminSessions.revokedAt,
                idleExpiresAt: adminSessions.idleExpiresAt,
                expiresAt: adminSessions.expiresAt,
              })
              .from(adminSessions)
              .where(and(eq(adminSessions.id, targetId), eq(adminSessions.adminId, adminId)))
              .for('update')
              .limit(1);
            // Another admin's session is "not found", never "forbidden" (rule 2).
            if (!row) throw new Refused('not_found');
            if (sessionState(row, at) !== 'live') throw new Refused('ended');
            await tx
              .update(adminSessions)
              .set({ revokedAt: at, revokeReason: reason })
              .where(eq(adminSessions.id, targetId));
            await audit({
              action: 'admin.session.revoke',
              targetType: 'admin_session',
              targetId,
              after: { revoke_reason: reason },
              plain: ['revoke_reason'],
            });
            return 'revoked' as const;
          },
        );
      } catch (error) {
        if (error instanceof Refused) return error.reason;
        throw error;
      }
    },
  };
};

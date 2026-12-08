import type { Database } from '@1minitman/db';
import {
  adminLoginAttempts,
  adminMfaFactors,
  adminSessions,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, gt, isNotNull, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import type {
  AdminSessionRow,
  Authority,
  LoginAttemptRow,
  OwnSessionRow,
  SessionRepository,
} from '../application/sessions';
import type { AuditContext } from './audit-writer';
import { sessionState, type SessionState } from '../domain/session';
import { withAuditedAdminTx } from './audit-writer';
import { reauthWindowFromConfig } from './pipeline-ports';
import { contextOf } from './signin-repository';

// Database side of step-up, keep-alive and own sessions (MOD-01-API-05, rules 6 and 18–20).

/** **Recommendation** (GAP-MOD01-18 (f)): how many of their own sessions an admin sees. */
export const OWN_SESSIONS_LIMIT = 50;

/** A refusal inside an audited transaction: rolled back, nothing written. */
/** `GET /admin-sessions`: newest first, the id breaking ties. */
export const adminSessionList = defineKeysetList({
  list: 'admin.sessions',
  sorts: { created_at: { column: adminSessions.createdAt, kind: 'timestamp', direction: 'desc' } },
  id: adminSessions.id,
});

/**
 * `GET /admin-login-attempts`: newest first. The id is a bigint identity, so it is read and
 * compared as text-cast-to-bigint, never as a JavaScript number (GAP-MOD01-19 c).
 */
export const adminLoginAttemptList = defineKeysetList({
  list: 'admin.login_attempts',
  sorts: {
    created_at: { column: adminLoginAttempts.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: adminLoginAttempts.id,
  idKind: 'bigint',
});

const sessionColumns = {
  id: adminSessions.id,
  adminId: adminSessions.adminId,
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
  adminDisplayName: adminUsers.displayName,
  adminEmail: adminUsers.email,
};

/** A session that can still be used at `at`. */
const liveAt = (at: Date) =>
  and(
    isNull(adminSessions.revokedAt),
    gt(adminSessions.idleExpiresAt, at),
    gt(adminSessions.expiresAt, at),
  );

/**
 * The sessions in one state at `at`, as `sessionState` names it (domain/session.ts): revoked
 * first, then the 8-hour end, then idleness. The two must agree; a test compares them.
 */
const inState = (state: SessionState, at: Date): SQL | undefined => {
  switch (state) {
    case 'live':
      return liveAt(at);
    case 'revoked':
      return isNotNull(adminSessions.revokedAt);
    case 'expired':
      return and(isNull(adminSessions.revokedAt), lte(adminSessions.expiresAt, at));
    case 'idle':
      return and(
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, at),
        lte(adminSessions.idleExpiresAt, at),
      );
  }
};

/** The audit context of a permission route: who, the permission and the reason (rule 5). */
const authorityContext = ({ caller, adminId, sessionId, permissionKey, reason }: Authority) =>
  ({
    actorKind: 'admin',
    adminId,
    sessionId,
    permissionKey,
    reason,
    ...(caller.ip ? { ip: caller.ip } : {}),
    ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
    ...(caller.requestId ? { requestId: caller.requestId } : {}),
  }) satisfies AuditContext;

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

    async sessionLive(sessionId, at) {
      const [row] = await database.db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(and(eq(adminSessions.id, sessionId), liveAt(at)))
        .limit(1);
      return Boolean(row);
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

    async ownSessions(adminId, at) {
      const columns = {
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
      };
      const newest = (where: SQL | undefined) =>
        db
          .select(columns)
          .from(adminSessions)
          .leftJoin(adminMfaFactors, eq(adminMfaFactors.id, adminSessions.mfaFactorId))
          .where(where)
          .orderBy(desc(adminSessions.createdAt))
          .limit(OWN_SESSIONS_LIMIT);
      // Live sessions first, so a live one never falls off the list (review of #76); then the
      // newest of the rest. One query ordered by "live, then time" has no index to walk and read
      // every session the admin ever had (GAP-MOD01-21). These two each stop after 50 rows of an
      // index: the live ones, and the newest of all, which hold every ended row the list can show.
      const [live, recent] = await Promise.all([
        newest(and(eq(adminSessions.adminId, adminId), liveAt(at))),
        newest(eq(adminSessions.adminId, adminId)),
      ]);
      const liveIds = new Set(live.map((row) => row.id));
      const rows = [...live, ...recent.filter((row) => !liveIds.has(row.id))];
      return rows.slice(0, OWN_SESSIONS_LIMIT) as OwnSessionRow[];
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

    async revokeOwnOthers({ caller, adminId, sessionId, at }) {
      return withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          const ended = await tx
            .update(adminSessions)
            .set({ revokedAt: at, revokeReason: 'sign_out_others' })
            .where(
              and(eq(adminSessions.adminId, adminId), ne(adminSessions.id, sessionId), liveAt(at)),
            )
            .returning({ id: adminSessions.id });
          // One entry with the count, as revoke-all writes it; written when nothing ended too,
          // so the request is on the record.
          await audit({
            action: 'admin.sessions.revoke_all',
            targetType: 'admin_user',
            targetId: adminId,
            after: { revoke_reason: 'sign_out_others', sessions_ended: ended.length },
            plain: ['revoke_reason', 'sessions_ended'],
          });
          return ended.map((e) => e.id);
        },
      );
    },

    async listSessions(query, filter, at) {
      const page = adminSessionList.plan(query);
      const conditions: (SQL | undefined)[] = [page.where];
      if (filter.adminId) conditions.push(eq(adminSessions.adminId, filter.adminId));
      if (filter.live === true) conditions.push(liveAt(at));
      if (filter.live === false) {
        conditions.push(
          or(
            isNotNull(adminSessions.revokedAt),
            lte(adminSessions.idleExpiresAt, at),
            lte(adminSessions.expiresAt, at),
          ),
        );
      }
      if (filter.status) conditions.push(inState(filter.status, at));
      const rows = await db
        .select({ ...sessionColumns, cursor_key: page.key })
        .from(adminSessions)
        // Every session has its admin (`admin_id` is a foreign key, never null).
        .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.adminId))
        .leftJoin(adminMfaFactors, eq(adminMfaFactors.id, adminSessions.mfaFactorId))
        .where(and(...conditions))
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      return page.toResponse(rows, (row) => row as AdminSessionRow);
    },

    async listLoginAttempts(query) {
      const page = adminLoginAttemptList.plan(query);
      const rows = await db
        .select({
          id: sql<string>`(${adminLoginAttempts.id})::text`,
          createdAt: adminLoginAttempts.createdAt,
          adminId: adminLoginAttempts.adminId,
          step: adminLoginAttempts.step,
          success: adminLoginAttempts.success,
          failureReason: adminLoginAttempts.failureReason,
          ip: adminLoginAttempts.ip,
          ipCountry: adminLoginAttempts.ipCountry,
          ipCity: adminLoginAttempts.ipCity,
          userAgent: adminLoginAttempts.userAgent,
          cursor_key: page.key,
        })
        .from(adminLoginAttempts)
        .where(page.where)
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      return page.toResponse(rows, ({ cursor_key: _key, ...row }) => row as LoginAttemptRow);
    },

    async revokeAny({ authority, targetId, at }) {
      try {
        return await withAuditedAdminTx(
          database,
          authorityContext(authority),
          async (tx, audit) => {
            const [row] = await tx
              .select({
                adminId: adminSessions.adminId,
                revokedAt: adminSessions.revokedAt,
                idleExpiresAt: adminSessions.idleExpiresAt,
                expiresAt: adminSessions.expiresAt,
              })
              .from(adminSessions)
              .where(eq(adminSessions.id, targetId))
              .for('update')
              .limit(1);
            if (!row) throw new Refused('not_found');
            if (sessionState(row, at) !== 'live') throw new Refused('ended');
            await tx
              .update(adminSessions)
              .set({ revokedAt: at, revokeReason: 'admin' })
              .where(eq(adminSessions.id, targetId));
            await audit({
              action: 'admin.session.revoke',
              targetType: 'admin_session',
              targetId,
              after: { revoke_reason: 'admin', admin_id: row.adminId },
              plain: ['revoke_reason', 'admin_id'],
            });
            return { adminId: row.adminId };
          },
        );
      } catch (error) {
        if (error instanceof Refused) return error.reason;
        throw error;
      }
    },

    async revokeAllFor({ authority, adminId, at }) {
      try {
        return await withAuditedAdminTx(
          database,
          authorityContext(authority),
          async (tx, audit) => {
            const [admin] = await tx.execute<{ id: string }>(
              sql`SELECT id FROM admin_users WHERE id = ${adminId}::uuid FOR UPDATE`,
            );
            // A refusal must roll back: the audited transaction needs a row otherwise.
            if (!admin) throw new Refused('not_found');
            const ended = await tx
              .update(adminSessions)
              .set({ revokedAt: at, revokeReason: 'admin' })
              .where(
                and(
                  eq(adminSessions.adminId, adminId),
                  ne(adminSessions.id, authority.sessionId),
                  liveAt(at),
                ),
              )
              .returning({ id: adminSessions.id });
            await audit({
              action: 'admin.sessions.revoke_all',
              targetType: 'admin_user',
              targetId: adminId,
              after: { revoke_reason: 'admin', sessions_ended: ended.length },
              plain: ['revoke_reason', 'sessions_ended'],
            });
            return ended.map((e) => e.id);
          },
        );
      } catch (error) {
        if (error instanceof Refused) return null;
        throw error;
      }
    },
  };
};

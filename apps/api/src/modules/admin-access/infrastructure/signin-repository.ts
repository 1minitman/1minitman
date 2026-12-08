import type { Database } from '@1minitman/db';
import {
  adminLoginAttempts,
  adminMfaFactors,
  adminSessions,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Caller, SignInFactor, SignInRepository } from '../application/sign-in-ports';
import { withAuditedAdminTx, type AuditContext } from './audit-writer';

// Database side of sign-in (MOD-01-API-04b). Attempts are written on the admin pool outside any
// audit transaction: a refused step must still leave its row (rule 9).

const contextOf = (caller: Caller, adminId: string, sessionId?: string): AuditContext => ({
  actorKind: 'admin',
  adminId,
  ...(sessionId ? { sessionId } : {}),
  ...(caller.ip ? { ip: caller.ip } : {}),
  ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
  ...(caller.requestId ? { requestId: caller.requestId } : {}),
});

export const createSignInRepository = (database: Database): SignInRepository => {
  const { db } = database;
  const adminColumns = {
    id: adminUsers.id,
    email: adminUsers.email,
    status: adminUsers.status,
    passwordHash: adminUsers.passwordHash,
  };
  return {
    async findByEmail(email) {
      const [row] = await db
        .select(adminColumns)
        .from(adminUsers)
        .where(eq(adminUsers.email, email))
        .limit(1);
      return row ?? null;
    },
    async findById(adminId) {
      const [row] = await db
        .select(adminColumns)
        .from(adminUsers)
        .where(eq(adminUsers.id, adminId))
        .limit(1);
      return row ?? null;
    },
    async confirmedFactors(adminId) {
      const rows = await db
        .select({
          id: adminMfaFactors.id,
          kind: adminMfaFactors.kind,
          label: adminMfaFactors.label,
          totpSecretEnc: adminMfaFactors.totpSecretEnc,
        })
        .from(adminMfaFactors)
        .where(
          and(
            eq(adminMfaFactors.adminId, adminId),
            isNotNull(adminMfaFactors.confirmedAt),
            isNull(adminMfaFactors.revokedAt),
          ),
        )
        .orderBy(
          sql`${adminMfaFactors.lastUsedAt} DESC NULLS LAST`,
          desc(adminMfaFactors.createdAt),
        );
      return rows.map((row) => ({ ...row, kind: row.kind as SignInFactor['kind'] }));
    },
    async recordAttempt(attempt) {
      await db.insert(adminLoginAttempts).values({
        emailHash: attempt.emailHash,
        adminId: attempt.adminId,
        ip: attempt.ip,
        userAgent: attempt.userAgent,
        step: attempt.step,
        success: attempt.success,
        failureReason: attempt.failureReason,
      });
    },
    async consumeRecoveryCode(adminId, digest, ip) {
      const rows = await db.execute<{ ok: boolean }>(
        sql`SELECT admin_consume_recovery_code(${adminId}, ${Buffer.from(digest)}, ${ip}::inet) AS ok`,
      );
      return rows[0]?.ok === true;
    },
    async setPasswordHash(adminId, hash) {
      await db.update(adminUsers).set({ passwordHash: hash }).where(eq(adminUsers.id, adminId));
    },
    async idleMinutes() {
      const [row] = await db
        .select({ value: remoteConfig.value })
        .from(remoteConfig)
        .where(eq(remoteConfig.key, 'admin.session_idle_minutes'))
        .limit(1);
      const value = Number(row?.value);
      return Number.isInteger(value) && value > 0 ? value : null;
    },
    async completeSignIn({ caller, adminId, sessionId, factorId, action, at }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          await tx
            .update(adminUsers)
            .set({ lastLoginAt: at, failedLogins: 0 })
            .where(eq(adminUsers.id, adminId));
          if (factorId) {
            await tx
              .update(adminMfaFactors)
              .set({ lastUsedAt: at })
              .where(eq(adminMfaFactors.id, factorId));
          }
          await audit({
            action,
            targetType: 'admin_session',
            targetId: sessionId,
            after: { mfa_factor_id: factorId },
            plain: ['mfa_factor_id'],
          });
        },
      );
    },
    async lockoutStarted({ caller, adminId, until }) {
      await withAuditedAdminTx(database, contextOf(caller, adminId), async (_tx, audit) => {
        await audit({
          action: 'admin.lockout.start',
          targetType: 'admin_user',
          targetId: adminId,
          after: { until: until.toISOString() },
          plain: ['until'],
        });
      });
    },
    async signOut({ caller, adminId, sessionId, at }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          await tx
            .update(adminSessions)
            .set({ revokedAt: at, revokeReason: 'sign_out' })
            .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.revokedAt)));
          await audit({
            action: 'admin.session.sign_out',
            targetType: 'admin_session',
            targetId: sessionId,
            after: { revoke_reason: 'sign_out' },
            plain: ['revoke_reason'],
          });
        },
      );
    },
  };
};

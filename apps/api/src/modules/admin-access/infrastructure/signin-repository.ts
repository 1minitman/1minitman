import type { Database } from '@1minitman/db';
import {
  adminLoginAttempts,
  adminMfaFactors,
  adminSecurityAlerts,
  adminSessions,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import type { PasskeyEnrolmentRepository } from '../application/passkey-enrolment';
import type { Caller, SignInFactor, SignInRepository } from '../application/sign-in-ports';
import { withAuditedAdminTx, type AuditContext } from './audit-writer';
import { reauthWindowFromConfig } from './pipeline-ports';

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

/** The UNIQUE on `webauthn_credential_id`, and no other constraint (review of #68). */
const isDuplicateCredential = (error: unknown): boolean => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, constraint_name: name } = e as { code?: unknown; constraint_name?: unknown };
    if (code === '23505')
      return typeof name === 'string' && name.includes('webauthn_credential_id');
  }
  return false;
};

export const createSignInRepository = (
  database: Database,
): SignInRepository & PasskeyEnrolmentRepository => {
  const { db } = database;
  const readWindow = reauthWindowFromConfig(database);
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
          credentialId: adminMfaFactors.webauthnCredentialId,
          publicKey: adminMfaFactors.webauthnPublicKey,
          signCount: adminMfaFactors.webauthnSignCount,
          transports: adminMfaFactors.webauthnTransports,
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
      return rows.map(
        ({ credentialId, publicKey, signCount, transports, ...row }): SignInFactor => ({
          ...row,
          kind: row.kind as SignInFactor['kind'],
          passkey:
            credentialId && publicKey
              ? {
                  id: credentialId,
                  publicKey,
                  signCount: signCount ?? 0,
                  transports: transports ?? [],
                }
              : null,
        }),
      );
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
    async completeSignIn({ caller, adminId, sessionId, factorId, action, at, signCount }) {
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
              .set({
                lastUsedAt: at,
                ...(signCount === undefined ? {} : { webauthnSignCount: signCount }),
              })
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
    async passkeyAnomaly({ caller, adminId, factorId, stored, received }) {
      await withAuditedAdminTx(database, contextOf(caller, adminId), async (tx, audit) => {
        const [alert] = await tx
          .insert(adminSecurityAlerts)
          .values({
            rule: 'passkey_anomaly',
            adminId,
            ...(caller.ip ? { ip: caller.ip } : {}),
            evidence: { mfa_factor_id: factorId, stored_sign_count: stored, sign_count: received },
          })
          .returning({ id: adminSecurityAlerts.id });
        await audit({
          action: 'admin.security_alert.raise',
          targetType: 'admin_security_alert',
          targetId: alert!.id,
          after: { rule: 'passkey_anomaly', mfa_factor_id: factorId },
          plain: ['rule', 'mfa_factor_id'],
        });
      });
    },
    async recentlyVerified(sessionId, at) {
      const minutes = Number(await readWindow());
      if (!Number.isFinite(minutes) || minutes <= 0) return false;
      const [fresh] = await db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(
          and(
            eq(adminSessions.id, sessionId),
            gt(adminSessions.mfaVerifiedAt, new Date(at.getTime() - minutes * 60_000)),
          ),
        )
        .limit(1);
      return Boolean(fresh);
    },
    async enrolPasskey({ caller, adminId, sessionId, label, credential, at }) {
      try {
        return await withAuditedAdminTx(
          database,
          contextOf(caller, adminId, sessionId),
          async (tx, audit) => {
            const [row] = await tx
              .insert(adminMfaFactors)
              .values({
                adminId,
                kind: 'webauthn',
                label,
                webauthnCredentialId: credential.id,
                webauthnPublicKey: credential.publicKey,
                webauthnSignCount: credential.signCount,
                webauthnTransports: credential.transports,
                ...(credential.aaguid ? { aaguid: credential.aaguid } : {}),
                confirmedAt: at,
              })
              .returning({ id: adminMfaFactors.id });
            // A recovery-code session takes the new factor and is no longer narrowed (rule 15).
            await tx
              .update(adminSessions)
              .set({ mfaFactorId: row!.id })
              .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.mfaFactorId)));
            await audit({
              action: 'admin.mfa.enrol',
              targetType: 'admin_mfa_factor',
              targetId: row!.id,
              after: { kind: 'webauthn', label },
              plain: ['kind'],
            });
            return { id: row!.id };
          },
        );
      } catch (error) {
        // The credential id is UNIQUE: the same authenticator added twice.
        if (isDuplicateCredential(error)) return 'duplicate';
        throw error;
      }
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

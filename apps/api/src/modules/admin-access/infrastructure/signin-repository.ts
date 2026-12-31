import type { Database, Tx } from '@1minitman/db';
import {
  adminLoginAttempts,
  adminMfaFactors,
  adminRecoveryCodes,
  adminSessions,
  adminTrustedDevices,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import type { PasskeyEnrolmentRepository } from '../application/passkey-enrolment';
import type { AlertRaised } from '../application/security-alerts';
import { raiseAlert } from './alerts-repository';
import type { Caller, SignInFactor, SignInRepository } from '../application/sign-in-ports';
import type { AlertMailer } from './alert-mail';
import { withAuditedAdminTx, type AuditContext } from './audit-writer';
import { clampReauthWindowMinutes, reauthWindowFromConfig } from './pipeline-ports';
import { inetOrNull } from '../../../platform/inet';

// Database side of sign-in (MOD-01-API-04b). Attempts are written on the admin pool outside any
// audit transaction: a refused step must still leave its row (rule 9).

export const contextOf = (caller: Caller, adminId: string, sessionId?: string): AuditContext => ({
  actorKind: 'admin',
  adminId,
  ...(sessionId ? { sessionId } : {}),
  ...(caller.ip ? { ip: caller.ip } : {}),
  ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
  ...(caller.requestId ? { requestId: caller.requestId } : {}),
});

/**
 * Rule 16: an invited admin becomes `active` once a password is set and a factor is confirmed,
 * whichever comes last. The break-glass account is sealed instead (TRX-134, GAP-MOD01-38): it
 * needs its hardware passkey, not any factor, and goes to `suspended` with no grant, its
 * enrolment sessions ended; only break-glass opens it. Runs inside the caller's transaction;
 * the status reached, or null when not yet ready.
 */
export const activateIfReady = async (
  tx: Tx,
  adminId: string,
): Promise<'active' | 'suspended' | null> => {
  const [row] = await tx.execute<{ status: 'active' | 'suspended' }>(sql`
    UPDATE admin_users u
       SET status = CASE WHEN u.is_break_glass THEN 'suspended' ELSE 'active' END::admin_status_t
     WHERE u.id = ${adminId}::uuid AND u.status = 'invited' AND u.password_hash IS NOT NULL
       AND EXISTS (SELECT 1 FROM admin_mfa_factors f
                    WHERE f.admin_id = u.id AND f.confirmed_at IS NOT NULL
                      AND f.revoked_at IS NULL AND (NOT u.is_break_glass OR f.kind = 'webauthn'))
    RETURNING u.status::text AS status`);
  if (row?.status === 'suspended') {
    await tx.execute(sql`
      UPDATE admin_sessions SET revoked_at = now(), revoke_reason = 'suspended'
       WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL`);
  }
  return row?.status ?? null;
};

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
  alertRaised?: AlertRaised,
  mail?: AlertMailer,
): SignInRepository & PasskeyEnrolmentRepository => {
  const { db } = database;
  const readWindow = reauthWindowFromConfig(database);
  const adminColumns = {
    id: adminUsers.id,
    email: adminUsers.email,
    status: adminUsers.status,
    passwordHash: adminUsers.passwordHash,
    passwordSetAt: adminUsers.passwordSetAt,
    lockedUntil: adminUsers.lockedUntil,
    isBreakGlass: adminUsers.isBreakGlass,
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
    async recoveryCodesLeft(adminId) {
      const [row] = await db
        .select({ left: sql<number>`count(*)::int` })
        .from(adminRecoveryCodes)
        .where(
          and(
            eq(adminRecoveryCodes.adminId, adminId),
            isNull(adminRecoveryCodes.usedAt),
            isNull(adminRecoveryCodes.revokedAt),
          ),
        );
      return row?.left ?? 0;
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
        ipCountry: attempt.ipCountry,
      });
    },
    async consumeRecoveryCode(adminId, digest, ip) {
      const rows = await db.execute<{ ok: boolean }>(
        sql`SELECT admin_consume_recovery_code(${adminId}, ${Buffer.from(digest)}, ${inetOrNull(ip)}::inet) AS ok`,
      );
      return rows[0]?.ok === true;
    },
    async settledPasswordSetAt(adminId) {
      const [row] = await db
        .select({ passwordSetAt: adminUsers.passwordSetAt })
        .from(adminUsers)
        .where(eq(adminUsers.id, adminId))
        .for('share');
      return row?.passwordSetAt?.getTime() ?? null;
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
            // The approved trusted device this passkey is (MOD-01-API-09 (b), TRX-122).
            await tx
              .update(adminTrustedDevices)
              .set({ lastUsedAt: at })
              .where(
                and(
                  eq(adminTrustedDevices.mfaFactorId, factorId),
                  isNotNull(adminTrustedDevices.approvedBy),
                  isNull(adminTrustedDevices.revokedAt),
                ),
              );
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
    async acceptInvite({ caller, tokenHash, at }) {
      const live = and(
        eq(adminUsers.inviteTokenHash, tokenHash),
        eq(adminUsers.status, 'invited'),
        gt(adminUsers.inviteExpiresAt, at),
      );
      const [found] = await db.select(adminColumns).from(adminUsers).where(live).limit(1);
      if (!found) return null;
      // Spent and audited in one transaction; the guarded update makes it single use even when
      // two requests found it (rule 16).
      return withAuditedAdminTx(database, contextOf(caller, found.id), async (tx, audit) => {
        const [spent] = await tx
          .update(adminUsers)
          .set({ inviteTokenHash: null })
          .where(and(eq(adminUsers.id, found.id), live))
          .returning(adminColumns);
        if (!spent) return null;
        await audit({
          action: 'admin.invite.accept',
          targetType: 'admin_user',
          targetId: spent.id,
        });
        return spent;
      });
    },
    async passkeyAnomaly({ caller, adminId, factorId, stored, received }) {
      // An alert like the sign-in rules' (TRX-121): bell rows, `security.alert.create`, stream.
      const raised = await raiseAlert(
        database,
        contextOf(caller, adminId),
        {
          rule: 'passkey_anomaly',
          adminId,
          ip: caller.ip,
          country: caller.country ?? null,
          evidence: { mfa_factor_id: factorId, stored_sign_count: stored, sign_count: received },
        },
        mail,
      );
      if (raised) await alertRaised?.(raised).catch(() => undefined);
    },
    async recentlyVerified(sessionId, at) {
      // P-1043 (TRX-819): held to the key's bounds, as the guard's step 6 holds it.
      const minutes = clampReauthWindowMinutes(await readWindow());
      if (minutes === undefined) return false;
      const [fresh] = await db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(
          and(
            eq(adminSessions.id, sessionId),
            gt(adminSessions.reauthAt, new Date(at.getTime() - minutes * 60_000)),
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
            const activated = await activateIfReady(tx, adminId);
            // A recovery-code session takes the new factor and is no longer narrowed (rule 15).
            await tx
              .update(adminSessions)
              .set({ mfaFactorId: row!.id })
              .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.mfaFactorId)));
            // The passkey was just checked: it counts as a fresh factor check (MOD-01-API-05).
            await tx
              .update(adminSessions)
              .set({ mfaVerifiedAt: at, reauthAt: at })
              .where(eq(adminSessions.id, sessionId));
            await audit({
              action: 'admin.mfa.enrol',
              targetType: 'admin_mfa_factor',
              targetId: row!.id,
              after: { kind: 'webauthn', label, ...(activated ? { admin_status: activated } : {}) },
              plain: ['kind', 'admin_status'],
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
    async endVoidedSession({ caller, adminId, sessionId, at }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          await tx
            .update(adminSessions)
            .set({ revokedAt: at, revokeReason: 'admin' })
            .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.revokedAt)));
          await audit({
            action: 'admin.session.revoke',
            targetType: 'admin_session',
            targetId: sessionId,
            after: { revoke_reason: 'admin', cause: 'pending_sign_in_ended' },
            plain: ['revoke_reason', 'cause'],
          });
        },
      );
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

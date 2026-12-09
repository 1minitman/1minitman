import type { Database, Tx } from '@1minitman/db';
import { adminMfaFactors, adminSessions, adminUsers, remoteConfig } from '@1minitman/db/schema';
import { and, eq, gt, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { OwnAccountRepository } from '../application/own-account';
import { ADMIN_PASSWORD_MAX_LENGTH } from '../domain/password-policy';
import { ADMIN_SESSION_ABSOLUTE_MS } from '../domain/session';
import { withAuditedAdminTx } from './audit-writer';
import { activateIfReady, contextOf, createSignInRepository } from './signin-repository';

// Database side of the own-account endpoints (MOD-01-API-04d). Every write is audited in the
// transaction that makes it.

/** A refusal inside an audited transaction: rolled back, nothing written. */
class Refused extends Error {
  constructor(readonly reason: 'not_found' | 'last') {
    super(reason);
  }
}

/** The floor of `admin.password_min_length` ([ADM A02], OD-07). */
const PASSWORD_MIN_FLOOR = 12;

/**
 * Ends the admin's other live sessions (GAP-MOD01-17 (d), MOD-01-API-05): after a password
 * change or a factor removal, a session someone else may hold no longer works. Returns how many.
 */
const endOtherSessions = async (
  tx: Tx,
  adminId: string,
  keepSessionId: string,
  reason: 'password_changed' | 'sign_out_others',
  at: Date,
): Promise<number> => {
  const ended = await tx
    .update(adminSessions)
    .set({ revokedAt: at, revokeReason: reason })
    .where(
      and(
        eq(adminSessions.adminId, adminId),
        ne(adminSessions.id, keepSessionId),
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, at),
        // Follows from the 8-hour end and bounds the read by `created_at` (GAP-MOD01-25).
        gt(adminSessions.createdAt, new Date(at.getTime() - ADMIN_SESSION_ABSOLUTE_MS)),
      ),
    )
    .returning({ id: adminSessions.id });
  return ended.length;
};

export const createOwnAccountRepository = (database: Database): OwnAccountRepository => {
  const { db } = database;
  const signIn = createSignInRepository(database);
  return {
    findById: signIn.findById,
    confirmedFactors: signIn.confirmedFactors,
    recentlyVerified: signIn.recentlyVerified,
    async passwordMinLength() {
      const [row] = await db
        .select({ value: remoteConfig.value })
        .from(remoteConfig)
        .where(eq(remoteConfig.key, 'admin.password_min_length'))
        .limit(1);
      const value = Number(row?.value);
      return Number.isInteger(value) &&
        value >= PASSWORD_MIN_FLOOR &&
        value <= ADMIN_PASSWORD_MAX_LENGTH
        ? value
        : null;
    },
    async setPassword({ caller, adminId, sessionId, hash, at }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          // The order is load-bearing (review of #123): the admin row is written, and so locked,
          // before the other sessions are ended. A sign-in's last read of `password_set_at`
          // takes a share lock on that row, so it either waits for this write and sees it, or
          // ran first, in which case its session already exists for the update below to end.
          await tx
            .update(adminUsers)
            .set({ passwordHash: hash, passwordSetAt: at, passwordChangeRequired: false })
            .where(eq(adminUsers.id, adminId));
          const activated = await activateIfReady(tx, adminId);
          const ended = await endOtherSessions(tx, adminId, sessionId, 'password_changed', at);
          await audit({
            action: 'admin.password.set',
            targetType: 'admin_user',
            targetId: adminId,
            after: {
              password_set_at: at.toISOString(),
              ...(activated ? { status: activated } : {}),
              ...(ended ? { sessions_ended: ended } : {}),
            },
            plain: ['password_set_at', 'status', 'sessions_ended'],
          });
        },
      );
    },
    async startTotp({ adminId, factorId, label, secretEnc }) {
      // Audited too (rule 37): an unconfirmed secret grants nothing, but its creation is a write.
      await withAuditedAdminTx(database, { actorKind: 'admin', adminId }, async (tx, audit) => {
        // One unfinished enrolment at a time: an earlier unconfirmed secret is dropped.
        await tx
          .delete(adminMfaFactors)
          .where(
            and(
              eq(adminMfaFactors.adminId, adminId),
              eq(adminMfaFactors.kind, 'totp'),
              isNull(adminMfaFactors.confirmedAt),
            ),
          );
        await tx
          .insert(adminMfaFactors)
          .values({ id: factorId, adminId, kind: 'totp', label, totpSecretEnc: secretEnc });
        await audit({
          action: 'admin.mfa.enrol_start',
          targetType: 'admin_mfa_factor',
          targetId: factorId,
          after: { kind: 'totp' },
          plain: ['kind'],
        });
      });
    },
    async pendingTotp(adminId, factorId) {
      const [row] = await db
        .select({ label: adminMfaFactors.label, secretEnc: adminMfaFactors.totpSecretEnc })
        .from(adminMfaFactors)
        .where(
          and(
            eq(adminMfaFactors.id, factorId),
            eq(adminMfaFactors.adminId, adminId),
            eq(adminMfaFactors.kind, 'totp'),
            isNull(adminMfaFactors.confirmedAt),
            isNull(adminMfaFactors.revokedAt),
          ),
        )
        .limit(1);
      return row?.secretEnc ? { label: row.label, secretEnc: row.secretEnc } : null;
    },
    async confirmTotp({ caller, adminId, sessionId, factorId, at }) {
      try {
        return await withAuditedAdminTx(
          database,
          contextOf(caller, adminId, sessionId),
          async (tx, audit) => {
            // This admin's unconfirmed row, still there: a second start may have replaced it.
            const [confirmed] = await tx
              .update(adminMfaFactors)
              .set({ confirmedAt: at })
              .where(
                and(
                  eq(adminMfaFactors.id, factorId),
                  eq(adminMfaFactors.adminId, adminId),
                  isNull(adminMfaFactors.confirmedAt),
                  isNull(adminMfaFactors.revokedAt),
                ),
              )
              .returning({ id: adminMfaFactors.id });
            if (!confirmed) throw new Refused('not_found');
            await tx
              .update(adminSessions)
              .set({ mfaFactorId: factorId })
              .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.mfaFactorId)));
            // The code was just checked: a fresh factor check on this session (MOD-01-API-05).
            await tx
              .update(adminSessions)
              .set({ mfaVerifiedAt: at, reauthAt: at })
              .where(eq(adminSessions.id, sessionId));
            const activated = await activateIfReady(tx, adminId);
            await audit({
              action: 'admin.mfa.enrol',
              targetType: 'admin_mfa_factor',
              targetId: factorId,
              after: { kind: 'totp', ...(activated ? { admin_status: activated } : {}) },
              plain: ['kind', 'admin_status'],
            });
            return 'confirmed' as const;
          },
        );
      } catch (error) {
        if (error instanceof Refused) return 'not_found';
        throw error;
      }
    },
    async removeFactor({ caller, adminId, sessionId, factorId, at }) {
      try {
        return await withAuditedAdminTx(
          database,
          contextOf(caller, adminId, sessionId),
          async (tx, audit) => {
            // The admin row is locked so two removals cannot both see "another factor left".
            await tx.execute(sql`SELECT 1 FROM admin_users WHERE id = ${adminId}::uuid FOR UPDATE`);
            const live = await tx
              .select({ id: adminMfaFactors.id })
              .from(adminMfaFactors)
              .where(
                and(
                  eq(adminMfaFactors.adminId, adminId),
                  isNotNull(adminMfaFactors.confirmedAt),
                  isNull(adminMfaFactors.revokedAt),
                ),
              );
            if (!live.some((f) => f.id === factorId)) throw new Refused('not_found');
            if (live.length === 1) throw new Refused('last');
            await tx
              .update(adminMfaFactors)
              .set({ revokedAt: at })
              .where(eq(adminMfaFactors.id, factorId));
            const ended = await endOtherSessions(tx, adminId, sessionId, 'sign_out_others', at);
            await audit({
              action: 'admin.mfa.remove',
              targetType: 'admin_mfa_factor',
              targetId: factorId,
              after: { revoked_at: at.toISOString(), ...(ended ? { sessions_ended: ended } : {}) },
              plain: ['revoked_at', 'sessions_ended'],
            });
            return 'removed' as const;
          },
        );
      } catch (error) {
        // A refusal rolls back a transaction that wrote nothing.
        if (error instanceof Refused) return error.reason;
        throw error;
      }
    },
    async issueRecoveryCodes({ caller, adminId, sessionId, digests }) {
      await withAuditedAdminTx(
        database,
        contextOf(caller, adminId, sessionId),
        async (tx, audit) => {
          const [batch] = await tx.execute<{ id: string }>(
            sql`SELECT admin_issue_recovery_codes(${adminId}::uuid, ARRAY[${sql.join(
              digests.map((d) => sql`${Buffer.from(d)}::bytea`),
              sql`, `,
            )}]) AS id`,
          );
          await audit({
            action: 'admin.recovery_codes.issue',
            targetType: 'admin_user',
            targetId: adminId,
            after: { batch_id: batch!.id, count: digests.length },
            plain: ['batch_id', 'count'],
          });
        },
      );
    },
  };
};

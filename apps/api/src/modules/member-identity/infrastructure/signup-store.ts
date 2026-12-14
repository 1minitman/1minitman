import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { AbuseHitRecorder, AbuseRuleSource } from '../application/abuse-rules';
import type { AgeGate, SignupAccounts } from '../application/email-signup';
import type { AbuseRule } from '../domain/abuse-rules';
import type { SessionTokens } from './token-sessions';
import { insertUnlessEmailTaken } from './new-account';

// PostgreSQL side of email sign-up (MOD-03-API-03a): `abuse_rules` and `abuse_rule_hits` (no
// Drizzle model yet: MOD-09 owns them), `age_gate_blocks`, and the account, device and session
// rows `email/verify` writes. Hashes travel as hex here and as `sha256_hash` bytes in the tables.

const bytes = (hex: string) => Buffer.from(hex, 'hex');

/** Active rules for a surface and locale (`locales` empty means every language). */
export const postgresAbuseRuleSource = (database: Database): AbuseRuleSource => ({
  async activeRules(surface, locale) {
    const rows = await database.db.execute<{
      id: string;
      key: string;
      kind: AbuseRule['kind'];
      pattern: string | null;
      action: AbuseRule['action'];
    }>(sql`
      SELECT id::text AS id, key, kind::text AS kind, pattern, action::text AS action
        FROM abuse_rules
       WHERE is_active
         AND ${surface} = ANY (applies_to)
         AND (cardinality(locales) = 0 OR ${locale}::app_locale = ANY (locales))
       ORDER BY key`);
    return [...rows];
  },
});

/** One `abuse_rule_hits` row per match; the matched text is never stored [DD §9]. */
export const postgresAbuseHitRecorder = (database: Database): AbuseHitRecorder => ({
  async record({ matches, surface, userId, subjectRef }) {
    for (const match of matches) {
      await database.db.execute(sql`
        INSERT INTO abuse_rule_hits (rule_id, user_id, surface, subject_ref, action_taken)
        VALUES (${match.ruleId}::uuid, ${userId}::uuid, ${surface}, ${subjectRef}::uuid,
                ${match.action}::rule_action_t)`);
    }
  },
});

/** Rule 20: a device hash blocked after an under-18 birth date, until `blocked_until`. */
export const postgresAgeGate = (database: Database): AgeGate => ({
  async isBlocked(deviceHash) {
    const [row] = await database.db.execute<{ blocked: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM age_gate_blocks
                      WHERE device_hash = ${bytes(deviceHash)} AND blocked_until > now()) AS blocked`);
    return row?.blocked === true;
  },
});

type ExistingAccount = {
  id: string;
  status: string;
  onboarding_step: number;
};

/**
 * `email/verify` after a right code. A live account (`deleted_at` null) past onboarding answers
 * `account_exists` and nothing is written (GAP-MOD03-47). Otherwise, in one member transaction:
 * the account is created in `onboarding` at step 3 with the address verified (GAP-MOD03-01,
 * TRX-067), or the unfinished one is kept at its step (rule 18); the device row is added or
 * refreshed with the verdict (rule 10); and a session opens with `auth_method` `password`
 * (GAP-MOD03-49: an email sign-up is an email-and-password account; the onboarding scope comes
 * from `users.status`). Two verifies racing on one new address both end in the same account.
 */
export const postgresSignupAccounts = (
  database: Database,
  sessions: Pick<SessionTokens, 'startSession'>,
): SignupAccounts => {
  const find = async (email: string): Promise<ExistingAccount | undefined> => {
    const [row] = await database.db.execute<ExistingAccount>(sql`
      SELECT id::text AS id, status::text AS status, onboarding_step
        FROM users WHERE id = member_id_by_email(${email}) AND deleted_at IS NULL`);
    return row;
  };

  const open: SignupAccounts['open'] = async (input) => {
    const existing = await find(input.email);
    if (existing && existing.status !== 'onboarding') return { outcome: 'account_exists' };
    const [fresh] = existing
      ? [{ id: existing.id }]
      : await database.db.execute<{ id: string }>(sql`SELECT uuid_v7()::text AS id`);
    const memberId = fresh!.id;

    const result = await withMemberTx(database, memberId, async (tx) => {
      let step: number;
      if (existing) {
        await tx.execute(sql`
          UPDATE users SET email_verified_at = COALESCE(email_verified_at, now())
           WHERE id = ${memberId}::uuid`);
        step = existing.onboarding_step;
      } else {
        const created = await insertUnlessEmailTaken<{ onboarding_step: number }>(
          tx,
          sql`
          INSERT INTO users (id, email, email_verified_at, status, onboarding_step, signup_path,
                             locale)
          VALUES (${memberId}::uuid, ${input.email}, now(), 'onboarding', 3, 'email',
                  ${input.locale}::app_locale)
          RETURNING onboarding_step`,
        );
        // Another verify created the account first: start again and resume it.
        if (created.length === 0) return null;
        step = created[0]!.onboarding_step;
      }
      const [device] = await tx.execute<{ id: string }>(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, integrity_verdict,
                             integrity_checked_at, last_ip, model, os_version, last_city)
        VALUES (${memberId}::uuid, ${bytes(input.deviceHash)}, ${input.platform}::platform_t,
                ${input.verdict}, now(), ${input.ip}::inet, ${input.details?.model ?? null},
                ${input.details?.osVersion ?? null}, ${input.details?.city ?? null})
        ON CONFLICT (user_id, fingerprint_hash) DO UPDATE
           SET platform = EXCLUDED.platform, integrity_verdict = EXCLUDED.integrity_verdict,
               integrity_checked_at = EXCLUDED.integrity_checked_at,
               last_seen_at = now(), last_ip = EXCLUDED.last_ip,
               model = COALESCE(EXCLUDED.model, devices.model),
               os_version = COALESCE(EXCLUDED.os_version, devices.os_version),
               last_city = COALESCE(EXCLUDED.last_city, devices.last_city)
        RETURNING id::text AS id`);
      const pair = await sessions.startSession(tx, {
        memberId,
        authMethod: 'password',
        deviceId: device!.id,
        ip: input.ip,
        clientKind: input.clientKind,
      });
      return { onboardingStep: step, pair };
    });

    if (result === null) return open(input);
    return {
      outcome: 'onboarding',
      onboardingStep: result.onboardingStep,
      tokens: {
        accessToken: result.pair.accessToken,
        accessTokenExpiresAt: result.pair.accessTokenExpiresAt,
        refreshToken: result.pair.refreshToken,
        refreshTokenExpiresAt: result.pair.refreshTokenExpiresAt,
      },
    };
  };

  return { open };
};

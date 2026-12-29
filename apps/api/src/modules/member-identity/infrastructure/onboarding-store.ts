import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { sessionDenyKey } from '../../../platform/auth';
import { withTimeout } from '../../../platform/realtime';
import type { LiveNumber } from '../../../platform/settings';
import type { NotificationOutbox } from '../../notifications';
import type {
  OnboardingDraft,
  OnboardingState,
  OnboardingStore,
  OnboardingTx,
  SessionCleanup,
} from '../application/onboarding';
import type { SignupPath } from '../domain/onboarding';
import { DENY_SECONDS } from './token-sessions';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// PostgreSQL side of onboarding (MOD-03-API-03b). Every call runs in one member transaction with
// the `users` row locked, so two saves of one account never interleave. `profiles` is reached
// under row-level security: migration 0026 lets a member insert their own row (GAP-MOD03-52).

/**
 * Rule 20, [TR §13.2]: an under-18 device stays blocked for `auth.age_gate_block_days` (1 to 365,
 * seeded 30, migration 0007); this is the value when the key is unset or outside its bounds. The
 * key was never read before P-1000 (P-0999 class A).
 */
export const AGE_GATE_BLOCK_DAYS = 30;

/** The C5 consents completion needs (rule 21); task 4c writes them. */
const SIGNUP_CONSENTS = ['age_18', 'terms', 'privacy', 'guidelines'] as const;

/** Cached entitlements, cleared on a role change at completion [DD §14]. */
export const entitlementCacheKey = (memberId: string) => `ent:${memberId}`;

type StateRow = {
  status: string;
  step: number;
  path: SignupPath;
  locale: string;
  first_name: string | null;
  draft: OnboardingDraft | null;
  profile_birth_date: string | null;
  has_profile: boolean;
};

const onboardingTx = (tx: Tx, memberId: string, outbox: NotificationOutbox): OnboardingTx => ({
  async state(): Promise<OnboardingState | null> {
    const [row] = await tx.execute<StateRow>(sql`
      SELECT u.status::text AS status, u.onboarding_step AS step, u.signup_path::text AS path,
             u.locale::text AS locale, u.first_name, u.onboarding_draft AS draft,
             p.birth_date::text AS profile_birth_date, p.user_id IS NOT NULL AS has_profile
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = ${memberId}::uuid AND u.deleted_at IS NULL
         FOR UPDATE OF u`);
    if (!row) return null;
    return {
      status: row.status,
      step: row.step,
      path: row.path,
      locale: row.locale,
      firstName: row.first_name,
      draft: row.draft ?? {},
      profileBirthDate: row.profile_birth_date,
      hasProfile: row.has_profile,
    };
  },

  async saveName(firstName, lastName) {
    await tx.execute(sql`
      UPDATE users SET first_name = ${firstName}, last_name = ${lastName}, updated_at = now()
       WHERE id = ${memberId}::uuid`);
  },

  async savePassword(hash) {
    await tx.execute(sql`
      INSERT INTO password_credentials (user_id, password_hash)
      VALUES (${memberId}::uuid, ${hash})
      ON CONFLICT (user_id) DO UPDATE
        SET password_hash = EXCLUDED.password_hash, set_at = now(), breach_checked_at = now(),
            must_change = false`);
  },

  async saveDraft(draft) {
    await tx.execute(sql`
      UPDATE users SET onboarding_draft = ${JSON.stringify(draft)}::jsonb, updated_at = now()
       WHERE id = ${memberId}::uuid`);
  },

  async saveProfileAnswer(field, value) {
    const column = {
      gender: sql`gender = ${value}::gender_t`,
      interested_in: sql`interested_in = ${value}::interest_t`,
      intention: sql`intention = ${value}::intention_t`,
    }[field];
    await tx.execute(sql`
      UPDATE profiles SET ${column}, updated_at = now() WHERE user_id = ${memberId}::uuid`);
  },

  async createProfile(profile) {
    await tx.execute(sql`
      INSERT INTO profiles (user_id, nickname, nickname_is_default, birth_date,
                            birth_date_locked_at, gender, interested_in, intention)
      VALUES (${memberId}::uuid, ${profile.nickname}, ${profile.nicknameIsDefault}, ${profile.birthDate}::date,
              ${profile.birthDateLockedAt}::timestamptz, ${profile.gender}::gender_t,
              ${profile.interestedIn}::interest_t, ${profile.intention}::intention_t)`);
    await tx.execute(sql`
      UPDATE users SET onboarding_draft = NULL, updated_at = now() WHERE id = ${memberId}::uuid`);
  },

  async setStep(step) {
    await tx.execute(sql`
      UPDATE users SET onboarding_step = ${step}, updated_at = now() WHERE id = ${memberId}::uuid`);
  },

  async setupDone() {
    const kinds = sql.join(
      SIGNUP_CONSENTS.map((kind) => sql`${kind}`),
      sql`, `,
    );
    const [row] = await tx.execute<{ done: boolean }>(sql`
      SELECT (
        SELECT count(*) FROM (
          SELECT DISTINCT ON (kind) kind, action FROM consent_records
           WHERE user_id = ${memberId}::uuid AND kind::text IN (${kinds})
           ORDER BY kind, created_at DESC, id DESC) latest
         WHERE action = 'granted'
      ) = ${SIGNUP_CONSENTS.length}
      AND EXISTS (SELECT 1 FROM profiles
                   WHERE user_id = ${memberId}::uuid
                     AND (location IS NOT NULL OR city_id IS NOT NULL)) AS done`);
    return row?.done === true;
  },

  async complete() {
    // Status and role are not the member API's to write (P-0459, TRX-251): the guarded
    // definer function sets them and writes the role_history row.
    await tx.execute(sql`SELECT complete_onboarding(${memberId}::uuid)`);
    // N11's copy takes the member's first name (TRX-176, GAP-MOD03-88): `users.first_name` is
    // NOT NULL, and onboarding cannot complete before its name step.
    const [member] = await tx.execute<{ name: string }>(
      sql`SELECT first_name AS name FROM users WHERE id = ${memberId}::uuid`,
    );
    await outbox.enqueue(tx, {
      templateCode: 'N11',
      recipient: { kind: 'member', userId: memberId },
      params: { name: member!.name },
      dedupeKey: 'signup_complete',
    });
  },

  async removeUnderAge(sessionId) {
    const [device] = await tx.execute<{ hash: Buffer }>(sql`
      SELECT d.fingerprint_hash AS hash
        FROM sessions s JOIN devices d ON d.id = s.device_id
       WHERE s.id = ${sessionId}::uuid AND s.user_id = ${memberId}::uuid`);
    if (device) {
      await tx.execute(sql`
        INSERT INTO age_gate_blocks (device_hash, blocked_until)
        VALUES (${device.hash}, now() + make_interval(days => (
          SELECT CASE WHEN jsonb_typeof(rc.value) = 'number'
                       AND (rc.value)::numeric = trunc((rc.value)::numeric)
                       AND (rc.value)::numeric BETWEEN 1 AND 365
                      THEN (rc.value)::int ELSE ${AGE_GATE_BLOCK_DAYS} END
            FROM (SELECT 1) one
            LEFT JOIN remote_config rc ON rc.key = 'auth.age_gate_block_days')))
        ON CONFLICT (device_hash) DO UPDATE SET blocked_until = EXCLUDED.blocked_until`);
    }
    // Sessions, devices, the draft and everything else hanging from the row go with it.
    await tx.execute(sql`DELETE FROM users WHERE id = ${memberId}::uuid`);
    return device !== undefined;
  },
});

export const postgresOnboardingStore = (
  database: Database,
  outbox: NotificationOutbox,
): OnboardingStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(onboardingTx(tx, memberId, outbox))),
});

/** The deny key ends a session at once; the entitlement key is rebuilt on the next read. */
/**
 * P-1022 (TRX-798): each command has the live `vendors.redis.command_timeout_ms`. A timeout
 * rejects as a Redis failure does; the under-18 removal has already deleted the account by then,
 * and the member guard reads the status on every request, so the session stops either way.
 */
export const redisSessionCleanup = (
  redis: Pick<RedisClient, 'set' | 'del'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): SessionCleanup => ({
  async denySession(sessionId) {
    await withTimeout(
      redis.set(sessionDenyKey(sessionId), '1', 'EX', DENY_SECONDS),
      timeoutMs,
      'session deny write',
    );
  },
  async clearEntitlements(memberId) {
    await withTimeout(
      redis.del(entitlementCacheKey(memberId)),
      timeoutMs,
      'entitlement cache clear',
    );
  },
});

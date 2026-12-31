import { enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { inetOrNull } from '../../../platform/http/inet';
import type {
  AnswerOutcome,
  PasswordAccount,
  SignInRepository,
} from '../application/member-sign-in';
import type { AccountStatus, CodeChannel, SignInMember, SignInStore } from '../application/sign-in';

// The rows of member sign-in (MOD-03-API-04) [SQL]: `devices`, `login_attempts`,
// `new_device_challenges`, and N18 through the notification outbox (plan §4.2). These tables have
// no row-level security; every statement names the member.

/** `sha256_hash` columns are bytea; the module passes hex. */
const bytes = (hex: string) => Buffer.from(hex, 'hex');

const PHONE_CHANNELS: readonly CodeChannel[] = ['sms', 'whatsapp', 'voice'];

const toMember = (row: {
  id: string;
  status: string;
  onboarding_step: number | null;
}): SignInMember => ({
  id: row.id,
  status: row.status as AccountStatus,
  onboardingStep: row.onboarding_step,
});

export interface SignInStoreOptions {
  /**
   * Production without a SIM-swap vendor (GAP-MOD03-77): a new-device code goes by e-mail alone
   * when the member's e-mail is verified. A member without one keeps the phone channels, or they
   * could not sign in on a new device at all (the residual risk GAP-MOD03-77 records).
   */
  phoneCodesBlocked?: boolean;
}

/**
 * Rule 14: the published text of the key `key` (an SQL expression) in the member's locale
 * (`u.locale`), else in `en`; null when neither exists.
 */
const copyIn = (key: SQL) => sql`(SELECT s.value FROM i18n_strings s
  WHERE s.key = ${key} AND s.status = 'published' AND s.locale::text IN (u.locale::text, 'en')
  ORDER BY (s.locale::text = u.locale::text) DESC LIMIT 1)`;

export const createSignInStore = (
  database: Database,
  options: SignInStoreOptions = {},
): SignInRepository => {
  const store: SignInStore = {
    async upsertDevice(tx, memberId, device) {
      const [row] = await tx.execute<{ id: string; trusted: boolean }>(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, model, os_version, app_version,
                             integrity_verdict, integrity_checked_at, last_ip, last_city)
        VALUES (${memberId}::uuid, ${bytes(device.fingerprintHash)}, ${device.platform}::platform_t,
                ${device.model ?? null}, ${device.osVersion ?? null}, ${device.appVersion ?? null},
                ${device.integrity}, now(), ${inetOrNull(device.ip)}::inet, ${device.city ?? null})
        ON CONFLICT (user_id, fingerprint_hash) DO UPDATE
           SET platform = EXCLUDED.platform,
               model = COALESCE(EXCLUDED.model, devices.model),
               os_version = COALESCE(EXCLUDED.os_version, devices.os_version),
               app_version = COALESCE(EXCLUDED.app_version, devices.app_version),
               integrity_verdict = EXCLUDED.integrity_verdict,
               integrity_checked_at = EXCLUDED.integrity_checked_at,
               last_seen_at = now(),
               last_ip = EXCLUDED.last_ip,
               last_city = COALESCE(EXCLUDED.last_city, devices.last_city)
        RETURNING id::text AS id, (trusted_at IS NOT NULL AND revoked_at IS NULL) AS trusted`);
      return { id: row!.id, trusted: row!.trusted };
    },

    async recordAttempt(tx, attempt) {
      const insert = sql`
        INSERT INTO login_attempts (user_id, identifier_hash, method, success, failure_reason,
                                    device_fingerprint_hash, ip)
        VALUES (${attempt.memberId}::uuid, ${bytes(attempt.identifierHash)}, ${attempt.method},
                ${attempt.success}, ${attempt.failure},
                ${attempt.fingerprintHash === null ? null : bytes(attempt.fingerprintHash)},
                ${inetOrNull(attempt.ip)}::inet)`;
      await (tx ?? database.db).execute(insert);
    },

    async openDeviceChallenge(tx, memberId, deviceId) {
      const [row] = await tx.execute<{ id: string }>(sql`
        INSERT INTO new_device_challenges (user_id, device_id)
        VALUES (${memberId}::uuid, ${deviceId}::uuid)
        RETURNING id::text AS id`);
      return row!.id;
    },

    async confirmDevice(tx, input) {
      await tx.execute(sql`
        UPDATE devices SET trusted_at = now(), revoked_at = NULL
         WHERE id = ${input.deviceId}::uuid AND user_id = ${input.memberId}::uuid`);
      const [challenge] = await tx.execute<{
        platform: string;
        device: string | null;
        city: string | null;
        model: string | null;
        last_city: string | null;
      }>(sql`
        UPDATE new_device_challenges c
           SET confirmed_at = now(), otp_challenge_id = ${input.otpChallengeId}::uuid,
               alert_email_sent_at = now()
          FROM devices d, users u
         WHERE c.id = ${input.challengeId}::uuid AND c.user_id = ${input.memberId}::uuid
           AND d.id = c.device_id AND u.id = c.user_id
        RETURNING d.platform::text AS platform,
                  COALESCE(NULLIF(btrim(d.model), ''),
                           ${copyIn(sql`'n18.device.unknown.' || CASE d.platform WHEN 'ios' THEN 'ios'
                                         WHEN 'android' THEN 'android' ELSE 'other' END`)}) AS device,
                  COALESCE(NULLIF(btrim(d.last_city), ''), ${copyIn(sql`'n18.city.unknown'`)}) AS city,
                  NULLIF(btrim(d.model), '') AS model, NULLIF(btrim(d.last_city), '') AS last_city`);
      // N18 on a successful sign-in from an unseen device, with its e-mail (rule 11, plan §4.2),
      // queued in the same transaction; `alert_email_sent_at` records that it was queued. Its copy
      // takes `device` and `city` (TRX-176): the device's model, else the platform's
      // `n18.device.unknown.*`; its city, else `n18.city.unknown` (GAP-MOD03-89, -90).
      await enqueueNotification(tx, {
        templateCode: 'N18',
        recipient: { kind: 'member', userId: input.memberId },
        params: {
          sign_in_id: input.challengeId,
          platform: challenge?.platform ?? null,
          device: challenge?.device ?? null,
          city: challenge?.city ?? null,
        },
        dedupeKey: `n18:${input.challengeId}`,
      });
      // L4's notice (TRX-197): the raw model and city, null when unknown (no N18 fallback words).
      return { name: challenge?.model ?? null, city: challenge?.last_city ?? null };
    },

    async channels(tx, memberId) {
      const [row] = await tx.execute<{ phone: boolean; email_verified: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM phone_numbers
                        WHERE user_id = ${memberId}::uuid AND verified_at IS NOT NULL
                          AND released_at IS NULL AND sim_swap_detected_at IS NULL) AS phone,
               EXISTS (SELECT 1 FROM users
                        WHERE id = ${memberId}::uuid AND email_verified_at IS NOT NULL)
                 AS email_verified`);
      // GAP-MOD03-77: with no SIM-swap vendor, production keeps the code off the phone when a
      // verified e-mail can take it.
      if (options.phoneCodesBlocked && row?.email_verified) return ['email'];
      // E-mail always; SMS, WhatsApp and voice only to a verified number (GAP-MOD03-46).
      return row?.phone ? ['email', ...PHONE_CHANNELS] : ['email'];
    },
  };

  return {
    ...store,

    /** The member behind an address, for L1; deleted accounts are not found (rule 2). */
    async accountByEmail(email: string): Promise<PasswordAccount | null> {
      const [row] = await database.db.execute<{
        id: string;
        email: string;
        status: string;
        onboarding_step: number | null;
        locale: 'en' | 'pcm' | 'fr';
        password_hash: string | null;
        must_change: boolean | null;
      }>(sql`
        SELECT u.id::text AS id, ${email}::text AS email, u.status::text AS status,
               u.onboarding_step, u.locale::text AS locale,
               p.password_hash, p.must_change
          FROM users u LEFT JOIN password_credentials p ON p.user_id = u.id
         WHERE u.id = member_id_by_email(${email}) AND u.status <> 'deleted'`);
      if (!row) return null;
      return {
        ...toMember(row),
        email: row.email,
        locale: row.locale,
        passwordHash: row.password_hash,
        mustChange: row.must_change === true,
      };
    },

    /** A signed-in member, for L3 and re-auth; null once deleted. */
    async accountById(tx: Tx, memberId: string): Promise<PasswordAccount | null> {
      const [row] = await tx.execute<{
        id: string;
        email: string;
        status: string;
        onboarding_step: number | null;
        locale: 'en' | 'pcm' | 'fr';
        password_hash: string | null;
        must_change: boolean | null;
      }>(sql`
        SELECT u.id::text AS id, member_email(u.id)::text AS email, u.status::text AS status,
               u.onboarding_step, u.locale::text AS locale,
               p.password_hash, p.must_change
          FROM users u LEFT JOIN password_credentials p ON p.user_id = u.id
         WHERE u.id = ${memberId}::uuid AND u.status <> 'deleted'`);
      if (!row) return null;
      return {
        ...toMember(row),
        email: row.email,
        locale: row.locale,
        passwordHash: row.password_hash,
        mustChange: row.must_change === true,
      };
    },

    /** The verified number of a member, for a phone channel; null when there is none. */
    async verifiedPhone(tx: Tx, memberId: string): Promise<string | null> {
      const [row] = await tx.execute<{ e164: string }>(sql`
        SELECT e164::text AS e164 FROM phone_numbers
         WHERE user_id = ${memberId}::uuid AND verified_at IS NOT NULL
           AND released_at IS NULL AND sim_swap_detected_at IS NULL`);
      return row?.e164 ?? null;
    },

    /**
     * PM6 (rule 12). Locks the challenge row and records the answer once. For `not_me` it also
     * revokes the device and forces a reset: a `password_resets` row (source `not_me`) and
     * `must_change`, so the password stops signing in (GAP-MOD03-48). The sessions are ended by
     * the caller in the same transaction; the fraud case is MOD-05 / MOD-13's (GAP-MOD03-45).
     */
    async answer(
      tx: Tx,
      input: {
        memberId: string;
        challengeId: string;
        answer: 'was_me' | 'not_me';
        ip: string | null;
      },
    ): Promise<AnswerOutcome> {
      const [row] = await tx.execute<{ answer: string; device_id: string }>(sql`
        SELECT answer::text AS answer, device_id::text AS device_id FROM new_device_challenges
         WHERE id = ${input.challengeId}::uuid AND user_id = ${input.memberId}::uuid
           FOR UPDATE`);
      if (!row) return 'not_found';
      if (row.answer !== 'pending') return 'already_answered';
      await tx.execute(sql`
        UPDATE new_device_challenges SET answer = ${input.answer}::device_answer_t,
               answered_at = now()
         WHERE id = ${input.challengeId}::uuid`);
      if (input.answer === 'not_me') {
        await tx.execute(sql`
          UPDATE devices SET revoked_at = now(), trusted_at = NULL
           WHERE id = ${row.device_id}::uuid AND user_id = ${input.memberId}::uuid`);
        await tx.execute(sql`
          INSERT INTO password_resets (user_id, requested_ip, source)
          VALUES (${input.memberId}::uuid, ${inetOrNull(input.ip)}::inet, 'not_me')`);
        await tx.execute(sql`
          UPDATE password_credentials SET must_change = true, updated_at = now()
           WHERE user_id = ${input.memberId}::uuid`);
      }
      return 'answered';
    },
  };
};

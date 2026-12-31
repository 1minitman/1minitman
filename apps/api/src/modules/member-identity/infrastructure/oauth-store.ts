import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { inetOrNull } from '../../../platform/http/inet';
import type { OAuthAccount, OAuthStore } from '../application/oauth-sign-in';
import type { AccountStatus } from '../application/sign-in';
import { insertUnlessEmailTaken } from './new-account';

// The rows of Google and Apple sign-in (MOD-03-API-06a) [SQL]: `oauth_identities`, and for a
// sign-up `users` and `devices`. No row-level security on these tables; every statement names
// the member or the identity. Hashes travel as hex and are stored as `sha256_hash` bytes.

const bytes = (hex: string) => Buffer.from(hex, 'hex');

type AccountRow = {
  id: string;
  status: string;
  onboarding_step: number | null;
  email: string;
  locale: 'en' | 'pcm' | 'fr';
  password_hash: string | null;
  must_change: boolean | null;
  provider_linked: boolean;
};

const toAccount = (row: AccountRow): OAuthAccount => ({
  id: row.id,
  status: row.status as AccountStatus,
  onboardingStep: row.onboarding_step,
  email: row.email,
  locale: row.locale,
  passwordHash: row.password_hash,
  mustChange: row.must_change === true,
  providerLinked: row.provider_linked,
});

/** A live account (rule 2: deleted ones are never found), with its password and links. */
const accountWhere = (
  provider: string,
  where: ReturnType<typeof sql>,
  email: ReturnType<typeof sql>,
) => sql`
  SELECT u.id::text AS id, u.status::text AS status, u.onboarding_step, ${email}::text AS email,
         u.locale::text AS locale, p.password_hash, p.must_change,
         EXISTS (SELECT 1 FROM oauth_identities o
                  WHERE o.user_id = u.id AND o.provider = ${provider}::oauth_provider_t
                    AND o.unlinked_at IS NULL) AS provider_linked
    FROM users u
    LEFT JOIN password_credentials p ON p.user_id = u.id
   WHERE ${where} AND u.deleted_at IS NULL`;

/** `uq_oauth_sub` or `uq_oauth_user_provider`: the identity or the member is taken meanwhile. */
const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { code?: unknown }).code === '23505' ||
    (error as { cause?: { code?: unknown } }).cause?.code === '23505');

export const createOAuthStore = (database: Database): OAuthStore => ({
  async identity(provider, sub) {
    const [row] = await database.db.execute<{
      identity_id: string;
      id: string;
      status: string;
      onboarding_step: number | null;
    }>(sql`
      SELECT o.id::text AS identity_id, u.id::text AS id, u.status::text AS status,
             u.onboarding_step
        FROM oauth_identities o JOIN users u ON u.id = o.user_id
       WHERE o.provider = ${provider}::oauth_provider_t AND o.provider_sub = ${sub}
         AND o.unlinked_at IS NULL AND u.deleted_at IS NULL`);
    if (!row) return null;
    return {
      identityId: row.identity_id,
      member: {
        id: row.id,
        status: row.status as AccountStatus,
        onboardingStep: row.onboarding_step,
      },
    };
  },

  async accountByEmail(email, provider) {
    const [row] = await database.db.execute<AccountRow>(
      // `users.email` is read through the guarded functions (P-0459, TRX-251).
      accountWhere(provider, sql`u.id = member_id_by_email(${email})`, sql`${email}`),
    );
    return row ? toAccount(row) : null;
  },

  async accountById(tx, memberId, provider) {
    const [row] = await tx.execute<AccountRow>(
      accountWhere(provider, sql`u.id = ${memberId}::uuid`, sql`member_email(u.id)`),
    );
    return row ? toAccount(row) : null;
  },

  async newMemberId() {
    const [row] = await database.db.execute<{ id: string }>(sql`SELECT uuid_v7()::text AS id`);
    return row!.id;
  },

  async createAccount(tx, input) {
    const created = await insertUnlessEmailTaken<{ id: string }>(
      tx,
      sql`
      INSERT INTO users (id, email, email_verified_at, first_name, last_name, status,
                         onboarding_step, signup_path, locale)
      VALUES (${input.memberId}::uuid, ${input.email}, now(), ${input.firstName},
              ${input.lastName}, 'onboarding', 3, ${input.provider}::signup_path_t,
              ${input.locale}::app_locale)
      RETURNING id::text AS id`,
    );
    if (created.length === 0) return null;
    const [device] = await tx.execute<{ id: string }>(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, integrity_verdict,
                           integrity_checked_at, last_ip, model, os_version, last_city)
      VALUES (${input.memberId}::uuid, ${bytes(input.device.fingerprintHash)},
              ${input.device.platform}::platform_t, ${input.device.integrity}, now(),
              ${inetOrNull(input.device.ip)}::inet, ${input.device.model ?? null},
              ${input.device.osVersion ?? null}, ${input.device.city ?? null})
      RETURNING id::text AS id`);
    return { deviceId: device!.id };
  },

  async linkIdentity(tx, input) {
    try {
      // A savepoint, so a unique violation leaves the member transaction usable.
      return await tx.transaction(async (inner: Tx) => {
        // GAP-MOD03-30: linking the same identity again brings its unlinked row back.
        const revived = await inner.execute<{ id: string }>(sql`
          UPDATE oauth_identities
             SET unlinked_at = NULL, linked_via = ${input.linkedVia}, linked_at = now(),
                 provider_email = ${input.email}, email_verified = ${input.emailVerified},
                 is_private_relay = ${input.isPrivateRelay},
                 name_shared = name_shared OR ${input.nameShared}, last_used_at = now()
           WHERE id = (SELECT id FROM oauth_identities
                        WHERE user_id = ${input.memberId}::uuid
                          AND provider = ${input.provider}::oauth_provider_t
                          AND provider_sub = ${input.sub} AND unlinked_at IS NOT NULL
                        ORDER BY unlinked_at DESC LIMIT 1)
          RETURNING id::text AS id`);
        if (revived.length > 0) return 'linked' as const;
        await inner.execute(sql`
          INSERT INTO oauth_identities (user_id, provider, provider_sub, provider_email,
                                        email_verified, is_private_relay, name_shared,
                                        linked_via, last_used_at)
          VALUES (${input.memberId}::uuid, ${input.provider}::oauth_provider_t, ${input.sub},
                  ${input.email}, ${input.emailVerified}, ${input.isPrivateRelay},
                  ${input.nameShared}, ${input.linkedVia}, now())`);
        return 'linked' as const;
      });
    } catch (error) {
      if (isUniqueViolation(error)) return 'conflict';
      throw error;
    }
  },

  async touchIdentity(tx, identityId) {
    await tx.execute(sql`
      UPDATE oauth_identities SET last_used_at = now() WHERE id = ${identityId}::uuid`);
  },
});

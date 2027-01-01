import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// Test fixtures that write columns API code must never name (TRX-199). API tests seed through these
// and then check the seeded value appears in no response, without naming the column themselves.

/**
 * A `face_templates` row for `userId` holding `sealedRef` as the sealed template reference and
 * `fingerprint` as the de-duplication fingerprint. Call it in an owner or worker transaction.
 */
export const insertFaceTemplateFixture = async (
  tx: Pick<Tx, 'execute'>,
  input: { userId: string; vendor: string; sealedRef: Uint8Array; fingerprint: Uint8Array },
): Promise<void> => {
  await tx.execute(sql`
    INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
    VALUES (${input.userId}, ${input.vendor}, ${Buffer.from(input.sealedRef)},
            ${Buffer.from(input.fingerprint)})`);
};

// Remote config in tests (P-0480). Keys come from migrations, and only the owner login changes a
// value outside the console's approval path; the app logins read config but never write it. A test
// that needs another value sets it here, as the owner (`DATABASE_MIGRATION_URL`), and gets the old
// value back afterwards, even when the test fails. A test that only needs the value inside one
// transaction can instead run that transaction as the owner, change the value, and then
// `SET LOCAL ROLE` to the app login under test; the rollback puts it back.

/** The advisory lock a config change holds for `key`, so two files changing one key take turns. */
const configLockKey = (key: string) => `test-config:${key}`;

/**
 * Runs `run` with each key of `values` set to its value, as the owner, and puts every old value
 * back afterwards. The values are committed, so other connections read them too; a lock per key
 * (held on the owner connection until the values are back) makes a second test changing the same
 * key wait for this one. Every key must exist already: a missing one is refused, never added.
 */
export const withRemoteConfigForTest = async <T>(
  values: Readonly<Record<string, unknown>>,
  run: () => Promise<T>,
  url: string | undefined = process.env.DATABASE_MIGRATION_URL,
): Promise<T> => {
  const { default: postgres } = await import('postgres');
  const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
  const keys = Object.keys(values).sort();
  // Values travel as JSON text cast through text: a key that is not set holds JSON null, which a
  // bound null would send as SQL NULL (refused by the NOT NULL column), and a parameter typed
  // jsonb would be JSON-encoded a second time (7 stored as the string "7").
  const held: { key: string; text: string }[] = [];
  try {
    for (const key of keys) {
      await owner`SELECT pg_advisory_lock(hashtextextended(${configLockKey(key)}, 0))`;
    }
    for (const key of keys) {
      const [row] = await owner<{ text: string }[]>`
        SELECT value::text AS text FROM remote_config WHERE key = ${key}`;
      if (!row) throw new Error(`withRemoteConfigForTest: remote_config has no key ${key}`);
      held.push({ key, text: row.text });
    }
    for (const key of keys) {
      await owner`
        UPDATE remote_config SET value = ${JSON.stringify(values[key] ?? null)}::text::jsonb
         WHERE key = ${key}`;
    }
    return await run();
  } finally {
    for (const { key, text } of held) {
      await owner`UPDATE remote_config SET value = ${text}::text::jsonb WHERE key = ${key}`;
    }
    await owner`SELECT pg_advisory_unlock_all()`;
    await owner.end();
  }
};

// A member's role in tests (P-0509). Roles, plans, the verified flag, grants and role history are
// written only by the entitlement service's definer functions (MOD-10 rule 4; P-0459, P-0507), so
// the app logins (app_api, app_admin_api, app_worker) may not set them, even in a fixture. A test
// that needs a member with a given role sets it here, as the owner (`DATABASE_MIGRATION_URL`), in
// one committed transaction, so every login reads it. Nothing is put back: the member is the
// test's own and goes with its clean-up.

/** The roles a verified member has (the users CHECK: they need `is_verified`). */
const VERIFIED_ROLES = new Set(['ACTIVE', 'CLASSIC', 'SUPER']);

export interface MemberRoleForTest {
  role: 'BASIC' | 'PENDING_REVIEW' | 'ACTIVE' | 'CLASSIC' | 'SUPER';
  /** Default `free`. */
  plan?: 'free' | 'premium' | 'gold';
  /** Default: true for ACTIVE, CLASSIC and SUPER, false otherwise. */
  verified?: boolean;
  /** An `entitlement_grants` row to add first; its id is returned. */
  grant?: {
    source: 'subscription' | 'trial' | 'badge' | 'admin_comp' | 'restriction_credit';
    /** Required except for `badge` (the table's CHECKs). */
    plan?: 'premium' | 'gold';
    startsAt?: Date;
    endsAt?: Date;
    adminId?: string;
  };
  /** A `role_history` row to add, from the member's role before this call to `role`. */
  history?: { reason: string; actorKind?: 'member' | 'admin' | 'system'; createdAt?: Date };
}

/**
 * Sets `memberId`'s role, plan and verified flag as the owner, optionally adding a grant and a
 * role-history row first, in one transaction. Returns the grant's id, or null without a grant.
 * A grant's start and a history row's time default to the database's now(), never this process's
 * clock: the functions under test compare them with now(), and a database clock a moment behind
 * the host's put a fresh Gold move after the first request it should count (0089's abroad
 * limit, P-1381).
 */
export const setMemberRoleForTest = async (
  memberId: string,
  input: MemberRoleForTest,
  url: string | undefined = process.env.DATABASE_MIGRATION_URL,
): Promise<{ grantId: string | null }> => {
  const { default: postgres } = await import('postgres');
  const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
  const plan = input.plan ?? 'free';
  const verified = input.verified ?? VERIFIED_ROLES.has(input.role);
  try {
    return await owner.begin(async (tx) => {
      const [before] = await tx<{ role: string; plan: string }[]>`
        SELECT role::text AS role, plan::text AS plan FROM users WHERE id = ${memberId} FOR UPDATE`;
      if (!before) throw new Error(`setMemberRoleForTest: no member ${memberId}`);
      let grantId: string | null = null;
      if (input.grant) {
        const g = input.grant;
        const badge = g.source === 'badge';
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO entitlement_grants (user_id, source, plan_code, grants_verified, starts_at,
                                          ends_at, admin_id)
          VALUES (${memberId}, ${g.source}::grant_source_t, ${g.plan ?? null}::plan_t, ${badge},
                  COALESCE(${g.startsAt ?? null}::timestamptz, now()), ${g.endsAt ?? null},
                  ${g.adminId ?? null})
          RETURNING id::text AS id`;
        grantId = row!.id;
      }
      await tx`
        UPDATE users
           SET is_verified = ${verified},
               verified_at = CASE WHEN ${verified} THEN COALESCE(verified_at, now()) END,
               role = ${input.role}::member_role_t, plan = ${plan}::plan_t,
               role_recomputed_at = now()
         WHERE id = ${memberId}`;
      if (input.history) {
        const h = input.history;
        await tx`
          INSERT INTO role_history (user_id, from_role, to_role, from_plan, to_plan, reason,
                                    actor_kind, created_at)
          VALUES (${memberId}, ${before.role}::member_role_t, ${input.role}::member_role_t,
                  ${before.plan}::plan_t, ${plan}::plan_t, ${h.reason},
                  ${h.actorKind ?? 'system'}::actor_kind_t,
                  COALESCE(${h.createdAt ?? null}::timestamptz, now()))`;
      }
      return { grantId };
    });
  } finally {
    await owner.end();
  }
};

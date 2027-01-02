import type { MemberSettingsUpdate } from '@1minitman/contracts';
import { withMemberTx, type Database } from '@1minitman/db';
import {
  parseMemberEntitlements,
  type EntitlementCache,
  type EntitlementSource,
} from '@1minitman/entitlements';
import type { RedisClient } from 'bun';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// The member's own account (MOD-03-API-08; GAP-MOD03-22, TRX-144): `GET /v1/me`, settings,
// sessions and the entitlement source. Every query names the member from the verified token.

const iso = (value: string | null) => (value === null ? null : new Date(value).toISOString());

export interface MeRow {
  id: string;
  email: string;
  email_verified_at: string | null;
  first_name: string | null;
  last_name: string | null;
  status: string;
  role: string;
  plan: string;
  is_verified: boolean;
  onboarding_step: number;
  onboarding_completed_at: string | null;
  locale: string;
  country: string | null;
  deletion_scheduled_for?: string;
}

/**
 * The `user_settings` column defaults (baseline v3.4), for a member who has no row yet. The
 * integration test compares them with the database's own defaults.
 */
export const SETTINGS_DEFAULTS = {
  theme: 'system',
  data_saver: false,
  haptics_enabled: true,
  sounds_enabled: false,
  reduce_motion: null,
  show_active_status: true,
  discreet_mode: false,
  show_plan_ring: true,
  send_read_receipts: true,
  // P-1276 (0352): the 1-Minute Intro length (D17 Accessibility).
  intro_time: 'standard',
} as const;
type SettingsField = keyof typeof SETTINGS_DEFAULTS;
const SETTINGS_FIELDS = Object.keys(SETTINGS_DEFAULTS) as SettingsField[];

/** Column names as SQL fragments: the body's keys never reach the query text. */
const COLUMN: Record<SettingsField, SQL> = {
  theme: sql`theme`,
  data_saver: sql`data_saver`,
  haptics_enabled: sql`haptics_enabled`,
  sounds_enabled: sql`sounds_enabled`,
  reduce_motion: sql`reduce_motion`,
  show_active_status: sql`show_active_status`,
  discreet_mode: sql`discreet_mode`,
  show_plan_ring: sql`show_plan_ring`,
  send_read_receipts: sql`send_read_receipts`,
  intro_time: sql`intro_time`,
};
const VALUE: Record<SettingsField, (value: unknown) => SQL> = {
  ...(Object.fromEntries(
    SETTINGS_FIELDS.map((field) => [field, (value: unknown) => sql`${value}`]),
  ) as Record<SettingsField, (value: unknown) => SQL>),
  theme: (value) => sql`${value}::theme_t`,
  intro_time: (value) => sql`${value}::intro_time_t`,
};

export type MemberSettings = Record<SettingsField, unknown> & {
  locale: string;
  coach_tips_done_at: string | null;
  show_distance: boolean;
  incognito: boolean;
  /** P-1441: the member's own pause and when it began (null while not paused). */
  paused: boolean;
  paused_at: string | null;
};

/** The `profiles` column defaults (baseline v3.4) of the two D17 switches, before a profile exists. */
export const PROFILE_PRIVACY_DEFAULTS = { show_distance: true, incognito: false } as const;

/** P-1034 (TRX-810): Incognito is Gold; a refusal upsells D15 on the Gold plan, as Invisible does. */
export const INCOGNITO_ENTITLEMENT = 'discovery.incognito';
export const INCOGNITO_UPSELL = 'D15?plan=gold';

/** `set_profile_privacy()`'s refusals as problems: the key (42501, hint), no profile (P0002). */
const privacyRefusal = (error: unknown): ProblemError | null => {
  for (
    let e = error as { code?: unknown; hint?: unknown; cause?: unknown } | undefined;
    e;
    e = e.cause as never
  ) {
    if (e.code === '42501' && e.hint === INCOGNITO_ENTITLEMENT) {
      return new ProblemError('entitlement', {
        entitlement: INCOGNITO_ENTITLEMENT,
        upsell: INCOGNITO_UPSELL,
      });
    }
    if (e.code === 'P0002') {
      return new ProblemError('illegal_state', {
        detail: 'Your profile is not set up yet, so these switches cannot be changed.',
      });
    }
  }
  return null;
};

export interface MemberSessionRow {
  id: string;
  auth_method: string;
  created_at: string;
  last_used_at: string;
  city: string | null;
  device: { platform: string; model: string | null } | null;
  current: boolean;
}

export interface AccountRepository {
  me(memberId: string): Promise<MeRow | null>;
  settings(memberId: string): Promise<MemberSettings | null>;
  updateSettings(memberId: string, change: MemberSettingsUpdate): Promise<MemberSettings | null>;
  sessions(memberId: string, currentSessionId: string): Promise<MemberSessionRow[]>;
}

export const createAccountRepository = (database: Database): AccountRepository => {
  const readSettings = async (
    tx: Parameters<Parameters<typeof withMemberTx>[2]>[0],
    memberId: string,
  ): Promise<MemberSettings | null> => {
    const [row] = await tx.execute<Record<string, unknown> & { has_row: boolean }>(sql`
      SELECT u.locale::text AS locale, s.user_id IS NOT NULL AS has_row,
             s.theme::text AS theme, s.data_saver, s.haptics_enabled, s.sounds_enabled,
             s.reduce_motion, s.show_active_status, s.discreet_mode, s.show_plan_ring,
             s.send_read_receipts, s.intro_time::text AS intro_time,
             s.coach_tips_done_at::text AS coach_tips_done_at,
             p.show_distance, p.incognito, p.paused_at::text AS paused_at
        FROM users u LEFT JOIN user_settings s ON s.user_id = u.id
        LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = ${memberId}::uuid`);
    if (!row) return null;
    const values = row.has_row
      ? Object.fromEntries(SETTINGS_FIELDS.map((field) => [field, row[field]]))
      : { ...SETTINGS_DEFAULTS };
    return {
      ...values,
      locale: row.locale as string,
      coach_tips_done_at: iso((row.coach_tips_done_at as string | null) ?? null),
      // P-1034: the member's own stored choice (no profile yet: the column defaults).
      show_distance:
        typeof row.show_distance === 'boolean'
          ? row.show_distance
          : PROFILE_PRIVACY_DEFAULTS.show_distance,
      incognito:
        typeof row.incognito === 'boolean' ? row.incognito : PROFILE_PRIVACY_DEFAULTS.incognito,
      // P-1441: the member's own pause (no profile yet: not paused).
      paused: row.paused_at !== null && row.paused_at !== undefined,
      paused_at: iso((row.paused_at as string | null | undefined) ?? null),
    } as MemberSettings;
  };

  return {
    async me(memberId) {
      return withMemberTx(database, memberId, async (tx) => {
        const [row] = await tx.execute<Record<string, unknown>>(sql`
          SELECT id::text AS id, member_email(id)::text AS email,
                 email_verified_at::text AS email_verified_at, first_name, last_name,
                 status::text AS status, role::text AS role, plan::text AS plan, is_verified,
                 onboarding_step, onboarding_completed_at::text AS onboarding_completed_at,
                 locale::text AS locale, country::text AS country,
                 deletion_scheduled_for::text AS deletion_scheduled_for
            FROM users WHERE id = ${memberId}::uuid AND status <> 'deleted'`);
        if (!row) return null;
        const { deletion_scheduled_for: deletion, ...rest } = row;
        return {
          ...rest,
          email_verified_at: iso(row.email_verified_at as string | null),
          onboarding_completed_at: iso(row.onboarding_completed_at as string | null),
          ...(row.status === 'deletion_pending' && deletion
            ? { deletion_scheduled_for: iso(deletion as string)! }
            : {}),
        } as MeRow;
      });
    },

    settings: (memberId) => withMemberTx(database, memberId, (tx) => readSettings(tx, memberId)),

    async updateSettings(memberId, change) {
      return withMemberTx(database, memberId, async (tx) => {
        const fields = SETTINGS_FIELDS.filter((field) => field in change);
        if (change.locale !== undefined) {
          const updated = await tx.execute(sql`
            UPDATE users SET locale = ${change.locale}::app_locale, updated_at = now()
             WHERE id = ${memberId}::uuid RETURNING id`);
          if (updated.length === 0) return null;
        }
        if (fields.length > 0) {
          const columns = sql.join(
            fields.map((field) => COLUMN[field]),
            sql`, `,
          );
          const values = sql.join(
            fields.map((field) => VALUE[field](change[field])),
            sql`, `,
          );
          const sets = sql.join(
            fields.map((field) => sql`${COLUMN[field]} = EXCLUDED.${COLUMN[field]}`),
            sql`, `,
          );
          await tx.execute(sql`
            INSERT INTO user_settings (user_id, ${columns})
            SELECT id, ${values} FROM users WHERE id = ${memberId}::uuid
            ON CONFLICT (user_id) DO UPDATE SET ${sets}, updated_at = now()`);
        }
        // P-1034 (TRX-810): the two profile switches go through set_profile_privacy(), the one
        // write app_api has to them (the column UPDATE is withheld, P-0962).
        if (change.show_distance !== undefined || change.incognito !== undefined) {
          await tx
            .execute(
              sql`SELECT * FROM set_profile_privacy(${memberId}::uuid,
                    ${change.show_distance ?? null}::boolean, ${change.incognito ?? null}::boolean)`,
            )
            .catch((error: unknown) => {
              throw privacyRefusal(error) ?? error;
            });
        }
        // P-1441 (TRX-1216): the pause goes through set_profile_pause(), the one write app_api has
        // to profiles.paused_at; is_hidden is never touched.
        if (change.paused !== undefined) {
          await tx
            .execute(sql`SELECT set_profile_pause(${memberId}::uuid, ${change.paused}::boolean)`)
            .catch((error: unknown) => {
              throw privacyRefusal(error) ?? error;
            });
        }
        // C8's coach (TRX-196): the first time is kept. A repeat updates no row, so the
        // `trg_settings_upd` trigger leaves `updated_at` as it was.
        if (change.coach_tips_done === true) {
          await tx.execute(sql`
            INSERT INTO user_settings (user_id, coach_tips_done_at)
            SELECT id, now() FROM users WHERE id = ${memberId}::uuid
            ON CONFLICT (user_id) DO UPDATE SET coach_tips_done_at = EXCLUDED.coach_tips_done_at
             WHERE user_settings.coach_tips_done_at IS NULL`);
        }
        return readSettings(tx, memberId);
      });
    },

    async sessions(memberId, currentSessionId) {
      return withMemberTx(database, memberId, async (tx) => {
        const rows = await tx.execute<{
          id: string;
          auth_method: string;
          created_at: string;
          last_used_at: string;
          city: string | null;
          platform: string | null;
          model: string | null;
        }>(sql`
          SELECT s.id::text AS id, s.auth_method, s.created_at::text AS created_at,
                 s.last_used_at::text AS last_used_at, s.city,
                 d.platform::text AS platform, d.model
            FROM sessions s LEFT JOIN devices d ON d.id = s.device_id
           WHERE s.user_id = ${memberId}::uuid AND s.revoked_at IS NULL
             AND s.absolute_expires_at > now()
           ORDER BY s.last_used_at DESC, s.id DESC`);
        return rows.map((row) => ({
          id: row.id,
          auth_method: row.auth_method,
          created_at: iso(row.created_at)!,
          last_used_at: iso(row.last_used_at)!,
          city: row.city,
          device: row.platform ? { platform: row.platform, model: row.model } : null,
          current: row.id === currentSessionId,
        }));
      });
    },
  };
};

/** The resolver's source: `v_member_entitlements` (ruling R2). */
export const postgresEntitlementSource = (database: Database): EntitlementSource => ({
  load: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{
        role: string;
        plan: string;
        is_verified: boolean;
        is_restricted: boolean;
        entitlements: unknown;
        matrix_version: string;
      }>(sql`
        SELECT e.role::text AS role, e.plan::text AS plan, e.is_verified, e.is_restricted,
               e.entitlements, v.version::text AS matrix_version
          FROM v_member_entitlements e CROSS JOIN entitlement_matrix_version v
         WHERE e.user_id = ${memberId}::uuid`);
      if (!row) return null;
      return {
        ...parseMemberEntitlements({
          role: row.role,
          plan: row.plan,
          isVerified: row.is_verified,
          isRestricted: row.is_restricted,
          entitlements: row.entitlements,
        }),
        matrixVersion: Number(row.matrix_version),
      };
    }),
  // MOD-10 rule 18 (migration 0115): one primary-key read per cached answer.
  matrixVersion: async () => {
    const [row] = await database.db.execute<{ version: string }>(
      sql`SELECT version::text AS version FROM entitlement_matrix_version`,
    );
    return Number(row?.version ?? 0);
  },
});

/** Every Redis command on a request has a timeout (1MM-STD-16 §6). */
export const ENTITLEMENT_CACHE_TIMEOUT_MS = 100;

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each command.
const timed = async <T>(promise: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`entitlement cache timed out after ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** `ent:{user_id}` in Redis. */
export const redisEntitlementCache = (
  redis: Pick<RedisClient, 'get' | 'set'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): EntitlementCache => ({
  get: (key) => timed(redis.get(key), timeoutMs),
  set: async (key, value, seconds) => {
    await timed(redis.set(key, value, 'EX', seconds), timeoutMs);
  },
});

import { sql, type SQL } from 'drizzle-orm';
import type { Database } from './client';
import type { Tx } from './transactions';

// P-1414 (TRX-1189; GAP-MOD11-56): a broadcast's audience and rule 16, in one place. The admin
// API's estimate (MOD-11-API-05a, `estimateReach`) counts with these fragments and the worker's
// fan-out (MOD-11-API-05b, `fanOutNext`) writes rows with them, so the two cannot drift; a parity
// test holds that the estimate's counts equal the rows the fan-out writes for the same members.
// Every fragment is a condition on `users u`.

/** The audience keys of a broadcast (the contracts' `BroadcastAudience`); every key narrows. */
export interface BroadcastAudienceFilter {
  countries?: readonly string[];
  city_ids?: readonly (string | number)[];
  roles?: readonly string[];
  plans?: readonly string[];
  locales?: readonly string[];
  active_within_days?: number;
}

/** Each value of `list` as text: `ANY(SELECT jsonb_array_elements_text(…))`. */
const anyOf = (list: readonly (string | number)[]) =>
  sql`ANY (SELECT jsonb_array_elements_text(${JSON.stringify(list.map(String))}::jsonb))`;

/** GAP-MOD11-27: every key narrows; `{}` is every member (rule 16 then keeps the active ones). */
export const broadcastAudienceWhere = (audience: BroadcastAudienceFilter): SQL => {
  const where: SQL[] = [sql`true`];
  if (audience.countries) where.push(sql`u.country::text = ${anyOf(audience.countries)}`);
  if (audience.city_ids) {
    where.push(sql`EXISTS (SELECT 1 FROM profiles p
                            WHERE p.user_id = u.id AND p.city_id::text = ${anyOf(audience.city_ids)})`);
  }
  if (audience.roles) where.push(sql`u.role::text = ${anyOf(audience.roles)}`);
  if (audience.plans) where.push(sql`u.plan::text = ${anyOf(audience.plans)}`);
  if (audience.locales) where.push(sql`u.locale::text = ${anyOf(audience.locales)}`);
  if (audience.active_within_days !== undefined) {
    where.push(
      sql`u.last_active_at >= now() - make_interval(days => ${audience.active_within_days})`,
    );
  }
  return sql.join(where, sql` AND `);
};

/** The remote-config key of rule 16's daily cap. */
export const BROADCAST_MAX_PER_DAY_KEY = 'notifications.broadcast_max_per_day';

/** What rule 16 needs: the daily cap and the broadcast's category. */
export interface BroadcastRuleFacts {
  cap: number;
  category: {
    is_transactional: boolean;
    is_marketing: boolean;
    default_push: boolean;
    default_email: boolean;
  };
}

/** The cap and the category, or null when either is not seeded (the caller waits or refuses). */
export const readBroadcastRuleFacts = async (
  tx: Tx | Database['db'],
  categoryKey: string,
): Promise<BroadcastRuleFacts | null> => {
  const [row] = (await tx.execute(sql`
    SELECT (SELECT (value #>> '{}')::int FROM remote_config
             WHERE key = ${BROADCAST_MAX_PER_DAY_KEY}) AS cap,
           c.is_transactional, c.is_marketing, c.default_push, c.default_email
      FROM notification_categories c WHERE c.key = ${categoryKey}`)) as unknown as {
    cap: number | null;
    is_transactional: boolean;
    is_marketing: boolean;
    default_push: boolean;
    default_email: boolean;
  }[];
  if (!row || row.cap === null) return null;
  return {
    cap: Number(row.cap),
    category: {
      is_transactional: row.is_transactional,
      is_marketing: row.is_marketing,
      default_push: row.default_push,
      default_email: row.default_email,
    },
  };
};

/**
 * Rule 16 (GAP-MOD11-31, -35; coordinator 10 Dec 2026), as named conditions on `users u`, so the
 * estimate can count each reason a member is left out and the fan-out can write the members it
 * reaches. A member is reached on a channel when they are `active`; for a marketing category,
 * their latest `marketing` consent is a grant; they had fewer than the cap of other broadcasts in
 * the last 24 hours; the category is on for the channel (their switch, else the category's
 * default; in-app on); and the channel can reach them (an active push token; a verified e-mail
 * that is not suppressed, where a transactional category still reaches an `unsubscribe_marketing`
 * address, rule 13).
 *
 * `excludeBroadcastId`: the fan-out's own broadcast, whose rows already written do not count
 * against the cap (a batch written again after a crash sees them); the estimate has none yet.
 */
export const broadcastRuleSixteen = (
  categoryKey: string,
  facts: BroadcastRuleFacts,
  excludeBroadcastId: string | null = null,
) => {
  const { category, cap } = facts;
  const pref = (channel: string, fallback: boolean) =>
    sql`coalesce((SELECT np.enabled FROM notification_preferences np
                   WHERE np.user_id = u.id AND np.category_key = ${categoryKey}
                     AND np.channel = ${channel}::notif_channel_t), ${fallback})`;
  const suppressedReasons = category.is_transactional
    ? sql`AND s.reason <> 'unsubscribe_marketing'`
    : sql``;
  const others =
    excludeBroadcastId === null ? sql`` : sql`AND n.broadcast_id <> ${excludeBroadcastId}::uuid`;
  return {
    active: sql`u.status = 'active'`,
    consentOk: category.is_marketing
      ? sql`coalesce((SELECT c.action = 'granted' FROM consent_records c
                       WHERE c.user_id = u.id AND c.kind = 'marketing'
                       ORDER BY c.created_at DESC, c.id DESC LIMIT 1), false)`
      : sql`true`,
    capOk: sql`(SELECT count(DISTINCT n.broadcast_id) FROM notifications n
                 WHERE n.user_id = u.id AND n.broadcast_id IS NOT NULL ${others}
                   AND n.created_at > now() - interval '24 hours') < ${cap}`,
    pushOn: pref('push', category.default_push),
    pushReach: sql`EXISTS (SELECT 1 FROM push_tokens t
                            WHERE t.user_id = u.id AND t.is_active AND t.invalidated_at IS NULL
                              AND t.os_permission <> 'denied')`,
    emailOn: pref('email', category.default_email),
    emailReach: sql`u.email_verified_at IS NOT NULL`,
    emailSuppressed: sql`EXISTS (SELECT 1 FROM email_suppressions s
                                  WHERE s.email = u.email ${suppressedReasons})`,
    inAppOn: pref('in_app', true),
  };
};

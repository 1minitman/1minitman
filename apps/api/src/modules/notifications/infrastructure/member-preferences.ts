import { createHash } from 'node:crypto';
import type {
  EmailUnsubscribeState,
  NotificationPreferences,
  NotificationPreferencesUpdate,
  PreferenceChannel,
} from '@1minitman/contracts';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import {
  effectiveValue,
  planChanges,
  preferencesOut,
  switchKey,
  type CategoryOffer,
  type MemberChoices,
} from '../domain/preferences';

// NT1 storage (MOD-11-API-03; TRX-190; GAP-MOD11-03). `notification_preferences`, `push_tokens`
// and `user_settings` have no row-level security: every statement names the member. Quiet hours
// and discreet mode live in `user_settings`; a member without a row reads the column defaults.

export interface MemberPreferences {
  read(memberId: string): Promise<NotificationPreferences>;
  /** All or nothing; throws the refusals of `planChanges`. */
  update(memberId: string, input: NotificationPreferencesUpdate): Promise<NotificationPreferences>;
}

type Row = Record<string, unknown>;
const rows = async (tx: Tx, query: SQL): Promise<Row[]> =>
  (await tx.execute(query)) as unknown as Row[];

/** `time` as "HH:MM". */
const hhmm = (value: unknown) => String(value).slice(0, 5);

/** A clock time `HH:MM`, 00:00 to 23:59. */
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The quiet hours of a member with no `user_settings` row: `notifications.quiet_start` and
 * `notifications.quiet_end` (P-1000; never read before), else the column defaults of
 * `user_settings` [SQL] (TRX-190 (7)), the same 23:00 to 07:00 the keys are seeded with.
 */
const defaultQuietHours = async (tx: Tx) => {
  const found = await rows(
    tx,
    sql`SELECT key, value #>> '{}' AS value FROM remote_config
         WHERE key IN ('notifications.quiet_start', 'notifications.quiet_end')`,
  );
  const of = (key: string, fallback: string) => {
    const value = found.find((row) => row.key === key)?.value;
    return typeof value === 'string' && CLOCK.test(value) ? value : fallback;
  };
  return {
    enabled: true,
    start: of('notifications.quiet_start', '23:00'),
    end: of('notifications.quiet_end', '07:00'),
  };
};

/** Every category in `sort` order, with the push and e-mail switches its active templates use. */
const offersOf = async (tx: Tx): Promise<CategoryOffer[]> => {
  const found = await rows(
    tx,
    sql`SELECT c.key, c.label_key, c.is_transactional, c.is_marketing, c.default_push,
               c.default_email,
               ARRAY(SELECT DISTINCT ch::text FROM notification_templates t, unnest(t.channels) ch
                      WHERE t.category_key = c.key AND t.is_active
                        AND ch::text IN ('push', 'email')) AS channels,
               ARRAY(SELECT DISTINCT ch::text
                       FROM notification_templates t, unnest(t.required_channels) ch
                      WHERE t.category_key = c.key AND t.is_active
                        AND ch::text IN ('push', 'email')) AS required
          FROM notification_categories c
         ORDER BY c.sort, c.key`,
  );
  const order: PreferenceChannel[] = ['push', 'email'];
  const list = (value: unknown) => {
    const names = (value as string[] | null) ?? [];
    return order.filter((channel) => names.includes(channel));
  };
  return found.map((row) => ({
    key: row.key as string,
    labelKey: row.label_key as string,
    isTransactional: row.is_transactional as boolean,
    isMarketing: row.is_marketing as boolean,
    defaults: { push: row.default_push as boolean, email: row.default_email as boolean },
    // A marketing category's messages are broadcasts, not templates (rule 17): it always offers
    // both switches, which the broadcast reach reads (TRX-190 (1)).
    channels: row.is_marketing ? order : list(row.channels),
    required: list(row.required),
  }));
};

const choicesOf = async (tx: Tx, memberId: string): Promise<MemberChoices> => {
  const switches = await rows(
    tx,
    sql`SELECT category_key, channel::text AS channel, enabled FROM notification_preferences
         WHERE user_id = ${memberId}::uuid`,
  );
  const [settings] = await rows(
    tx,
    sql`SELECT quiet_hours_enabled, quiet_hours_start::text AS quiet_hours_start,
               quiet_hours_end::text AS quiet_hours_end, discreet_mode
          FROM user_settings WHERE user_id = ${memberId}::uuid`,
  );
  const [consent] = await rows(
    tx,
    // As the broadcast reach reads it (`estimateReach`): the newest record decides.
    sql`SELECT action::text AS action FROM consent_records
         WHERE user_id = ${memberId}::uuid AND kind = 'marketing'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  const tokens = await rows(
    tx,
    sql`SELECT os_permission FROM push_tokens WHERE user_id = ${memberId}::uuid AND is_active`,
  );
  return {
    switches: new Map(
      switches.map((s) => [
        switchKey(s.category_key as string, s.channel as PreferenceChannel),
        s.enabled as boolean,
      ]),
    ),
    quietHours: settings
      ? {
          enabled: settings.quiet_hours_enabled as boolean,
          start: hhmm(settings.quiet_hours_start),
          end: hhmm(settings.quiet_hours_end),
        }
      : await defaultQuietHours(tx),
    discreetMode: settings ? (settings.discreet_mode as boolean) : false,
    marketingConsent: consent?.action === 'granted',
    tokenPermissions: tokens.map((t) => t.os_permission as string),
  };
};

const readIn = async (tx: Tx, memberId: string) =>
  preferencesOut(await offersOf(tx), await choicesOf(tx, memberId));

/** Serialises two changes of one member, so the quiet-hours check reads what the other wrote. */
const lockMember = (tx: Tx, memberId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('nt1:' || ${memberId}))`);

/** The switch writes of `planChanges`, upserted; the caller holds `lockMember`. */
const writeSwitches = async (
  tx: Tx,
  memberId: string,
  offers: readonly CategoryOffer[],
  input: NotificationPreferencesUpdate,
  current: MemberChoices,
) => {
  const writes = planChanges(offers, input, current);
  for (const write of writes) {
    await tx.execute(sql`
      INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
      VALUES (${memberId}::uuid, ${write.category}, ${write.channel}::notif_channel_t,
              ${write.enabled})
      ON CONFLICT (user_id, category_key, channel)
      DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`);
  }
};

export const createMemberPreferences = (database: Database): MemberPreferences => ({
  read: (memberId) => withMemberTx(database, memberId, (tx) => readIn(tx, memberId)),
  update: (memberId, input) =>
    withMemberTx(database, memberId, async (tx) => {
      await lockMember(tx, memberId);
      await writeSwitches(tx, memberId, await offersOf(tx), input, await choicesOf(tx, memberId));
      // Only the columns the request names: `PUT /v1/me/settings` writes `discreet_mode` too.
      const quiet = input.quiet_hours ?? {};
      const columns: [string, SQL][] = [];
      if (quiet.enabled !== undefined) columns.push(['quiet_hours_enabled', sql`${quiet.enabled}`]);
      if (quiet.start !== undefined) columns.push(['quiet_hours_start', sql`${quiet.start}::time`]);
      if (quiet.end !== undefined) columns.push(['quiet_hours_end', sql`${quiet.end}::time`]);
      if (input.discreet_mode !== undefined) {
        columns.push(['discreet_mode', sql`${input.discreet_mode}`]);
      }
      if (columns.length > 0) {
        const names = sql.join(
          columns.map(([name]) => sql.identifier(name)),
          sql`, `,
        );
        const values = sql.join(
          columns.map(([, value]) => value),
          sql`, `,
        );
        const sets = sql.join(
          columns.map(([name]) => sql`${sql.identifier(name)} = EXCLUDED.${sql.identifier(name)}`),
          sql`, `,
        );
        await tx.execute(sql`
          INSERT INTO user_settings (user_id, ${names}) VALUES (${memberId}::uuid, ${values})
          ON CONFLICT (user_id) DO UPDATE SET ${sets}`);
      }
      return readIn(tx, memberId);
    }),
});

// The member e-mail unsubscribe (P-0560; TRX-386; GAP-MOD11-06; api-coordinator, 17 Dec 2026). A
// link's token names one member and one category (migration 0192); only its SHA-256 is stored.
// The switch goes through `planChanges` like the member's own change, so a category or e-mail
// channel that is required (MOD-11 rule 5) is refused and nothing is written. Marketing also puts
// the member's address on the suppression list (`unsubscribe_marketing`), after the switch, in the
// same transaction. No audit row: member self-service changes are not audited (GAP-MOD11-84).

export interface EmailUnsubscribe {
  /** The link's category and its e-mail switch; null for an unknown or expired token. */
  status(token: string): Promise<EmailUnsubscribeState | null>;
  /** Switches the category's e-mail off (idempotent); null for an unknown or expired token. */
  unsubscribe(token: string): Promise<EmailUnsubscribeState | null>;
}

/** The stored form of a link token: its SHA-256. */
export const unsubscribeTokenHash = (token: string) => createHash('sha256').update(token).digest();

const stateIn = async (tx: Tx, memberId: string, category: string) => {
  const offer = (await offersOf(tx)).find((o) => o.key === category);
  const choices = await choicesOf(tx, memberId);
  // A category with no e-mail switch any more sends no e-mail: nothing reaches the member.
  const enabled =
    offer !== undefined && offer.channels.includes('email')
      ? effectiveValue(offer, 'email', choices)
      : false;
  return { category, email_enabled: enabled } satisfies EmailUnsubscribeState;
};

export const createEmailUnsubscribe = (database: Database): EmailUnsubscribe => {
  const target = async (token: string) => {
    const [row] = (await database.db.execute(
      sql`SELECT user_id::text AS user_id, category_key
            FROM email_unsubscribe_target(${unsubscribeTokenHash(token)}::sha256_hash)`,
    )) as unknown as { user_id: string; category_key: string }[];
    return row ?? null;
  };
  return {
    status: async (token) => {
      const link = await target(token);
      if (!link) return null;
      return withMemberTx(database, link.user_id, (tx) =>
        stateIn(tx, link.user_id, link.category_key),
      );
    },
    unsubscribe: async (token) => {
      const link = await target(token);
      if (!link) return null;
      const { user_id: memberId, category_key: category } = link;
      return withMemberTx(database, memberId, async (tx) => {
        await lockMember(tx, memberId);
        const offers = await offersOf(tx);
        const offer = offers.find((o) => o.key === category);
        if (offer?.channels.includes('email')) {
          const update = { preferences: [{ category, channel: 'email' as const, enabled: false }] };
          await writeSwitches(tx, memberId, offers, update, await choicesOf(tx, memberId));
        }
        if (offer?.isMarketing) {
          await tx.execute(sql`SELECT suppress_marketing_email(${memberId}::uuid)`);
        }
        return stateIn(tx, memberId, category);
      });
    },
  };
};

import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type {
  BriefingAckRow,
  LapseChoiceRow,
  LapseLimits,
  MemberPlanChoicesStore,
  MemberPlanChoicesTx,
  MemberRole,
  PendingActionRow,
} from '../application/ports';

// PostgreSQL side of MOD-10-API-07 (P-0514, TRX-301). Every function runs inside the caller's member
// transaction; none of these tables has a row-level policy, so each query names the member's id.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const isoOf = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const PENDING_COLUMNS = sql`id::text AS id, kind, gate, target_user_id::text AS target_user_id,
  target_ref::text AS target_ref, ${isoOf(sql`created_at`)} AS created_at,
  ${isoOf(sql`expires_at`)} AS expires_at`;
const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const uuids = (ids: readonly string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
const texts = (values: readonly string[]) => sql`${`{${values.join(',')}}`}::text[]`;

/** A remote_config integer; `null` while not set (JSON null). */
const configInt = async (tx: Tx, key: string): Promise<number | null> => {
  const [row] = await rows<{ value: unknown }>(
    tx,
    sql`SELECT value FROM remote_config WHERE key = ${key}`,
  );
  return typeof row?.value === 'number' ? row.value : null;
};

/** A role's entitlement values by key; a key the matrix lacks is a 503, never a guess. */
const entitlementsOf = async (tx: Tx, role: MemberRole, keys: readonly string[]) => {
  const found = await rows<{ key: string; value: unknown }>(
    tx,
    sql`SELECT entitlement_key AS key, value FROM role_entitlements
         WHERE role = ${role}::member_role_t AND entitlement_key = ANY(${texts(keys)})`,
  );
  const byKey = new Map(found.map((row) => [row.key, row.value]));
  return keys.map((key) => {
    if (!byKey.has(key)) {
      throw new ProblemError(
        'dependency_unavailable',
        { detail: `${key} is not set for ${role}` },
        { expected: true },
      );
    }
    const value = byKey.get(key);
    return typeof value === 'number' ? value : null;
  });
};

const LIMIT_KEYS = ['media.photos_max', 'media.clips_max', 'chat.open_conversations'] as const;

const CHOICE_COLUMNS = sql`subscription_id::text AS subscription_id, to_role::text AS to_role,
  kept_media_ids::text[] AS kept_media_ids, kept_conversation_ids::text[] AS kept_conversation_ids,
  ${iso(sql`hide_until`)} AS hide_until, ${iso(sql`saved_at`)} AS saved_at`;
const ACK_COLUMNS = sql`briefing_version::int AS briefing_version, cards_viewed::int[] AS cards_viewed,
  ${iso(sql`acknowledged_at`)} AS acknowledged_at, ${iso(sql`expires_at`)} AS expires_at`;

/**
 * The member's international countries in their saved order, without their current home country
 * (P-0940, TRX-715): one saved before a later change of `users.country` never shows (P-0938
 * refuses it on save).
 */
const savedCountriesOf = async (tx: Tx, memberId: string): Promise<string[]> => {
  const saved = await rows<{ code: string }>(
    tx,
    sql`SELECT ic.country::text AS code FROM international_countries ic
         WHERE ic.user_id = ${memberId}::uuid
           AND ic.country IS DISTINCT FROM (SELECT u.country FROM users u WHERE u.id = ${memberId}::uuid)
         ORDER BY ic.position, ic.country`,
  );
  return saved.map((row) => row.code);
};

/** The subscription environments a lapse can come from (GAP-MOD10-35: production only in production). */
export type SubscriptionEnvironment = 'production' | 'sandbox';

const billingTx = (
  tx: Tx,
  memberId: string,
  environments: readonly SubscriptionEnvironment[],
): MemberPlanChoicesTx => ({
  async lockMedia() {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${memberId}`}, 0))`,
    );
  },

  async lapsingSubscription() {
    const [row] = await rows<{ id: string; plan: 'premium' | 'gold'; lapse_at: string }>(
      tx,
      sql`SELECT id::text AS id, plan_code::text AS plan,
                 ${iso(sql`CASE WHEN status = 'grace' THEN grace_ends_at ELSE current_period_end END`)} AS lapse_at
            FROM subscriptions
           WHERE user_id = ${memberId}::uuid AND plan_code IN ('premium', 'gold')
             AND environment = ANY(${texts(environments)})
             -- P-1285: a web cancel is stored as status cancelled (billing.sync), a store's
             -- or a web downgrade's as active; both end at the period end.
             AND ((status IN ('active', 'cancelled') AND cancel_at_period_end) OR status = 'grace')
           ORDER BY 3, id
           LIMIT 1`,
    );
    return row ? { id: row.id, plan: row.plan, lapseAt: new Date(row.lapse_at) } : null;
  },

  async roleAfterLapse(subscriptionId, at) {
    const [row] = await rows<{ role: MemberRole }>(
      tx,
      sql`SELECT role::text AS role
            FROM role_after_lapse(${memberId}::uuid, ${subscriptionId}::uuid, ${at.toISOString()}::timestamptz)`,
    );
    return row!.role;
  },

  async limitsOf(role): Promise<LapseLimits> {
    const [photos, clips, conversations] = await entitlementsOf(tx, role, LIMIT_KEYS);
    return { photos: photos ?? null, clips: clips ?? null, conversations: conversations ?? null };
  },

  hideExtrasDays: () => configInt(tx, 'lapse.hide_extras_days'),

  async hideEnd(from) {
    const [row] = await rows<{ end: string | null }>(
      tx,
      sql`SELECT ${iso(sql`lapse_hide_end(${from.toISOString()}::timestamptz)`)} AS "end"`,
    );
    return row?.end ?? null;
  },

  async ownMedia(ids) {
    if (ids.length === 0) return [];
    return rows<{ id: string; kind: 'photo' | 'clip'; main: boolean }>(
      tx,
      sql`SELECT media_id::text AS id, kind::text AS kind, is_main AS main FROM profile_media
           WHERE user_id = ${memberId}::uuid AND media_id = ANY(${uuids(ids)})`,
    );
  },

  async mainPhoto() {
    const [row] = await rows<{ id: string }>(
      tx,
      sql`SELECT media_id::text AS id FROM profile_media
           WHERE user_id = ${memberId}::uuid AND is_main`,
    );
    return row?.id ?? null;
  },

  async ownOpenConversations(ids) {
    if (ids.length === 0) return [];
    const found = await rows<{ id: string }>(
      tx,
      sql`SELECT conversation_id::text AS id FROM conversation_participants
           WHERE user_id = ${memberId}::uuid AND holds_slot
             AND conversation_id = ANY(${uuids(ids)})`,
    );
    return found.map((row) => row.id);
  },

  async savedLapseChoice(subscriptionId) {
    const [row] = await rows<LapseChoiceRow>(
      tx,
      sql`SELECT ${CHOICE_COLUMNS} FROM lapse_choices
           WHERE user_id = ${memberId}::uuid AND subscription_id = ${subscriptionId}::uuid
           ORDER BY saved_at DESC LIMIT 1`,
    );
    return row ?? null;
  },

  async replaceLapseChoice(input): Promise<LapseChoiceRow> {
    await tx.execute(sql`
      DELETE FROM lapse_choices
       WHERE user_id = ${memberId}::uuid AND subscription_id = ${input.subscriptionId}::uuid`);
    const [row] = await rows<LapseChoiceRow>(
      tx,
      sql`INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, kept_media_ids,
                                     kept_conversation_ids, hide_until, saved_at)
          VALUES (${memberId}::uuid, ${input.subscriptionId}::uuid, ${input.fromPlan}::plan_t,
                  ${input.toRole}::member_role_t, ${uuids(input.keptMediaIds)},
                  ${uuids(input.keptConversationIds)},
                  -- The CHECK counts 90 days from this row's created_at (now()): clamp on that clock.
                  LEAST(${input.hideUntil.toISOString()}::timestamptz, now() + interval '90 days'),
                  now())
          RETURNING ${CHOICE_COLUMNS}`,
    );
    return row!;
  },

  async standing() {
    const [row] = await rows<{ role: MemberRole; verified: boolean }>(
      tx,
      sql`SELECT role::text AS role, is_verified AS verified FROM users WHERE id = ${memberId}::uuid`,
    );
    return row ?? { role: 'BASIC', verified: false };
  },

  async goldCountryCap() {
    const [cap] = await entitlementsOf(tx, 'SUPER', ['discovery.international_countries']);
    return cap ?? null;
  },

  async internationalCountries(codes) {
    if (codes.length === 0) return [];
    const found = await rows<{ code: string }>(
      tx,
      sql`SELECT iso2::text AS code FROM countries
           WHERE iso2 = ANY(${texts(codes)}) AND allows_international`,
    );
    return found.map((row) => row.code);
  },

  async replaceCountries(codes) {
    await tx.execute(sql`DELETE FROM international_countries WHERE user_id = ${memberId}::uuid`);
    if (codes.length > 0) {
      await tx.execute(sql`
        INSERT INTO international_countries (user_id, country, position)
        SELECT ${memberId}::uuid, c.code, c.n::smallint
          FROM unnest(${texts(codes)}) WITH ORDINALITY AS c(code, n)`);
    }
    return savedCountriesOf(tx, memberId);
  },

  savedCountries: () => savedCountriesOf(tx, memberId),

  async homeCountry() {
    const [row] = await rows<{ country: string | null }>(
      tx,
      sql`SELECT country::text AS country FROM users WHERE id = ${memberId}::uuid`,
    );
    return row?.country ?? null;
  },

  async completeGoldStep(step) {
    await tx.execute(sql`
      INSERT INTO upgrade_progress (user_id, flow, step)
      VALUES (${memberId}::uuid, 'gold', ${step})
      ON CONFLICT DO NOTHING`);
  },

  async upgradeSteps(flow) {
    const done = await rows<{ step: string }>(
      tx,
      sql`SELECT step FROM upgrade_progress
           WHERE user_id = ${memberId}::uuid AND flow = ${flow}::plan_t`,
    );
    return done.map((row) => row.step);
  },

  async openPendingAction(gate) {
    const [row] = await rows<PendingActionRow>(
      tx,
      sql`SELECT ${PENDING_COLUMNS} FROM pending_actions
           WHERE user_id = ${memberId}::uuid AND gate = ${gate} AND completed_at IS NULL
             AND expires_at > now()
           FOR UPDATE`,
    );
    return row ?? null;
  },

  async completePendingAction(id) {
    await tx.execute(sql`
      UPDATE pending_actions SET completed_at = now()
       WHERE id = ${id}::uuid AND user_id = ${memberId}::uuid AND completed_at IS NULL`);
  },

  async replacePendingAction(input) {
    // One open action per member and gate (`uq_pending_action_open`): the newer replaces it, as
    // MOD-06's badge context does for its gate (P-0417).
    await tx.execute(sql`
      DELETE FROM pending_actions
       WHERE user_id = ${memberId}::uuid AND gate = ${input.gate} AND completed_at IS NULL`);
    const [row] = await rows<PendingActionRow>(
      tx,
      sql`INSERT INTO pending_actions (user_id, kind, target_user_id, target_ref, gate)
          VALUES (${memberId}::uuid, ${input.kind}, ${input.targetUserId}::uuid,
                  ${input.targetRef}::uuid, ${input.gate})
          RETURNING ${PENDING_COLUMNS}`,
    );
    return row!;
  },

  async targetAvailable(targetUserId) {
    const [row] = await rows<{ ok: boolean }>(
      tx,
      sql`SELECT true AS ok FROM users u
           WHERE u.id = ${targetUserId}::uuid AND u.id <> ${memberId}::uuid
             AND u.status = 'active' AND u.deleted_at IS NULL
             -- Either way, through the shared check (blocks' rows are each side's own).
             AND NOT is_blocked_pair(${memberId}::uuid, u.id)`,
    );
    return row?.ok === true;
  },

  briefingRefreshMonths: () => configInt(tx, 'gold.briefing_refresh_months'),

  async liveBriefingAck(version) {
    const [row] = await rows<BriefingAckRow>(
      tx,
      sql`SELECT ${ACK_COLUMNS} FROM safety_briefing_acks
           WHERE user_id = ${memberId}::uuid AND briefing_version = ${String(version)}
             AND expires_at > now()
           ORDER BY acknowledged_at DESC, id DESC
           LIMIT 1`,
    );
    return row ?? null;
  },

  async insertBriefingAck(input) {
    const [row] = await rows<BriefingAckRow>(
      tx,
      sql`INSERT INTO safety_briefing_acks (user_id, briefing_version, cards_viewed, expires_at)
          VALUES (${memberId}::uuid, ${String(input.version)},
                  ${`{${input.cards.join(',')}}`}::smallint[],
                  now() + make_interval(months => ${input.months}::int))
          RETURNING ${ACK_COLUMNS}`,
    );
    return row!;
  },
});

export const postgresMemberPlanChoicesStore = (
  database: Database,
  options: { environments: readonly SubscriptionEnvironment[] },
): MemberPlanChoicesStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(billingTx(tx, memberId, options.environments))),
});

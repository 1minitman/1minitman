import { withWorkerTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// `lapse.purge` (MOD-10-WRK-02, P-0526; plan §4.2, §4.3 rule 10, §8 row 13; TRX-313). Daily
// (`50 3 * * *`, migration 0113); destructive, so the catalogue never offers "run now".
// At a lapse, media above the new limit is hidden (`profile_media.hidden_reason = 'plan_lapsed'`)
// until `hidden_until` (the lapse plus `lapse.hide_extras_days`), then deleted; the main photo
// always stays [UF §10.3]. For each member with such slots due, in one transaction:
// - a member under a legal hold (`has_legal_hold('user', …)`, which counts a hold waiting for
//   approval) is left untouched [SQL legal_holds];
// - the member's current limits are read again (`role_entitlements` for `users.role`): a member
//   entitled again (re-subscribed after `hidden_until`) gets back every due slot that fits, in
//   slot order, instead of losing it (coordinator, 15 Dec 2026);
// - every other due slot is removed and its asset soft-deleted (`deleted_at`, `purge_after` now),
//   as a member's own delete leaves it, for the object purge (GAP-MOD10-90).
// Media an upgrade flow took above the cap (`hidden_reason = 'pending_upgrade'`, P-0886, TRX-661)
// is handled the same way once its `hidden_until` (the upload plus `media.pending_upgrade_days`)
// has passed without the upgrade: what fits the member's role now comes back, the rest goes.
// Another hide (moderation, the member's own) is never touched.
// Then `lapse_choices` rows are deleted 90 days after their `hide_until` (MOD-10 plan §3.1:
// "90 days after `hide_until`", [DD §10]), under the same hold check, except the one choice a
// coming lapse would still use (P-1398): the lapse re-stamps it, which restarts its clock.

/** Members handled per pass. */
export let PURGE_BATCH = 100;
/** Tests only: a small page proves the paging. */
export const setPurgeBatchForTest = (n: number) => {
  PURGE_BATCH = n;
};

/** The retention of a BL6 choice after its `hide_until` (MOD-10 plan §3.1, [DD §10]). */
export const CHOICE_RETENTION_DAYS = 90;

const CAP_KEYS = { photo: 'media.photos_max', clip: 'media.clips_max' } as const;

export interface LapsePurgeOutcome {
  deleted: number;
  restored: number;
  /** Members skipped under a legal hold. */
  held: number;
  choicesDeleted: number;
}

/** A cap from `role_entitlements.value`: a whole number, or null for unlimited (JSON null). */
export const capOf = (value: unknown): number | null => {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  throw new Error('a media cap must be a whole number or null');
};

type DueSlot = { media_id: string; kind: 'photo' | 'clip' };

const purgeMember = async (
  tx: Tx,
  memberId: string,
  now: Date,
): Promise<{ deleted: number; restored: number; held: boolean }> => {
  const at = now.toISOString();
  // The member's slots are locked first, so a save or an upload in flight waits for this.
  const due = await tx.execute<DueSlot>(sql`
    SELECT media_id::text AS media_id, kind::text AS kind FROM profile_media
     WHERE user_id = ${memberId}::uuid AND hidden_reason IN ('plan_lapsed', 'pending_upgrade') AND NOT is_main
       AND hidden_until <= ${at}::timestamptz
     ORDER BY kind, position
     FOR UPDATE`);
  if (due.length === 0) return { deleted: 0, restored: 0, held: false };
  const [hold] = await tx.execute<{ held: boolean }>(
    sql`SELECT has_legal_hold('user', ${memberId}::uuid) AS held`,
  );
  if (hold?.held) return { deleted: 0, restored: 0, held: true };

  const caps = await tx.execute<{
    kind: 'photo' | 'clip';
    cap: unknown;
    missing: boolean;
    visible: number;
  }>(sql`
    SELECT k.kind, re.value AS cap, re.role IS NULL AS missing,
           (SELECT count(*)::int FROM profile_media pm
             WHERE pm.user_id = u.id AND pm.kind::text = k.kind AND pm.hidden_reason IS NULL) AS visible
      FROM users u
      CROSS JOIN (VALUES ('photo', ${CAP_KEYS.photo}), ('clip', ${CAP_KEYS.clip})) AS k(kind, key)
      LEFT JOIN role_entitlements re ON re.role = u.role AND re.entitlement_key = k.key
     WHERE u.id = ${memberId}::uuid`);
  const room = new Map<string, number>();
  for (const row of caps) {
    // No matrix row for the role: nothing fits, and the slot goes as the lapse intended.
    const cap = row.missing ? 0 : capOf(row.cap);
    room.set(row.kind, cap === null ? Number.POSITIVE_INFINITY : Math.max(cap - row.visible, 0));
  }

  let deleted = 0;
  let restored = 0;
  for (const slot of due) {
    const left = room.get(slot.kind) ?? 0;
    if (left > 0) {
      room.set(slot.kind, left - 1);
      await tx.execute(sql`
        UPDATE profile_media SET hidden_reason = NULL, hidden_until = NULL
         WHERE user_id = ${memberId}::uuid AND media_id = ${slot.media_id}::uuid`);
      restored += 1;
      continue;
    }
    await tx.execute(sql`
      DELETE FROM profile_media WHERE user_id = ${memberId}::uuid AND media_id = ${slot.media_id}::uuid`);
    await tx.execute(sql`
      UPDATE media_assets SET deleted_at = ${at}::timestamptz, purge_after = ${at}::timestamptz
       WHERE id = ${slot.media_id}::uuid AND user_id = ${memberId}::uuid AND deleted_at IS NULL`);
    deleted += 1;
  }
  return { deleted, restored, held: false };
};

export const runLapsePurge = async (
  database: Database,
  {
    now: clock = () => new Date(),
    signal,
    onlyUsers,
  }: {
    now?: () => Date;
    signal?: AbortSignal;
    /** Tests only: consider these members and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<LapsePurgeOutcome> => {
  const now = clock();
  const at = now.toISOString();
  const scoped = onlyUsers
    ? database.sql`AND user_id = ANY(${`{${onlyUsers.join(',')}}`}::uuid[])`
    : database.sql``;
  const outcome: LapsePurgeOutcome = { deleted: 0, restored: 0, held: 0, choicesDeleted: 0 };

  // Pages on the member id, so a held member's slots (which stay) never fill a page twice.
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await database.sql<{ user_id: string }[]>`
      SELECT DISTINCT user_id::text AS user_id FROM profile_media
       WHERE hidden_reason IN ('plan_lapsed', 'pending_upgrade') AND NOT is_main
         AND hidden_until <= ${at}::timestamptz
         AND user_id > ${after}::uuid ${scoped}
       ORDER BY 1 LIMIT ${PURGE_BATCH}`;
    for (const { user_id: memberId } of page) {
      if (signal?.aborted) return outcome;
      const done = await withWorkerTx(database, (tx) => purgeMember(tx, memberId, now));
      outcome.deleted += done.deleted;
      outcome.restored += done.restored;
      if (done.held) outcome.held += 1;
    }
    if (page.length < PURGE_BATCH) break;
    after = page.at(-1)!.user_id;
  }

  if (signal?.aborted) return outcome;
  const choices = await database.sql<{ id: string }[]>`
    DELETE FROM lapse_choices c
     WHERE c.hide_until + make_interval(days => ${CHOICE_RETENTION_DAYS}) <= ${at}::timestamptz
       AND NOT has_legal_hold('user', c.user_id) ${scoped}
       -- P-1398 (TRX-1173; GAP-MOD10-127): the one choice apply_plan_lapse() would still use
       -- waits for its lapse, however early it was saved: the latest saved for a subscription not
       -- yet lapsed, in its current period, the member's latest on that plan. Older choices of
       -- the same subscription (earlier periods, superseded saves) keep the normal clock.
       AND NOT EXISTS (
         SELECT 1 FROM subscriptions s
          WHERE s.id = c.subscription_id AND s.lapsed_at IS NULL
            AND s.status NOT IN ('lapsed', 'refunded', 'revoked')
            AND c.saved_at IS NOT NULL AND c.saved_at >= s.current_period_start
            AND NOT EXISTS (
              SELECT 1 FROM lapse_choices n
               WHERE n.user_id = c.user_id AND n.subscription_id = c.subscription_id
                 AND n.from_plan = c.from_plan AND n.saved_at IS NOT NULL
                 AND (n.saved_at, n.id) > (c.saved_at, c.id))
            AND NOT EXISTS (
              SELECT 1 FROM subscriptions l
               WHERE l.user_id = s.user_id AND l.plan_code = c.from_plan
                 AND (l.current_period_end, l.id) > (s.current_period_end, s.id)))
    RETURNING c.id::text AS id`;
  outcome.choicesDeleted = choices.length;
  return outcome;
};

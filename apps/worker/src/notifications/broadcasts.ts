import { BroadcastAudienceSchema } from '@1minitman/contracts';
import {
  broadcastAudienceWhere,
  broadcastRuleSixteen,
  readBroadcastRuleFacts,
  type Tx,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';

// The broadcast fan-out of `notifications.deliver` (MOD-11-API-05b; plan section 4.2, [ADM A26];
// rules 15–17; GAP-MOD11-27 to -35 and -49 to -55; TRX-166, TRX-167). A broadcast a second admin
// approved (`scheduled`, MOD-11-API-05a) is written to the outbox once its time has come: one row
// per member and channel, `dedupe_key = broadcast:{id}:{channel}`, so a member never gets the same
// broadcast twice on a channel (A26 checklist). Members are taken in id order, FAN_OUT_BATCH at a
// time, one transaction per batch, holding the broadcast's row: a cancel waits for the batch and
// the next batch sees it. `stats.fan_out.cursor` is the last member looked at, so a run that dies
// resumes after it, and the dedupe key makes a repeated batch write nothing (GAP-MOD11-52).
//
// Rule 16 is applied when each batch is written, with the same conditions the estimate counts
// (05a's estimateReach; GAP-MOD11-31, -35; P-1414: both take them from `@1minitman/db`'s
// `broadcast-audience.ts`, and a parity test holds their counts equal): only `active` members; for
// a marketing category, the latest `marketing` consent is a grant; fewer than
// `notifications.broadcast_max_per_day` other broadcasts in the last 24 hours; the category is on
// for the channel (the member's switch, else the default; in-app on); and the channel reaches them
// (an active push token; a verified e-mail that is not suppressed, where a transactional category
// still reaches an `unsubscribe_marketing` address).
//
// The rate ceiling (GAP-MOD11-51): `notifications.broadcast_rate_per_minute` rows of any channel,
// across all broadcasts, per minute of `scheduled_for`. Batches of every broadcast take one lock in
// turn, and each continues the newest minute any broadcast filled (`stats.fan_out.slot`, `used`).
//
// A broadcast is `sending` from its first batch and `sent` once its fan-out is done and none of its
// rows is still queued (GAP-MOD11-49). Rows of a cancelled broadcast that are still queued end
// `suppressed` with `broadcast_cancelled` (GAP-MOD11-50). Only ids and counts are logged.

/** Members looked at per transaction. PLACEHOLDER (GAP-MOD11-51): a code constant for now. */
export const FAN_OUT_BATCH = 1000;
/** P-1008 (TRX-784, GAP-MOD11-51): the batch as a key, read when each run starts (migration 0290). */
export const FAN_OUT_BATCH_SETTING = {
  key: 'notifications.broadcast_fan_out_batch',
  fallback: FAN_OUT_BATCH,
  min: 100,
  max: 5000,
} as const;
/** The error of a row whose broadcast was cancelled before it was sent (GAP-MOD11-50). */
export const BROADCAST_CANCELLED = 'broadcast_cancelled';

const RATE_KEY = 'notifications.broadcast_rate_per_minute';
/** One fan-out batch at a time, across every worker, so the minutes fill in order. */
const FAN_OUT_LOCK = 'notifications.broadcast_fan_out';
/** The statuses `stats.by_channel` counts (GAP-MOD11-52); `batched` and `throttled` are queued. */
export const STATS_STATUSES = [
  'queued',
  'sent',
  'delivered',
  'opened',
  'failed',
  'suppressed',
] as const;

type Row = Record<string, unknown>;
const rows = async (tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as Row[];

/** Runs one transaction (`withWorkerTx` on the worker's pool). */
export type RunTx = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

export type FanOutBatch =
  | { kind: 'batch'; id: string; members: number; written: number; done: boolean }
  /** Seeded data is missing (a config key or the category), or the stored audience is unreadable. */
  | { kind: 'waiting'; id: string; reason: 'config_missing' | 'audience_invalid' };

/**
 * Where the next row goes under the ceiling: the newest minute any broadcast filled, with how
 * many rows it holds, or this minute and none. Row `k` of a batch then goes in minute
 * `floor((used + k) / rate)` after `slot`.
 */
export const nextSlot = (
  slot: Date,
  used: number,
  rate: number,
  planned: number,
): { slot: Date; used: number } => {
  if (planned === 0) return { slot, used };
  const last = used + planned - 1;
  const minutes = Math.floor(last / rate);
  return { slot: new Date(slot.getTime() + minutes * 60_000), used: last - minutes * rate + 1 };
};

interface Due {
  id: string;
  category_key: string;
  channels: string[];
  audience: unknown;
  template_code: string | null;
  fan_out: { cursor?: string | null; rows?: number; slot?: string; used?: number } | null;
}

/**
 * Takes the oldest due broadcast whose fan-out is not done, not in `skip`, and writes its next
 * batch. Null when none is due. `onlyIds` is for tests only (P-1461): the claim takes among
 * those broadcasts alone; absent, among all.
 */
export const fanOutNext = async (
  tx: Tx,
  skip: readonly string[] = [],
  batch: number = FAN_OUT_BATCH,
  onlyIds?: readonly string[],
): Promise<FanOutBatch | null> => {
  const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
  const [due] = (await rows(
    tx,
    sql`SELECT b.id, b.category_key, b.channels::text[] AS channels, b.audience, b.template_code,
               b.stats -> 'fan_out' AS fan_out
          FROM broadcast_campaigns b
         WHERE b.status IN ('scheduled', 'sending') AND b.scheduled_for <= now()
           AND b.stats #> '{fan_out,done_at}' IS NULL
           AND NOT (b.id = ANY(${`{${skip.join(',')}}`}::uuid[]))
           AND (${scope}::uuid[] IS NULL OR b.id = ANY (${scope}::uuid[]))
         ORDER BY b.scheduled_for, b.id
         LIMIT 1
           FOR UPDATE OF b SKIP LOCKED`,
  )) as unknown as Due[];
  if (!due) return null;
  const audience = BroadcastAudienceSchema.safeParse(due.audience);
  if (!audience.success) return { kind: 'waiting', id: due.id, reason: 'audience_invalid' };

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${FAN_OUT_LOCK}))`);
  const [rateRow] = await rows(
    tx,
    sql`SELECT (value #>> '{}')::int AS rate FROM remote_config WHERE key = ${RATE_KEY}`,
  );
  const facts = await readBroadcastRuleFacts(tx, due.category_key);
  const rate = Number(rateRow?.rate ?? 0);
  if (!facts || !(rate > 0)) {
    return { kind: 'waiting', id: due.id, reason: 'config_missing' };
  }

  // The newest minute any broadcast filled that has not passed yet; else this minute, empty.
  const [filled] = await rows(
    tx,
    sql`SELECT (b.stats #>> '{fan_out,slot}')::timestamptz AS slot,
               (b.stats #>> '{fan_out,used}')::int AS used,
               date_trunc('minute', now()) AS this_minute
          FROM broadcast_campaigns b
         WHERE (b.stats #>> '{fan_out,slot}')::timestamptz >= date_trunc('minute', now())
         ORDER BY 1 DESC, 2 DESC
         LIMIT 1`,
  );
  const [clock] = filled
    ? [filled]
    : await rows(tx, sql`SELECT date_trunc('minute', now()) AS this_minute`);
  const slot = new Date((filled?.slot ?? clock!.this_minute) as string | Date);
  const used = filled ? Number(filled.used) : 0;

  const cursor = due.fan_out?.cursor ?? null;
  // The broadcast's own rows already written do not count against the daily cap (a batch written
  // again after a crash sees them); the estimate, before any row, counts the same way.
  const rule = broadcastRuleSixteen(due.category_key, facts, due.id);
  const chosen = `{${due.channels.join(',')}}`;
  const dedupe = `broadcast:${due.id}:`;

  const [result] = await rows(
    tx,
    sql`WITH cand AS (
          SELECT u.id FROM users u
           WHERE ${broadcastAudienceWhere(audience.data)}
             AND (${cursor}::uuid IS NULL OR u.id > ${cursor}::uuid)
           ORDER BY u.id
           LIMIT ${batch}
        ), m AS (
          SELECT u.id, u.locale,
                 ${rule.active} AND ${rule.consentOk} AND ${rule.capOk} AS base,
                 ${rule.pushOn} AND ${rule.pushReach} AS push_ok,
                 ${rule.emailOn} AND ${rule.emailReach} AND NOT ${rule.emailSuppressed} AS email_ok,
                 ${rule.inAppOn} AS in_app_ok
            FROM users u JOIN cand ON cand.id = u.id
        ), planned AS (
          SELECT m.id AS user_id, m.locale, ch.channel,
                 row_number() OVER (ORDER BY m.id, ch.channel) - 1 AS k
            FROM m
           CROSS JOIN LATERAL (VALUES ('push', m.push_ok), ('email', m.email_ok),
                                      ('in_app', m.in_app_ok)) AS ch(channel, ok)
           WHERE m.base AND ch.ok AND ch.channel = ANY(${chosen}::text[])
        ), ins AS (
          INSERT INTO notifications
            (user_id, template_code, broadcast_id, channel, locale, dedupe_key, scheduled_for)
          SELECT p.user_id, ${due.template_code}::text, ${due.id}::uuid, p.channel::notif_channel_t,
                 p.locale, ${dedupe} || p.channel,
                 greatest(now(), ${slot.toISOString()}::timestamptz
                   + make_interval(mins => ((${used}::bigint + p.k) / ${rate}::bigint)::int))
            FROM planned p
          ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
          RETURNING 1
        )
        SELECT (SELECT count(*) FROM cand)::int AS members,
               (SELECT id::text FROM cand ORDER BY id DESC LIMIT 1) AS last,
               (SELECT count(*) FROM planned)::int AS planned,
               (SELECT count(*) FROM ins)::int AS written`,
  );
  const members = Number(result!.members);
  const planned = Number(result!.planned);
  const written = Number(result!.written);
  const done = members < batch;
  const next = nextSlot(slot, used, rate, planned);
  const keep = planned === 0 && due.fan_out?.slot !== undefined;
  const fanOut = {
    cursor: (result!.last as string | null) ?? cursor,
    rows: (due.fan_out?.rows ?? 0) + written,
    slot: keep ? due.fan_out!.slot : next.slot.toISOString(),
    used: keep ? due.fan_out!.used : next.used,
    ...(done ? { done_at: new Date().toISOString() } : {}),
  };
  await tx.execute(sql`
    UPDATE broadcast_campaigns
       SET status = 'sending',
           stats = stats || jsonb_build_object('fan_out', ${JSON.stringify(fanOut)}::jsonb),
           updated_at = now()
     WHERE id = ${due.id}`);
  await refreshStats(tx, due.id);
  if (done) await finishIfDelivered(tx, due.id);
  return { kind: 'batch', id: due.id, members, written, done };
};

/** Rewrites `stats.by_channel` and `stats.updated_at` from the broadcast's rows (GAP-MOD11-52). */
export const refreshStats = async (tx: Tx, id: string): Promise<void> => {
  const counted = await rows(
    tx,
    sql`SELECT channel::text AS channel, locale::text AS locale, status::text AS status,
               count(*)::int AS n
          FROM notifications WHERE broadcast_id = ${id}
         GROUP BY 1, 2, 3`,
  );
  const byChannel: Record<string, Record<string, Record<string, number>>> = {};
  for (const { channel, locale, status, n } of counted) {
    const bucket = ['batched', 'throttled'].includes(status as string) ? 'queued' : String(status);
    const locales = (byChannel[channel as string] ??= {});
    const counts = (locales[locale as string] ??= Object.fromEntries(
      STATS_STATUSES.map((name) => [name, 0]),
    ));
    counts[bucket] = (counts[bucket] ?? 0) + Number(n);
  }
  await tx.execute(sql`
    UPDATE broadcast_campaigns
       SET stats = stats || jsonb_build_object('by_channel', ${JSON.stringify(byChannel)}::jsonb,
                                               'updated_at', now())
     WHERE id = ${id}`);
};

/** `sending` → `sent` once the fan-out is done and no row is still queued (GAP-MOD11-49). */
const finishIfDelivered = async (tx: Tx, id: string) => {
  await tx.execute(sql`
    UPDATE broadcast_campaigns b
       SET status = 'sent', sent_at = now(), updated_at = now()
     WHERE b.id = ${id} AND b.status = 'sending' AND b.stats #> '{fan_out,done_at}' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM notifications n
                        WHERE n.broadcast_id = b.id
                          AND n.status IN ('queued', 'batched', 'throttled'))`);
};

/**
 * Once per run, after the fan-out: ends the queued rows of cancelled broadcasts (rows another run
 * holds are left to that run, which sees the cancel itself), then refreshes the stats of every
 * broadcast still `sending`, or just cancelled, and marks `sent` those with nothing queued.
 */
export const settleBroadcasts = async (tx: Tx): Promise<{ cancelled: number; sent: number }> => {
  const ended = await rows(
    tx,
    sql`UPDATE notifications n
           SET status = 'suppressed', error = ${BROADCAST_CANCELLED}
         WHERE n.id IN (
           SELECT q.id FROM notifications q
             JOIN broadcast_campaigns b ON b.id = q.broadcast_id
            WHERE b.status = 'cancelled' AND q.status IN ('queued', 'batched', 'throttled')
              FOR UPDATE OF q SKIP LOCKED)
     RETURNING n.broadcast_id::text AS id`,
  );
  const sending = await rows(
    tx,
    sql`SELECT id::text AS id FROM broadcast_campaigns WHERE status = 'sending' ORDER BY id`,
  );
  const touched = new Set([...ended, ...sending].map((row) => row.id as string));
  for (const id of touched) await refreshStats(tx, id);
  let sent = 0;
  for (const { id } of sending) {
    const [moved] = await rows(
      tx,
      sql`SELECT status FROM broadcast_campaigns WHERE id = ${id as string}`,
    );
    if (moved?.status !== 'sending') continue;
    await finishIfDelivered(tx, id as string);
    const [after] = await rows(
      tx,
      sql`SELECT status FROM broadcast_campaigns WHERE id = ${id as string}`,
    );
    if (after?.status === 'sent') sent += 1;
  }
  return { cancelled: ended.length, sent };
};

/**
 * Every due broadcast's fan-out, batch after batch, each in its own transaction, until none is
 * left or `until()` says stop; then `settleBroadcasts`. A broadcast that waits is skipped for the
 * rest of the run.
 */
export const fanOutBroadcasts = async (
  run: RunTx,
  until: () => boolean = () => false,
  batch: number = FAN_OUT_BATCH,
  /** Tests only (P-1461): the broadcasts to fan out; absent, every due one. */
  onlyIds?: readonly string[],
): Promise<{
  batches: number;
  written: number;
  waiting: Record<string, number>;
  cancelled: number;
  sent: number;
}> => {
  const skip: string[] = [];
  const waiting: Record<string, number> = {};
  let batches = 0;
  let written = 0;
  while (!until()) {
    const step = await run((tx) => fanOutNext(tx, skip, batch, onlyIds));
    if (!step) break;
    if (step.kind === 'waiting') {
      skip.push(step.id);
      waiting[step.reason] = (waiting[step.reason] ?? 0) + 1;
      continue;
    }
    batches += 1;
    written += step.written;
  }
  const settled = await run(settleBroadcasts);
  return { batches, written, waiting, ...settled };
};

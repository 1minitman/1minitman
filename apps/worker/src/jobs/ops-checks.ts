import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { QuerySql } from '@1minitman/db';
import { readBoundedSettings, type BoundedSetting } from '../config/settings';
import { defineJob } from '../platform/job';
import { notifySuperAdmins } from '../platform/super-admins';
import { PARTITIONED_TABLES } from './partitions-ensure';
import { keyedEpisodes, shareOver, type KeyedMinute } from './slo-evaluate';

// `ops.checks` (P-1089, TRX-865; P-1082 survey #15; migration 0328), every 5 minutes. Two things
// whose source rule is "must be empty", each raised to the super admins at priority 1:
//
// - `security.mfa_gap`: an active admin without a confirmed MFA factor (`v_admin_mfa_gaps`). Once
//   per admin and episode: the key names the admin and the newest revocation among their factors
//   (`never` when none was revoked), so a gap that lasts is raised once, and a new gap after the
//   admin enrolled and lost a factor again is raised again. Title and link: the admin's id only,
//   never the e-mail the view also carries;
// - `db.default_partition`: a row in the DEFAULT partition of a monthly-partitioned table
//   (`PARTITIONED_TABLES`, as `partitions.ensure` keeps them): a month with no partition of its
//   own, which retention can never detach. Once per table and UTC day while it lasts.
//
// P-1099 (TRX-873; coordinator rulings, 26 Dec 2026; the keys of migration 0328), priority 1:
//
// - `badge.sla_at_risk`, to the holders of `badges.review`: a pending (`submitted` or
//   `in_review`) Black Badge application past `alerts.badge_sla.at_risk_pct` (80%) of its review
//   SLA. The SLA is the span from `submitted_at` to `sla_due_at`, which the submit sets together
//   (`sla_due_at` = now() + `badge.sla_hours`, 24, 0001:6311 and 0088; "SLA 24 h", the table
//   comment of badge_applications, 0001; MOD-06 §3 "Review SLA 24 h"); a row without
//   `sla_due_at` takes `badge.sla_hours` from its submit. Once per submission: the key names the
//   application and its `submitted_at`, so a resubmission after needs-fix is raised again
//   (coordinator ruling, 27 Dec 2026). Title: the application's id (it has no public reference),
//   never a member's name. Link: the overview until the review desk's application page exists;
// - `notifications.failure_rate`, to the super admins: per channel, more than
//   `alerts.notification_failures.rate_pct` (5%) of the sends created in the last `window_minutes`
//   (15) failed, with at least `min_sends` (20) sends. A send is a `notifications` row that reached
//   a delivery outcome: `sent`, `delivered`, `opened` or `failed`. `queued`, `batched` and
//   `throttled` have no outcome yet; `suppressed` was never sent (a preference, no device). A
//   push accepted for one device is `sent` even if a device's receipt later fails
//   (`notification_push_tickets`, which this does not read). OTP SMS are not `notifications` rows
//   and are not sent yet (0278:12-15): not counted;
// - `webhooks.signature_spike`, to the super admins: per provider, `min_invalid` (10) or more
//   `webhook_events` with `signature_valid = false` received in the last `window_minutes` (10).
//   Only a refused request whose event id parses is stored (apps/api/src/platform/webhooks/
//   intake.ts), once per provider and event id, so this can undercount.
//
// P-1394 (0373, TRX-1169), priority 1, to the super admins:
//
// - `media.deletes_failing`: a storage object listed in `media_object_deletions` whose delete
//   `retention.purge` has tried three times or more. Once per episode, keyed by the oldest row.
//
// The rate and the spike are once per key and episode, as `slo.evaluate` (`keyedEpisodes`): each
// window ends at the start of the current minute, and the episode is named by the first minute
// whose window held the rule.

export const OPS_CHECKS_JOB = 'ops.checks';
export const MFA_GAP_TYPE = 'security.mfa_gap';
export const DEFAULT_PARTITION_TYPE = 'db.default_partition';
export const BADGE_SLA_TYPE = 'badge.sla_at_risk';
export const NOTIFICATION_FAILURE_TYPE = 'notifications.failure_rate';
export const SIGNATURE_SPIKE_TYPE = 'webhooks.signature_spike';
/** P-1394 (0373, TRX-1169): a storage object whose delete keeps failing. */
export const MEDIA_DELETES_FAILING_TYPE = 'media.deletes_failing';
/** Failed retries before the alert: about three `retention.purge` runs. */
export const MEDIA_DELETE_ALERT_ATTEMPTS = 3;
/** Who reviews Black Badge applications (A12; 0001 admin_permissions). */
export const BADGE_REVIEW_PERMISSION = 'badges.review';

const MINUTE_MS = 60_000;

const bounded = (
  key: string,
  fallback: number,
  min: number,
  max: number,
  whole = true,
): BoundedSetting => ({ key, fallback, min, max, whole });

/** The P-1099 keys of migration 0328 with their bounds, and `badge.sla_hours` (0001, 0088). */
export const OPS_SETTINGS = {
  atRiskPct: bounded('alerts.badge_sla.at_risk_pct', 80, 1, 99),
  slaHours: bounded('badge.sla_hours', 24, 1, 2_147_483_647),
  failRatePct: bounded('alerts.notification_failures.rate_pct', 5, 0.1, 100, false),
  failWindow: bounded('alerts.notification_failures.window_minutes', 15, 1, 1440),
  failMinSends: bounded('alerts.notification_failures.min_sends', 20, 1, 1_000_000),
  sigMinInvalid: bounded('alerts.webhook_signatures.min_invalid', 10, 1, 100_000),
  sigWindow: bounded('alerts.webhook_signatures.window_minutes', 10, 1, 1440),
} as const;

export type OpsSettings = Record<keyof typeof OPS_SETTINGS, number>;

export const checkMfaGaps = async (
  sql: QuerySql,
  { onlyAdminIds }: { onlyAdminIds?: readonly string[] } = {},
): Promise<{ gaps: number; notified: number }> => {
  const gaps = await sql<{ admin_id: string; since: string | null }[]>`
    SELECT g.admin_id::text AS admin_id,
           (SELECT to_char(max(f.revoked_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
              FROM admin_mfa_factors f WHERE f.admin_id = g.admin_id) AS since
      FROM v_admin_mfa_gaps g
     WHERE ${onlyAdminIds ? sql`g.admin_id = ANY(${[...onlyAdminIds]}::uuid[])` : sql`true`}
     ORDER BY g.admin_id`;
  let notified = 0;
  for (const gap of gaps) {
    notified += await notifySuperAdmins(sql, {
      type: MFA_GAP_TYPE,
      title: gap.admin_id,
      link: ADMIN_NOTICE_LINKS.admin(gap.admin_id),
      dedupeKey: `${MFA_GAP_TYPE}:${gap.admin_id}:${gap.since ?? 'never'}`,
    });
  }
  return { gaps: gaps.length, notified };
};

export const checkDefaultPartitions = async (
  sql: QuerySql,
  {
    tables = PARTITIONED_TABLES,
    now = new Date(),
  }: { tables?: readonly string[]; now?: Date } = {},
): Promise<{ tables: string[]; notified: number }> => {
  const day = now.toISOString().slice(0, 10);
  const found: string[] = [];
  let notified = 0;
  for (const table of tables) {
    const partition = `${table}_default`;
    const [present] = await sql<{ exists: boolean }[]>`
      SELECT to_regclass(${partition}) IS NOT NULL AS exists`;
    if (!present?.exists) continue;
    const [row] = await sql<{ any: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM ${sql(partition)}) AS any`;
    if (!row?.any) continue;
    found.push(table);
    notified += await notifySuperAdmins(sql, {
      type: DEFAULT_PARTITION_TYPE,
      title: table,
      link: ADMIN_NOTICE_LINKS.jobs(),
      dedupeKey: `${DEFAULT_PARTITION_TYPE}:${table}:${day}`,
    });
  }
  return { tables: found, notified };
};

export const checkBadgeSla = async (
  sql: QuerySql,
  s: Pick<OpsSettings, 'atRiskPct' | 'slaHours'>,
  { now = new Date(), onlyIds }: { now?: Date; onlyIds?: readonly string[] } = {},
): Promise<{ applications: string[]; notified: number }> => {
  // now − submitted ≥ pct % of (due − submitted), in exact seconds (numeric epoch).
  const rows = await sql<{ id: string; submitted: string }[]>`
    SELECT a.id::text AS id,
           to_char(a.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS submitted
      FROM badge_applications a
     WHERE a.status IN ('submitted', 'in_review')
       AND a.submitted_at IS NOT NULL
       AND extract(epoch FROM (${now.toISOString()}::timestamptz - a.submitted_at)) * 100
           >= extract(epoch FROM (coalesce(a.sla_due_at,
                                           a.submitted_at + make_interval(hours => ${s.slaHours}::int))
                                  - a.submitted_at)) * ${s.atRiskPct}::int
       AND ${onlyIds ? sql`a.id = ANY(${[...onlyIds]}::uuid[])` : sql`true`}
     ORDER BY a.id`;
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) return { applications: [], notified: 0 };
  // Follow-up: repoint at the application in the badge review desk, A12 (MOD-06-ADM-01), once it
  // exists; the overview until then (coordinator ruling, 27 Dec 2026).
  const link = ADMIN_NOTICE_LINKS.overview();
  const keys = rows.map((row) => `${BADGE_SLA_TYPE}:${row.id}:${row.submitted}`);
  const written = await sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT u.id, ${BADGE_SLA_TYPE}, 1::smallint, a.id, ${link}, a.dedupe_key
      FROM unnest(${ids}::text[], ${keys}::text[]) AS a(id, dedupe_key)
     CROSS JOIN admin_users u
      JOIN admin_user_roles ur ON ur.admin_id = u.id
                              AND ur.revoked_at IS NULL
                              AND (ur.expires_at IS NULL OR ur.expires_at > now())
      JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
      JOIN admin_role_permissions rp ON rp.role_id = r.id
                                    AND rp.permission_key = ${BADGE_REVIEW_PERMISSION}
     WHERE u.status = 'active'
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return { applications: ids, notified: written.length };
};

const minuteOf = (now: Date) => Math.floor(now.getTime() / MINUTE_MS);
const at = (minute: number) => new Date(minute * MINUTE_MS).toISOString();

export const checkNotificationFailures = async (
  sql: QuerySql,
  s: Pick<OpsSettings, 'failRatePct' | 'failWindow' | 'failMinSends'>,
  { now = new Date() }: { now?: Date } = {},
): Promise<{ channels: Map<string, string>; notified: number }> => {
  const read = (first: number, end: number, only: readonly string[] | null) =>
    sql<KeyedMinute[]>`
      SELECT channel::text AS key,
             floor(extract(epoch FROM created_at) / 60)::bigint::text AS minute,
             count(*) FILTER (WHERE status = 'failed')::text AS errors,
             count(*)::text AS requests
        FROM notifications
       WHERE created_at >= ${at(first)}::timestamptz AND created_at < ${at(end)}::timestamptz
         AND status IN ('sent', 'delivered', 'opened', 'failed')
         AND ${only ? sql`channel::text = ANY(${[...only]}::text[])` : sql`true`}
       GROUP BY 1, 2`;
  const channels = await keyedEpisodes(
    read,
    (series, end) => {
      const window = series.sum(end - s.failWindow, end);
      return window.requests >= s.failMinSends && shareOver(window, s.failRatePct);
    },
    minuteOf(now),
    s.failWindow,
  );
  let notified = 0;
  for (const [channel, episode] of channels) {
    notified += await notifySuperAdmins(sql, {
      type: NOTIFICATION_FAILURE_TYPE,
      title: channel,
      // The vendors page: a channel's failures are most often its vendor's (A31).
      link: ADMIN_NOTICE_LINKS.vendors(),
      dedupeKey: `${NOTIFICATION_FAILURE_TYPE}:${channel}:${episode}`,
    });
  }
  return { channels, notified };
};

export const checkSignatureSpikes = async (
  sql: QuerySql,
  s: Pick<OpsSettings, 'sigMinInvalid' | 'sigWindow'>,
  { now = new Date() }: { now?: Date } = {},
): Promise<{ providers: Map<string, string>; notified: number }> => {
  const read = (first: number, end: number, only: readonly string[] | null) =>
    sql<KeyedMinute[]>`
      SELECT provider AS key,
             floor(extract(epoch FROM received_at) / 60)::bigint::text AS minute,
             count(*)::text AS errors,
             count(*)::text AS requests
        FROM webhook_events
       WHERE signature_valid = false
         AND received_at >= ${at(first)}::timestamptz AND received_at < ${at(end)}::timestamptz
         AND ${only ? sql`provider = ANY(${[...only]}::text[])` : sql`true`}
       GROUP BY 1, 2`;
  const providers = await keyedEpisodes(
    read,
    (series, end) => series.sum(end - s.sigWindow, end).errors >= s.sigMinInvalid,
    minuteOf(now),
    s.sigWindow,
  );
  let notified = 0;
  for (const [provider, episode] of providers) {
    notified += await notifySuperAdmins(sql, {
      type: SIGNATURE_SPIKE_TYPE,
      title: provider,
      link: ADMIN_NOTICE_LINKS.webhooks(),
      dedupeKey: `${SIGNATURE_SPIKE_TYPE}:${provider}:${episode}`,
    });
  }
  return { providers, notified };
};

/**
 * P-1394 (0373, TRX-1169; coordinator, 1 Jan 2027): objects listed in `media_object_deletions`
 * whose delete `retention.purge` has tried `MEDIA_DELETE_ALERT_ATTEMPTS` times or more, raised to
 * the super admins at priority 1. Once per episode: the key names the oldest such row, so a
 * failure that lasts is raised once, and a new one after the list cleared is raised again. Title:
 * the count; link: the Jobs page (A31), where `retention.purge` runs. Never a key or a bucket.
 */
export const checkMediaDeletesFailing = async (
  sql: QuerySql,
  { attempts = MEDIA_DELETE_ALERT_ATTEMPTS }: { attempts?: number } = {},
): Promise<{ failing: number; notified: number }> => {
  const [row] = await sql<{ failing: number; oldest: string | null }[]>`
    SELECT count(*)::int AS failing,
           (array_agg(id::text ORDER BY requested_at, id))[1] AS oldest
      FROM media_object_deletions WHERE attempts >= ${attempts}`;
  const failing = Number(row?.failing ?? 0);
  if (failing === 0 || !row?.oldest) return { failing: 0, notified: 0 };
  const notified = await notifySuperAdmins(sql, {
    type: MEDIA_DELETES_FAILING_TYPE,
    title: String(failing),
    link: ADMIN_NOTICE_LINKS.jobs(),
    dedupeKey: `${MEDIA_DELETES_FAILING_TYPE}:${row.oldest}`,
  });
  return { failing, notified };
};

export const opsChecks = defineJob({
  name: OPS_CHECKS_JOB,
  async handle(_payload, { database, logger }) {
    const mfa = await checkMfaGaps(database.sql);
    const partitions = await checkDefaultPartitions(database.sql);
    const settings = await readBoundedSettings(database.sql, OPS_SETTINGS);
    const badges = await checkBadgeSla(database.sql, settings);
    const failures = await checkNotificationFailures(database.sql, settings);
    const signatures = await checkSignatureSpikes(database.sql, settings);
    const deletes = await checkMediaDeletesFailing(database.sql);
    const outcome = {
      mfaGaps: mfa.gaps,
      defaultPartitions: partitions.tables,
      badgesAtRisk: badges.applications.length,
      failingChannels: [...failures.channels.keys()],
      signatureSpikes: [...signatures.providers.keys()],
      mediaDeletesFailing: deletes.failing,
    };
    const found =
      mfa.gaps > 0 ||
      partitions.tables.length > 0 ||
      badges.applications.length > 0 ||
      failures.channels.size > 0 ||
      signatures.providers.size > 0 ||
      deletes.failing > 0;
    if (found) logger.warn('ops checks found rows', outcome);
    else logger.info('ops checks clean', outcome);
  },
});

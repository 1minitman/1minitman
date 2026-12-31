import { expiredCheckinLocations, RETENTION_REGISTRY, type Database } from '@1minitman/db';
import type {
  AdminPrivacyBiometricsSchema,
  AdminPrivacyRetentionSchema,
} from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';

// A36 Retention and Biometrics on the admin login (MOD-16-API-05c, P-0704; TRX-482; plan §3.3,
// §4.1, rule 25; [ADM A36]; GAP-MOD16-56, GAP-MOD16-57; coordinator rulings of 20 Dec 2026).
// Reads only, never audited; counts and dates only, never a member, a template, a vendor
// reference or a video. The job runs are the queue's own (`pgboss.job`), read as A31 reads them.

type Row = Record<string, unknown>;
export type AdminPrivacyRetention = z.infer<typeof AdminPrivacyRetentionSchema>;
export type AdminPrivacyBiometrics = z.infer<typeof AdminPrivacyBiometricsSchema>;

/**
 * The window of every check's lag: each enforcing job runs at most daily (`worker_jobs` cron), so
 * a row may stay up to one run past its period before it counts as overdue.
 */
export const DAILY_RUN_GRACE_DAYS = 1;
/** DB-06 §5 row 1: liveness media "until the decision, max 30 days" (as `liveness.purge`). */
export const LIVENESS_VIDEO_MAX_DAYS = 30;
/**
 * DB-06 §5 row 2: a face template is "deleted on withdrawal", with no period; `face_template.delete`
 * runs every 5 minutes, so a withdrawn template still at the vendor a day later is overdue
 * (coordinator, 20 Dec 2026).
 */
export const FACE_TEMPLATE_VENDOR_GRACE_DAYS = 1;
// DB-06 §5 row 9 (a check-in's location, "30 days after the meet-up"): its period and its holds
// are `@1minitman/db`'s `expiredCheckinLocations`, shared with `safety.location.purge` (P-0735).

const days = (n: number) => sql`make_interval(days => ${n}::int)`;

/**
 * The four compliance checks (our proposal, GAP-MOD16-57): each one indexed count of rows a job
 * should have dealt with by now; 0 is a pass. Each query is the whole check, and the test pastes
 * its plan (0213 adds the two indexes the first and last need).
 */
export const RETENTION_CHECKS: readonly {
  id: string;
  description: string;
  thresholdSource: string;
  query: SQL;
}[] = [
  {
    id: 'liveness_videos_overdue',
    description: 'Liveness sessions whose video is not deleted past 30 days',
    thresholdSource: '1MM-DB-06 §5 row 1 (max 30 days) plus one daily run of liveness.purge',
    query: sql`SELECT count(*)::int AS n FROM liveness_sessions
                WHERE video_deleted_at IS NULL
                  AND created_at < now() - ${days(LIVENESS_VIDEO_MAX_DAYS + DAILY_RUN_GRACE_DAYS)}`,
  },
  {
    id: 'face_templates_vendor_overdue',
    description: 'Withdrawn face templates not yet deleted at the vendor (bans excepted)',
    thresholdSource:
      '1MM-DB-06 §5 row 2 (deleted on withdrawal); one day, face_template.delete runs every 5 minutes',
    query: sql`SELECT count(*)::int AS n FROM face_templates
                WHERE deleted_at IS NOT NULL AND vendor_deleted_at IS NULL
                  AND NOT retained_for_ban
                  AND deleted_at < now() - ${days(FACE_TEMPLATE_VENDOR_GRACE_DAYS)}`,
  },
  {
    id: 'intro_voice_notes_overdue',
    description: 'Intro voice notes past delete_after, not kept and not held',
    thresholdSource:
      'intro_messages.delete_after (intro.audio_retention_days; 1MM-DB-06 §5 row 6) plus one daily run of intro.audio.purge',
    query: sql`SELECT count(*)::int AS n FROM intro_messages im
                WHERE NOT im.kept
                  AND im.delete_after < now() - ${days(DAILY_RUN_GRACE_DAYS)}
                  AND NOT intro_purge_held(im.intro_session_id, im.media_id)`,
  },
  {
    id: 'checkin_locations_overdue',
    description:
      'Check-in locations kept past 30 days after the meet-up, other than those under a legal hold or an open escalation',
    thresholdSource:
      '1MM-DB-06 §5 row 9 (30 days after the meet-up) plus one daily run of safety.location.purge; legal holds and open escalations keep a location',
    // Held rows (a legal hold, an open escalation) are kept on purpose and never count (P-0735).
    query: sql`SELECT count(*)::int AS n
                 FROM ${expiredCheckinLocations({ graceDays: DAILY_RUN_GRACE_DAYS })} AS expired`,
  },
];

/** `pgboss.job` missing (42P01), its schema missing (3F000) or not granted (42501): as A31. */
const QUEUE_DOWN = new Set(['42P01', '3F000', '42501']);
const pgCode = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
};

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

/**
 * The next time a simple cron fires after `now` (UTC): `M H * * *` (daily), `M * * * *` (hourly)
 * or `*\/N * * * *` (every N minutes). Anything else answers null rather than guess.
 */
export const nextRunOf = (cron: string | null, now: Date): Date | null => {
  if (!cron) return null;
  const parts = cron
    .trim()
    .split(' ')
    .filter((p) => p.length > 0);
  if (parts.length !== 5 || parts.slice(2).some((p) => p !== '*')) return null;
  const [minute, hour] = parts as [string, string];
  const whole = (v: string) =>
    v.length > 0 && [...v].every((c) => c >= '0' && c <= '9') ? Number(v) : null;
  const next = new Date(now.getTime());
  next.setUTCSeconds(0, 0);
  if (minute.startsWith('*/') && hour === '*') {
    const step = whole(minute.slice(2));
    if (!step || step > 59) return null;
    next.setUTCMinutes(next.getUTCMinutes() + 1);
    while (next.getUTCMinutes() % step !== 0) next.setUTCMinutes(next.getUTCMinutes() + 1);
    return next;
  }
  const m = whole(minute);
  if (m === null || m > 59) return null;
  if (hour === '*') {
    next.setUTCMinutes(m);
    if (next <= now) next.setUTCHours(next.getUTCHours() + 1);
    return next;
  }
  const h = whole(hour);
  if (h === null || h > 23) return null;
  next.setUTCHours(h, m, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
};

/**
 * P-1333 (TRX-1107; GAP-MOD16-56): the rows a job's last run affected for one rule, from the
 * output a completed retention job stores (`{ rows_affected: { <rule id>: n } }`, the worker's
 * `storableOutput`). Null when the last run is not completed, or did not count this rule (a job
 * that records no counts yet, or a part that failed).
 */
export const rowsAffectedOf = (run: { state?: unknown; output?: unknown }, ruleId: string) => {
  if (run.state !== 'completed' || !run.output || typeof run.output !== 'object') return null;
  const rows = (run.output as { rows_affected?: unknown }).rows_affected;
  if (!rows || typeof rows !== 'object') return null;
  const value = (rows as Record<string, unknown>)[ruleId];
  return Object.hasOwn(rows, ruleId) && Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
};

export interface AdminRetentionReads {
  retention(): Promise<AdminPrivacyRetention>;
  biometrics(): Promise<AdminPrivacyBiometrics>;
}

export const createAdminRetentionReads = (
  database: Database,
  now: () => Date = () => new Date(),
): AdminRetentionReads => {
  const read = async (query: SQL) => (await database.db.execute(query)) as unknown as Row[];

  return {
    async retention() {
      const names = [...new Set(RETENTION_REGISTRY.flatMap((rule) => rule.jobs))];
      const list = `{${names.join(',')}}`;
      const jobs = await read(
        sql`SELECT name, schedule, cron FROM worker_jobs WHERE name = ANY (${list}::text[])`,
      );
      const byName = new Map(jobs.map((j) => [j.name as string, j]));
      let available = true;
      let last = new Map<string, Row>();
      let failures = new Map<string, number>();
      try {
        const [runs, failed] = await Promise.all([
          read(sql`SELECT DISTINCT ON (name) name, state::text AS state, created_on, completed_on,
                          output
                     FROM pgboss.job WHERE name = ANY (${list}::text[])
                    ORDER BY name, created_on DESC, id DESC`),
          read(sql`SELECT name, count(*)::int AS n FROM pgboss.job
                    WHERE name = ANY (${list}::text[]) AND state = 'failed'
                      AND created_on >= now() - interval '7 days'
                    GROUP BY name`),
        ]);
        last = new Map(runs.map((r) => [r.name as string, r]));
        failures = new Map(failed.map((r) => [r.name as string, Number(r.n)]));
      } catch (error) {
        if (!QUEUE_DOWN.has(pgCode(error) ?? '')) throw error;
        available = false;
      }
      const at = now();
      const rules = RETENTION_REGISTRY.map((rule) => ({
        id: rule.id,
        data: rule.data,
        kept_for: rule.keptFor,
        then: rule.then,
        source: rule.source,
        jobs: rule.jobs.map((name) => {
          const job = byName.get(name);
          const cron = (job?.cron as string | null | undefined) ?? null;
          const next = nextRunOf(cron, at);
          const run = last.get(name);
          return {
            name,
            schedule: (job?.schedule as string | null | undefined) ?? null,
            cron,
            next_run: next ? next.toISOString() : null,
            last_run:
              available && run
                ? {
                    state: run.state as string,
                    created_on: iso(run.created_on),
                    completed_on: run.completed_on ? iso(run.completed_on) : null,
                  }
                : null,
            failures_7d: available ? (failures.get(name) ?? 0) : null,
            rows_affected: available && run ? rowsAffectedOf(run, rule.id) : null,
          };
        }),
      }));
      const checks = [];
      for (const check of RETENTION_CHECKS) {
        const [row] = await read(check.query);
        const count = Number(row?.n ?? 0);
        checks.push({
          id: check.id,
          description: check.description,
          threshold_source: check.thresholdSource,
          count,
          result: count === 0 ? ('pass' as const) : ('fail' as const),
        });
      }
      return { runs_available: available, rules, checks };
    },

    async biometrics() {
      const [row] = await read(sql`
        SELECT
          (SELECT count(*)::int FROM face_templates WHERE deleted_at IS NULL) AS active,
          (SELECT count(*)::int FROM face_templates WHERE deleted_at IS NOT NULL) AS deleted,
          (SELECT count(*)::int FROM face_templates WHERE retained_for_ban) AS retained,
          (SELECT count(DISTINCT user_id)::int FROM consent_records
            WHERE kind = 'biometric' AND action = 'withdrawn'
              AND created_at >= now() - interval '30 days') AS withdrawals,
          (SELECT count(DISTINCT cr.user_id)::int FROM consent_records cr
            WHERE cr.kind = 'biometric' AND cr.action = 'withdrawn'
              AND cr.created_at >= now() - interval '30 days'
              AND NOT EXISTS (SELECT 1 FROM face_templates f
                               WHERE f.user_id = cr.user_id AND f.vendor_deleted_at IS NULL
                                 AND NOT f.retained_for_ban)) AS completed,
          (SELECT count(*)::int FROM liveness_sessions WHERE video_deleted_at IS NULL) AS awaiting,
          (SELECT value FROM remote_config WHERE key = 'privacy.ndpc_registration') AS ndpc`);
      const ndpc = row?.ndpc as Record<string, unknown> | null | undefined;
      const text = (v: unknown) => (typeof v === 'string' ? v : null);
      return {
        templates: {
          active: Number(row?.active ?? 0),
          deleted: Number(row?.deleted ?? 0),
          retained_for_ban: Number(row?.retained ?? 0),
        },
        withdrawals_30d: {
          total: Number(row?.withdrawals ?? 0),
          completed: Number(row?.completed ?? 0),
        },
        sessions_awaiting_video_deletion: Number(row?.awaiting ?? 0),
        ndpc_registration:
          ndpc && typeof ndpc === 'object'
            ? {
                reference: text(ndpc.reference),
                filed_at: text(ndpc.filed_at),
                tier: text(ndpc.tier),
              }
            : null,
      };
    },
  };
};

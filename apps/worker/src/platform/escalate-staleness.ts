import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import { superAdminRecipientsSql, type QuerySql } from '@1minitman/db';
import { readBoundedSettings } from '../config/settings';
import { CHECKIN_ESCALATE_JOB, ESCALATION_PERMISSION } from '../jobs/checkin-jobs';
import type { Catalogue } from './catalogue';
import type { QueueReader } from './failed-jobs';
import type { Logger } from './logger';

// P-1089 (TRX-865; MOD-13-OPS-01, MOD-13:416): `checkin.escalate` runs every minute; when no run
// of it has completed for `safety.escalate_stale_minutes` (3), missed check-ins are not reaching
// anyone, so the safety desk (`safety.escalations` holders) and the super admins get one
// `safety.checkin_escalate_stale` (priority 1).
//
// A worker poll, as P-1086's failed-jobs poll, not a catalogue job: the runs live in `pgboss.job`,
// which only the queue login reads (`boss.getDb()`, read only), and a job handler has no queue
// handle; a catalogue job could itself be switched off; and a 5-minute job could not see 3 minutes.
// It cannot fire with the whole worker down (the heartbeat of P-1087 covers that).
//
// A switched-off job still "completes" its scheduled runs (runAttempt's `skipped_inactive`) until
// the worker restarts, so a run is no proof of work: an inactive (or missing) catalogue row is
// stale whatever the queue says. Once per episode (key `safety.checkin_escalate_stale:<job>:…`):
// - active: the key names the last completed run (else the queue's creation, else `none`), which
//   stays the same while nothing completes and changes once a run does;
// - switched off: `worker_jobs` keeps no time of the switch, so the key names the UTC day: one
//   alert a day while the safety net is off.

export const ESCALATE_STALE_TYPE = 'safety.checkin_escalate_stale';
export const ESCALATE_STALE_POLL_INTERVAL_MS = 60_000;
/** Migration 0328's key and bounds; the fallback is the ruled 3 minutes. */
export const ESCALATE_STALE_SETTING = {
  key: 'safety.escalate_stale_minutes',
  fallback: 3,
  min: 2,
  max: 60,
  whole: true,
} as const;

const LAST_RUN_SQL = `
  SELECT (SELECT floor(extract(epoch FROM max(completed_on)) * 1000)::bigint::text
            FROM pgboss.job WHERE name = $1 AND state = 'completed') AS last_completed,
         (SELECT floor(extract(epoch FROM created_on) * 1000)::bigint::text
            FROM pgboss.queue WHERE name = $1) AS queue_created`;

export interface StalenessDeps {
  queue: QueueReader;
  /** The worker's pool, or the caller's transaction (tests). */
  sql: QuerySql;
  catalogue: Pick<Catalogue, 'get'>;
  logger?: Logger;
  now?: Date;
  /** Tests only: a queue of their own in place of `checkin.escalate`. */
  jobName?: string;
}

export interface StalenessOutcome {
  stale: boolean;
  /** Why: `off` (switched off or no row) or `no_run` (nothing completed in time). */
  reason: 'off' | 'no_run' | null;
  notified: number;
}

export const checkEscalateStaleness = async (deps: StalenessDeps): Promise<StalenessOutcome> => {
  const name = deps.jobName ?? CHECKIN_ESCALATE_JOB;
  const now = deps.now ?? new Date();
  const { minutes } = await readBoundedSettings(deps.sql, { minutes: ESCALATE_STALE_SETTING });
  const row = await deps.catalogue.get(name);
  const { rows } = await deps.queue.executeSql(LAST_RUN_SQL, [name]);
  const times = rows[0] as { last_completed: string | null; queue_created: string | null };
  const reference = times?.last_completed ?? times?.queue_created ?? null;

  let suffix: string;
  let reason: StalenessOutcome['reason'];
  if (!row?.isActive) {
    reason = 'off';
    suffix = `off:${now.toISOString().slice(0, 10)}`;
  } else if (reference === null || Number(reference) <= now.getTime() - minutes * 60_000) {
    reason = 'no_run';
    suffix = reference === null ? 'none' : new Date(Number(reference)).toISOString();
  } else {
    return { stale: false, reason: null, notified: 0 };
  }

  const dedupeKey = `${ESCALATE_STALE_TYPE}:${name}:${suffix}`;
  const written = await deps.sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT r.admin_id::uuid, ${ESCALATE_STALE_TYPE}, 1::smallint, ${name},
           ${ADMIN_NOTICE_LINKS.jobs()}, ${dedupeKey}
      FROM ((${superAdminRecipientsSql(deps.sql)})
            UNION
            (SELECT u.id::text AS admin_id
               FROM admin_users u
               JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                       AND (ur.expires_at IS NULL OR ur.expires_at > now())
               JOIN admin_roles ro ON ro.id = ur.role_id AND ro.archived_at IS NULL
               JOIN admin_role_permissions rp ON rp.role_id = ro.id
                                             AND rp.permission_key = ${ESCALATION_PERMISSION}
              WHERE u.status = 'active')) AS r
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id::text AS admin_id`;
  if (written.length > 0) {
    deps.logger?.warn('checkin.escalate stale: alerted', {
      job: name,
      reason,
      notified: written.length,
    });
  }
  return { stale: true, reason, notified: written.length };
};

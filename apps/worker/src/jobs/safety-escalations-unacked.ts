import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { readWholeSetting, type WholeSetting } from '../config/settings';
import { defineJob } from '../platform/job';
import { ESCALATION_PERMISSION } from './checkin-jobs';

/** The escalation's page without its id; the SQL appends the id (P-1105, ADMIN_NOTICE_LINKS). */
const ESCALATION_LINK_PREFIX = ADMIN_NOTICE_LINKS.escalation('');

// `safety.escalations_unacked` (P-1086, TRX-862; P-1082 survey #4; migration 0320), every minute:
// an escalation nobody has acknowledged within `safety.ack_alert_minutes` (5: TR §14, ADR-0036,
// MOD-13-OPS-01) alerts the safety desk once. Every active holder of `safety.escalations` gets one
// priority-1 `safety.escalation_unacknowledged` notice, as at creation; the dedupe key is per
// escalation, so a later run adds none. An escalation acknowledged, resolved or closed as a false
// alarm is never alerted. Title: the SE-n reference only; never a name, a phone or a place.

export const ESCALATION_UNACKED_JOB = 'safety.escalations_unacked';
export const ESCALATION_UNACKED_TYPE = 'safety.escalation_unacknowledged';

/** Coordinator ruling, 26 Dec 2026 (the 5 minutes of TR §14). */
export const ACK_ALERT_MINUTES: WholeSetting = {
  key: 'safety.ack_alert_minutes',
  fallback: 5,
  min: 1,
  max: 60,
};

export interface UnackedOptions {
  /** Minutes an escalation may wait for its acknowledgement (`safety.ack_alert_minutes`). */
  minutes: number;
  now?: Date;
  /** Tests only: these escalations and no others (the database is shared in CI). */
  onlyIds?: readonly string[];
}

export const alertUnackedEscalations = async (
  database: Database,
  options: UnackedOptions,
): Promise<{ escalations: number; notices: number }> => {
  const at = (options.now ?? new Date()).toISOString();
  const only = options.onlyIds
    ? sql`AND e.id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])`
    : sql``;
  const rows = await withWorkerTx(database, (tx) =>
    tx.execute<{ admin_id: string; dedupe_key: string }>(sql`
      INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
      SELECT DISTINCT u.id, ${ESCALATION_UNACKED_TYPE}, 1,
             'Unacknowledged escalation ' || e.public_ref,
             ${ESCALATION_LINK_PREFIX}::text || e.id::text,
             ${`${ESCALATION_UNACKED_TYPE}:`} || e.id::text
        FROM safety_escalations e
        CROSS JOIN admin_users u
        JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                AND (ur.expires_at IS NULL OR ur.expires_at > now())
        JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
        JOIN admin_role_permissions rp ON rp.role_id = r.id
                                      AND rp.permission_key = ${ESCALATION_PERMISSION}
       WHERE u.status = 'active'
         AND e.acknowledged_at IS NULL
         AND e.status NOT IN ('resolved', 'false_alarm')
         AND e.created_at <= ${at}::timestamptz - make_interval(mins => ${options.minutes}::int)
         ${only}
         AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                          WHERE n.dedupe_key = ${`${ESCALATION_UNACKED_TYPE}:`} || e.id::text)
      ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING admin_id::text AS admin_id, dedupe_key`),
  );
  return {
    escalations: new Set(rows.map((row) => row.dedupe_key)).size,
    notices: rows.length,
  };
};

export const createSafetyEscalationsUnacked = (
  deps: { run?: Pick<UnackedOptions, 'onlyIds' | 'now'> } = {},
) =>
  defineJob({
    name: ESCALATION_UNACKED_JOB,
    async handle(_payload, { database, logger }) {
      const minutes = await readWholeSetting(database, ACK_ALERT_MINUTES);
      const outcome = await alertUnackedEscalations(database, { ...deps.run, minutes });
      if (outcome.escalations > 0) logger.warn('unacknowledged escalations alerted', outcome);
      else logger.info('unacknowledged escalations checked', outcome);
    },
  });

export const safetyEscalationsUnacked = createSafetyEscalationsUnacked();

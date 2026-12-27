import {
  ADMIN_NOTICE_LINKS,
  detectKey,
  readDetectThresholds,
  type DetectThresholds,
} from '@1minitman/contracts';
import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import {
  adminEventsFromProcess,
  DETECTION_ALERT_PERMISSION,
  SECURITY_ALERT_EVENT,
  type AdminEvents,
} from '../realtime/admin-events';
import { DETECT_RULE_DEFS, windowAt, type DetectRuleDef } from '../security/detect-rules';

// `security.detect` (MOD-17-WRK-02a, P-0846; TRX-620; plan §4.2 "every minute: evaluates each
// configured rule into `security_detections`; raises `security.alert`"; rules 7 and 8; [ADM A32]).
// A rule whose `security.detect.<rule>` is null, or not of its shape, is not evaluated (rule 8;
// every rule is seeded null until the owner sets it, GAP-MOD17-07). Each subject over a rule's
// threshold becomes one detection per window: the window is aligned to its length and the unique
// index on (rule, subject, window start) keeps a rerun from adding another (rule 7). A new
// detection leaves a bell row for each active holder of `network.respond` and, after the commit,
// `security.alert` on the admin stream (best effort: the row is already written). Counts only in
// the log and in the evidence: never an address, a hash or a member.

export interface SecurityDetectDeps {
  events: () => AdminEvents | null;
  now?: () => Date;
}

export interface SecurityDetectOutcome {
  /** Per rule: off, or how many subjects were over the threshold and how many were new. */
  rules: Record<string, { off: true } | { hits: number; created: number }>;
}

const evaluate = async (
  database: Database,
  def: DetectRuleDef,
  thresholds: DetectThresholds,
  now: Date,
) => {
  const window = windowAt(now, thresholds.window_minutes);
  return withWorkerTx(database, async (tx) => {
    const hits = [
      ...((await tx.execute(def.query(thresholds as never, window))) as unknown as Record<
        string,
        unknown
      >[]),
    ];
    const created: string[] = [];
    for (const { subject, ...counts } of hits) {
      const [row] = (await tx.execute(sql`
        INSERT INTO security_detections (rule_key, subject_kind, subject_value, window_start,
                                         window_end, evidence)
        VALUES (${def.rule}, 'ip_prefix', ${String(subject)}, ${window.start.toISOString()}::timestamptz,
                ${window.end.toISOString()}::timestamptz, ${JSON.stringify(counts)}::jsonb)
        ON CONFLICT (rule_key, subject_kind, subject_value, window_start) DO NOTHING
        RETURNING id::text AS id`)) as unknown as { id: string }[];
      if (row) created.push(row.id);
    }
    if (created.length > 0) {
      // The title is the rule, an identifier the console words by type and rule (as MOD-01's).
      await tx.execute(sql`
        INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
        SELECT DISTINCT u.id, ${SECURITY_ALERT_EVENT}, 1, ${def.rule}, ${ADMIN_NOTICE_LINKS.detections()},
               'detection:' || d.id
          FROM unnest(${`{${created.join(',')}}`}::uuid[]) AS d(id)
          CROSS JOIN admin_users u
          JOIN admin_user_roles ur ON ur.admin_id = u.id
                                  AND ur.revoked_at IS NULL
                                  AND (ur.expires_at IS NULL OR ur.expires_at > now())
          JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
          JOIN admin_role_permissions rp ON rp.role_id = r.id
                                        AND rp.permission_key = ${DETECTION_ALERT_PERMISSION}
         WHERE u.status = 'active'
        ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`);
    }
    return { hits: hits.length, created };
  });
};

/** Evaluates every configured rule once. Exported for tests. */
export const runSecurityDetect = async (
  database: Database,
  { events, logger, now }: { events: AdminEvents | null; logger: Logger; now: Date },
): Promise<SecurityDetectOutcome> => {
  const keys = DETECT_RULE_DEFS.map((def) => detectKey(def.rule));
  const values = new Map(
    (
      (await database.db.execute(
        sql`SELECT key, value FROM remote_config WHERE key = ANY(${`{${keys.join(',')}}`}::text[])`,
      )) as unknown as { key: string; value: unknown }[]
    ).map((row) => [row.key, row.value]),
  );
  const outcome: SecurityDetectOutcome = { rules: {} };
  for (const def of DETECT_RULE_DEFS) {
    const key = detectKey(def.rule);
    const value = values.get(key) ?? null;
    const thresholds = readDetectThresholds(def.rule, value);
    if (!thresholds) {
      // Null is the seeded "off"; anything else that does not fit is off too, named, never shown.
      if (value !== null) logger.warn('security.detect: value not of its shape, rule off', { key });
      outcome.rules[def.rule] = { off: true };
      continue;
    }
    const { hits, created } = await evaluate(database, def, thresholds, now);
    outcome.rules[def.rule] = { hits, created: created.length };
    for (const id of created) {
      try {
        await events?.detectionRaised(id, def.rule);
      } catch (error) {
        logger.warn('security.detect: alert not published, the bell row stands', {
          rule: def.rule,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  }
  return outcome;
};

/**
 * The job. Its Redis connection for the admin stream opens per run and closes after, so a worker
 * without `REDIS_URL` still runs it (bell rows only).
 */
export const createSecurityDetect = ({ events, now = () => new Date() }: SecurityDetectDeps) =>
  defineJob({
    name: 'security.detect',
    async handle(_payload, { database, logger }) {
      const stream = events();
      try {
        const outcome = await runSecurityDetect(database, { events: stream, logger, now: now() });
        logger.info('security rules evaluated', outcome.rules);
      } finally {
        stream?.close();
      }
    },
  });

export const securityDetect = createSecurityDetect({ events: adminEventsFromProcess });

import {
  approveBadgeApplication,
  badgeApprovedDedupeKey,
  enqueueNotification,
  withWorkerTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { createWorkerEntitlementSignal } from '../entitlements/signal';
import { defineJob } from '../platform/job';
import { signalRedisFromProcess, type SignalRedis } from './billing-sync';
import type { Logger } from '../platform/logger';
import {
  evaluate,
  parseRules,
  type AutodecideRules,
  type AutodecideSignals,
  type DeviceIntegrity,
} from './badge-autodecide-rules';

/** Applications looked at in one run; the next run (a minute later) takes the rest. */
export const AUTODECIDE_RUN_LIMIT = 200;

export interface AutodecideOutcome {
  /** The rules were not set: nothing was looked at. */
  off: boolean;
  evaluated: number;
  approved: number;
  failed: number;
}

export interface AutodecideOptions {
  logger: Logger;
  signal?: AbortSignal;
  limit?: number;
  /** For QA sampling; `Math.random` by default. */
  random?: () => number;
  /** Tests only: limit the run to these applications (the database is shared in CI). */
  onlyIds?: readonly string[];
  /**
   * After each approval commits: the member's `ent:{user_id}` is cleared and `entitlements.changed`
   * sent (GAP-MOD06-18, P-0960). A failure is the signal's to log; the approval stands.
   */
  notify?: (memberId: string) => Promise<void>;
}

const readConfig = async (tx: Tx, key: string): Promise<unknown> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = ${key}`);
  return row?.value ?? null;
};

type SignalRow = {
  liveness_passed: boolean;
  liveness_in_review: boolean;
  max_face: number | null;
  face_banned: boolean;
  fraud: boolean;
  device: string | null;
};

const readSignals = async (
  tx: Tx,
  applicationId: string,
  memberId: string,
): Promise<AutodecideSignals> => {
  const [row] = await tx.execute<SignalRow>(sql`
    SELECT
      EXISTS (SELECT 1 FROM liveness_sessions
               WHERE badge_application_id = ${applicationId}::uuid AND status = 'pass')
        AS liveness_passed,
      EXISTS (SELECT 1 FROM liveness_sessions
               WHERE (badge_application_id = ${applicationId}::uuid AND status = 'review')
                  OR (user_id = ${memberId}::uuid AND sent_to_manual_review))
        AS liveness_in_review,
      (SELECT max(confidence)::float8 FROM identity_links
        WHERE link_type = 'face' AND review_status = 'unreviewed'
          AND ${memberId}::uuid IN (user_id, linked_user_id)) AS max_face,
      EXISTS (
        SELECT 1 FROM identity_links l
          JOIN users o ON o.id = CASE WHEN l.user_id = ${memberId}::uuid
                                      THEN l.linked_user_id ELSE l.user_id END
          LEFT JOIN face_templates ft ON ft.user_id = o.id
         WHERE l.link_type = 'face' AND ${memberId}::uuid IN (l.user_id, l.linked_user_id)
           AND (o.status = 'banned' OR ft.retained_for_ban OR l.review_status = 'confirmed')
      ) AS face_banned,
      (EXISTS (SELECT 1 FROM badge_applications WHERE user_id = ${memberId}::uuid AND is_fraud)
       OR EXISTS (SELECT 1 FROM new_device_challenges
                   WHERE user_id = ${memberId}::uuid AND fraud_review_case_id IS NOT NULL))
        AS fraud,
      (SELECT integrity_verdict FROM devices
        WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL
        ORDER BY last_seen_at DESC, id DESC LIMIT 1) AS device`);
  const device = row?.device ?? null;
  return {
    livenessPassed: row?.liveness_passed === true,
    livenessInReview: row?.liveness_in_review === true,
    maxFaceLinkConfidence:
      row?.max_face === null || row?.max_face === undefined ? null : Number(row.max_face),
    faceLinkToBanned: row?.face_banned === true,
    fraudFlag: row?.fraud === true,
    deviceIntegrity:
      device === null || device === 'unavailable' ? null : (device as DeviceIntegrity),
  };
};

/** `badge.qa_sample_percent` as a share (0–100), or null when not set (AD-27). */
const qaPercent = (value: unknown): number | null =>
  typeof value === 'number' && value >= 0 && value <= 100 ? value : null;

/**
 * Decides one application, in the caller's transaction, and marks it evaluated (`risk_score`).
 * Approves only when the rules allow it, through the shared approval (P-0427), then queues N12.
 */
const decideOne = async (
  tx: Tx,
  row: { id: string; user_id: string },
  rules: AutodecideRules,
  options: AutodecideOptions,
): Promise<boolean> => {
  const verdict = evaluate(rules, await readSignals(tx, row.id, row.user_id));
  await tx.execute(sql`
    UPDATE badge_applications SET risk_score = ${verdict.riskScore} WHERE id = ${row.id}::uuid`);
  if (!verdict.approve) {
    options.logger.info('badge application left to a reviewer', {
      application_id: row.id,
      reasons: verdict.reasons.join(','),
    });
    return false;
  }
  const result = await approveBadgeApplication(tx, {
    applicationId: row.id,
    decidedBy: { kind: 'system' },
    actionNote: 'badge.autodecide: every set rule passed',
  });
  if (!result.ok) {
    // A reviewer took the case, or it moved on: theirs to decide.
    options.logger.info('badge application left to a reviewer', {
      application_id: row.id,
      reasons: result.reason,
    });
    return false;
  }
  await enqueueNotification(tx, {
    templateCode: 'N12',
    recipient: { kind: 'member', userId: result.memberId },
    params: {},
    dedupeKey: badgeApprovedDedupeKey(row.id),
  });
  const percent = qaPercent(await readConfig(tx, 'badge.qa_sample_percent'));
  if (percent !== null && (options.random ?? Math.random)() * 100 < percent) {
    await tx.execute(sql`
      UPDATE moderation_cases SET sampled_for_qa = true WHERE id = ${result.caseId}::uuid`);
  }
  options.logger.info('badge application approved automatically', { application_id: row.id });
  return true;
};

/**
 * One sweep (plan §6 `badge.autodecide`, TRX-230): with the owner's rules set, each submitted
 * application not yet evaluated whose review case is queued and unclaimed is decided in its own
 * transaction (`SKIP LOCKED`, so two runs never take the same one). An error leaves that
 * application for the next run and goes on with the others. With no rules, nothing happens: the
 * case submit opened stays with the reviewers.
 */
export const autodecide = async (
  database: Database,
  options: AutodecideOptions,
): Promise<AutodecideOutcome> => {
  const rules = parseRules(
    await withWorkerTx(database, (tx) => readConfig(tx, 'badge.autodecide_rules')),
  );
  const outcome: AutodecideOutcome = { off: rules === null, evaluated: 0, approved: 0, failed: 0 };
  if (!rules) return outcome;
  const skipped: string[] = [];
  const limit = options.limit ?? AUTODECIDE_RUN_LIMIT;
  while (outcome.evaluated + outcome.failed < limit && !options.signal?.aborted) {
    let taken: string | null = null;
    let member: string | null = null;
    try {
      const approved = await withWorkerTx(database, async (tx) => {
        const [row] = await tx.execute<{ id: string; user_id: string }>(sql`
          SELECT b.id::text AS id, b.user_id::text AS user_id
            FROM badge_applications b
            JOIN moderation_cases c
              ON c.kind = 'badge_review' AND c.source_table = 'badge_applications'
             AND c.source_id = b.id
           WHERE b.status = 'submitted' AND b.risk_score IS NULL
             AND c.status = 'queued' AND c.claimed_by IS NULL
             AND NOT (b.id = ANY(${`{${skipped.join(',')}}`}::uuid[]))
             ${options.onlyIds ? sql`AND b.id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])` : sql``}
           ORDER BY b.submitted_at, b.id
           LIMIT 1
             FOR UPDATE OF b SKIP LOCKED`);
        if (!row) return null;
        taken = row.id;
        member = row.user_id;
        return decideOne(tx, row, rules, options);
      });
      if (approved === null) break;
      outcome.evaluated += 1;
      if (approved) {
        outcome.approved += 1;
        if (member) await options.notify?.(member);
      }
    } catch (error) {
      if (taken === null) throw error;
      skipped.push(taken);
      outcome.failed += 1;
      options.logger.error('badge auto-decision failed', {
        application_id: taken,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return outcome;
};

/**
 * `badge.autodecide` (plan §6; TRX-230): every minute (`worker_jobs.cron`, migration 0063). Until the
 * owner sets `badge.autodecide_rules` it decides nothing.
 */
export const createBadgeAutodecide = (options: {
  /** Opened per run and closed at its end; null without `REDIS_URL` (local runs only). */
  redis: () => SignalRedis | null;
  /** Tests: the run itself (`autodecide` by default). */
  run?: typeof autodecide;
}) =>
  defineJob({
    name: 'badge.autodecide',
    async handle(_payload, { database, logger, signal }) {
      const redis = options.redis();
      try {
        // GAP-MOD06-18 (P-0960): each automatic approval clears the member's cached entitlements
        // and tells their sockets after its commit, as a reviewer's approval does in the API.
        const entitlements = redis ? createWorkerEntitlementSignal(redis, logger) : null;
        const outcome = await (options.run ?? autodecide)(database, {
          logger,
          ...(signal ? { signal } : {}),
          notify: (memberId) => entitlements?.changed(memberId) ?? Promise.resolve(),
        });
        logger.info('badge auto-decision run', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

export const badgeAutodecide = createBadgeAutodecide({ redis: signalRedisFromProcess });

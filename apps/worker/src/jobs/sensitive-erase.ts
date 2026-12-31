import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob, type RetentionOutput } from '../platform/job';

/** Requests handled per run; the next run takes the rest. */
export const SENSITIVE_ERASE_BATCH = 100;

export interface SensitiveEraseCounts {
  /** Requests completed. */
  completed: number;
  /** Profile answers, preference options and deal-breaker sections erased. */
  erased: number;
  /** Requests left open because a legal hold covers the member. */
  held: number;
}

interface OpenRequest {
  id: string;
  user_id: string | null;
  field: string;
}

/**
 * Erases one request's answers and completes it, in one transaction, unless a legal hold covers
 * the member (MOD-16 rule 19), in which case nothing changes. The sets erased are those whose
 * `needs_consent` is the withdrawn kind. "W" is the member's latest withdrawal of that kind at or
 * before the request (the request is opened in the withdrawal's own transaction, rule 10).
 * GAP-MOD16-28 (coordinator, 15 Dec 2026): a withdrawal is final for the answers held at that
 * moment, and answers given after a new grant are kept.
 *   * `profile_answers` of those sets created at or before W are erased; later ones are kept.
 *   * `partner_preference_sections` (deal-breakers) of those sets updated at or before W are
 *     erased: only the preferences save writes them, delete-and-insert, so a later row is a re-pick.
 *   * `partner_preference_options` of those sets are always erased: they carry no time of their
 *     own, and `partner_preferences.updated_at` is bumped by other saves too (the likes filter), so
 *     nothing proves a pick came after a new grant. A member who picks again before this runs picks
 *     once more (coordinator, 18 Dec 2026).
 */
const eraseOne = (database: Database, request: OpenRequest) =>
  withWorkerTx(database, async (tx) => {
    const [locked] = (await tx.execute(sql`
      SELECT id FROM privacy_requests
       WHERE id = ${request.id}::uuid AND status IN ('open', 'in_progress')
         FOR UPDATE SKIP LOCKED`)) as unknown as { id: string }[];
    if (!locked) return { done: false, erased: 0, held: false };
    if (request.user_id !== null) {
      const [hold] = (await tx.execute(sql`
        SELECT has_legal_hold('user', ${request.user_id}::uuid) AS held`)) as unknown as {
        held: boolean;
      }[];
      if (hold?.held) return { done: false, erased: 0, held: true };
      const sets = sql`(SELECT key FROM option_sets WHERE needs_consent::text = ${request.field})`;
      const withdrawnAt = sql`(
        SELECT max(cr.created_at) FROM consent_records cr JOIN privacy_requests pr ON pr.id = ${request.id}::uuid
         WHERE cr.user_id = ${request.user_id}::uuid AND cr.kind::text = ${request.field}
           AND cr.action = 'withdrawn' AND cr.created_at <= pr.created_at)`;
      const answers = (await tx.execute(sql`
        DELETE FROM profile_answers
         WHERE user_id = ${request.user_id}::uuid AND set_key IN ${sets}
           AND created_at <= COALESCE(${withdrawnAt}, 'infinity'::timestamptz)
        RETURNING 1`)) as unknown as unknown[];
      const options = (await tx.execute(sql`
        DELETE FROM partner_preference_options
         WHERE user_id = ${request.user_id}::uuid AND set_key IN ${sets}
        RETURNING 1`)) as unknown as unknown[];
      const sections = (await tx.execute(sql`
        DELETE FROM partner_preference_sections
         WHERE user_id = ${request.user_id}::uuid AND set_key IN ${sets}
           AND updated_at <= COALESCE(${withdrawnAt}, 'infinity'::timestamptz)
        RETURNING 1`)) as unknown as unknown[];
      await tx.execute(sql`
        UPDATE privacy_requests SET status = 'completed', completed_at = now()
         WHERE id = ${request.id}::uuid`);
      return { done: true, erased: answers.length + options.length + sections.length, held: false };
    }
    // The member is gone (the request's user_id was nulled): nothing of theirs is left to erase.
    await tx.execute(sql`
      UPDATE privacy_requests SET status = 'completed', completed_at = now()
       WHERE id = ${request.id}::uuid`);
    return { done: true, erased: 0, held: false };
  });

/** Every open `erase_sensitive` request, oldest first. */
export const runSensitiveErase = async (
  database: Database,
  {
    signal,
    onlyRequestIds,
    lockAlive,
  }: {
    signal?: AbortSignal;
    onlyRequestIds?: readonly string[];
    /** P-1300: checked before each request; throws once the job's lock is lost (P-1286). */
    lockAlive?: () => Promise<void>;
  } = {},
): Promise<SensitiveEraseCounts> => {
  if (signal?.aborted) return { completed: 0, erased: 0, held: 0 };
  const scope = onlyRequestIds ? `{${onlyRequestIds.join(',')}}` : null;
  const open = (await database.db.execute(sql`
    SELECT id::text AS id, user_id::text AS user_id, field FROM privacy_requests
     WHERE kind = 'erase_sensitive' AND status IN ('open', 'in_progress')
       AND field IN ('genotype', 'faith')
       -- A held member's request waits without taking a place in the batch (review of #673).
       AND (user_id IS NULL OR NOT has_legal_hold('user', user_id))
       AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
     ORDER BY created_at, id
     LIMIT ${SENSITIVE_ERASE_BATCH}`)) as unknown as OpenRequest[];
  // Held requests wait outside the batch; they are counted, so the log shows them every run.
  const [waiting] = (await database.db.execute(sql`
    SELECT count(*)::int AS n FROM privacy_requests
     WHERE kind = 'erase_sensitive' AND status IN ('open', 'in_progress')
       AND field IN ('genotype', 'faith') AND user_id IS NOT NULL
       AND has_legal_hold('user', user_id)
       AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))`)) as unknown as {
    n: number;
  }[];
  const counts: SensitiveEraseCounts = { completed: 0, erased: 0, held: waiting?.n ?? 0 };
  for (const request of open) {
    if (signal?.aborted) break;
    await lockAlive?.();
    const result = await eraseOne(database, request);
    if (result.done) counts.completed += 1;
    if (result.held) counts.held += 1;
    counts.erased += result.erased;
  }
  return counts;
};

/**
 * `sensitive.erase` (MOD-16-WRK-02, P-0692; TRX-469; MOD-16 rule 10; 1MM-DB-06 retention table:
 * genotype and faith answers "erased within 30 days of withdrawal"). Daily (migration 0208), and
 * it acts on the first run after a withdrawal rather than waiting for `due_at` (coordinator,
 * 18 Dec 2026). Destructive: never run on demand. Counts only in the log.
 */
export const sensitiveErase = defineJob({
  name: 'sensitive.erase',
  // P-1300 (TRX-1074): never at the same time as the other nightly data-destruction jobs.
  exclusive: 'data-destruction',
  async handle(_payload, { database, logger, signal, lockAlive }): Promise<RetentionOutput> {
    const counts = await runSensitiveErase(database, {
      ...(signal ? { signal } : {}),
      ...(lockAlive ? { lockAlive } : {}),
    });
    if (counts.completed > 0 || counts.held > 0)
      logger.info('sensitive answers erased', { ...counts });
    // P-1336 (GAP-MOD16-56): the answer, option and deal-breaker rows erased (not the requests).
    return { rows_affected: { sensitive_answers: counts.erased } };
  },
});

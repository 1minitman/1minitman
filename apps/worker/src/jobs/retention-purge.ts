import { defineJob, type RetentionOutput } from '../platform/job';
import { errorLabel } from '../platform/logger';
import type { RetentionPart } from '../retention/parts';

/**
 * `retention.purge` (daily; [TR §11], [TR §16.1]; TRX-207). Runs each part in order. A part that
 * fails does not stop the others; the job then fails, so the queue retries it, and every part is
 * idempotent, so the parts that succeeded change nothing on the retry. Destructive: never run on
 * demand (`worker_jobs.run_now_allowed` is false, `is_destructive` true). The parts so far:
 * MOD-04's media and removed prompt answers; MOD-16-WRK-03 adds the rest. The job's error names
 * each failed part with its error's label, e.g. `retention.purge: parts failed: a (23505)`.
 */
/** A part's counts as one number: every finite count it reports, added (P-1333). */
export const rowsOf = (counts: unknown): number =>
  counts && typeof counts === 'object'
    ? Object.values(counts).reduce<number>(
        (sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0),
        0,
      )
    : 0;

export const createRetentionPurge = (parts: readonly RetentionPart[]) => {
  const names = new Set(parts.map((part) => part.name));
  if (names.size !== parts.length) throw new Error('retention.purge parts need unique names');
  return defineJob({
    name: 'retention.purge',
    // P-1286 (GAP-MOD16-48): never at the same time as erasure.run, or as itself.
    exclusive: 'data-destruction',
    async handle(_payload, context): Promise<RetentionOutput> {
      // Each failed part with its error's label (P-1328): the thrown error is what Sentry shows,
      // so it carries the cause's driver code or name, never its message.
      const failed: string[] = [];
      // P-1333 (GAP-MOD16-56): each part's counts, summed per registry rule it enforces.
      const rows: Record<string, number> = {};
      for (const part of parts) {
        if (context.signal?.aborted) break;
        // P-1286: a lost lock stops the run here; the queue retries it.
        await context.lockAlive?.();
        try {
          const counts = await part.run(context);
          context.logger.info('retention.purge part done', { part: part.name, ...counts });
          const total = rowsOf(counts);
          for (const rule of part.rules ?? []) rows[rule] = (rows[rule] ?? 0) + total;
        } catch (error) {
          const label = errorLabel(error);
          failed.push(`${part.name} (${label})`);
          // P-1320 (GAP-MOD16-46): the label only, never the message, which can quote a row's
          // data (1MM-STD-14 section 16 rule 10).
          context.logger.error('retention.purge part failed', { part: part.name, error: label });
        }
      }
      if (failed.length > 0) throw new Error(`retention.purge: parts failed: ${failed.join(', ')}`);
      return { rows_affected: rows };
    },
  });
};

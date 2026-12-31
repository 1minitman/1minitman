import type { JobContext } from '../platform/job';

// `retention.purge` as a list of parts (MOD-04-WRK-02, TRX-207). The job is MOD-16's
// (MOD-16-WRK-03: logs, impressions, notifications, OTPs, tokens, consent receipts); each module
// adds its own part, so one daily job applies every retention rule. MOD-04's media part is first.

/** Counts a part reports for the log: numbers only, never ids or personal data. */
export type RetentionCounts = Record<string, number>;

export interface RetentionPart {
  /** Unique within the job, for the log. */
  name: string;
  /** The module that owns the data the part removes. */
  owner: string;
  /**
   * The retention registry rules (`RETENTION_REGISTRY` ids, 1MM-DB-06 §5) this part enforces, so the
   * registry test can prove each `retention.purge` rule has a part (P-0736).
   */
  rules?: readonly string[];
  run(context: JobContext): Promise<RetentionCounts>;
  /**
   * P-1333 (GAP-MOD16-56; review of #1265): the rows this run deleted for each rule it enforces,
   * from its own counts: only counts of rows deleted (or cleared) under that rule, never counts of
   * rows kept, held, flagged or released. A part without it stores no count, so its rules read
   * as unknown on the Retention read.
   */
  rowsByRule?(counts: RetentionCounts): Record<string, number>;
}

/**
 * P-1333: a `rowsByRule` from a map of each rule to the count keys of the rows deleted under it.
 * A rule is the sum of its keys; a rule any of whose keys the counts lack (a skipped run) or carry
 * as anything but a whole number from 0 is left out, so it reads as unknown, never as 0. Pure.
 */
export const rowsByRuleOf =
  (keysByRule: Readonly<Record<string, readonly string[]>>) =>
  (counts: RetentionCounts): Record<string, number> => {
    const rows: Record<string, number> = {};
    for (const [rule, keys] of Object.entries(keysByRule)) {
      let total = 0;
      let known = keys.length > 0;
      for (const key of keys) {
        const n = counts[key];
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
          known = false;
          break;
        }
        total += n;
      }
      if (known) rows[rule] = total;
    }
    return rows;
  };

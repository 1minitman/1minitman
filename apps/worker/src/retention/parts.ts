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
}

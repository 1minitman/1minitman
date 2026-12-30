import { readDetectThresholds } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { LimiterPolicy, StuffingThresholds } from './plan';
import type { Detection } from './run';

// What the credential-stuffing run reads (P-1268, TRX-1042), on the admin pool in read-only
// transactions: the rule's thresholds, the `login.ip` policy, and the detections written since the
// run began. A detection's network (`subject_value`) is never selected: counts only. It writes
// nothing, so it opens a plain read-only transaction, not an audited admin one (MOD-01 rule 37
// covers writes).

type ReadTx = Parameters<Parameters<Database['db']['transaction']>[0]>[0];

const readOnly = <T>(database: Database, fn: (tx: ReadTx) => Promise<T>) =>
  database.db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return fn(tx);
  });

export const readRunSettings = (
  database: Database,
): Promise<{ thresholds: StuffingThresholds | null; limiter: LimiterPolicy | null }> =>
  readOnly(database, async (tx) => {
    const [config] = (await tx.execute(
      sql`SELECT value FROM remote_config WHERE key = 'security.detect.credential_stuffing'`,
    )) as unknown as { value: unknown }[];
    const [policy] = (await tx.execute(
      sql`SELECT max_requests, window_seconds FROM rate_limit_policies WHERE key = 'login.ip'`,
    )) as unknown as { max_requests: number; window_seconds: number }[];
    return {
      thresholds: readDetectThresholds('credential_stuffing', config?.value ?? null),
      limiter: policy ? { max: policy.max_requests, windowSeconds: policy.window_seconds } : null,
    };
  });

export const readDetectionsSince = (database: Database, since: Date): Promise<Detection[]> =>
  readOnly(database, async (tx) => {
    const rows = (await tx.execute(sql`
      SELECT rule_key, window_start, window_end, evidence FROM security_detections
       WHERE created_at >= ${since.toISOString()}::timestamptz
       ORDER BY rule_key, window_start`)) as unknown as {
      rule_key: string;
      window_start: Date | string;
      window_end: Date | string;
      evidence: Record<string, unknown>;
    }[];
    return rows.map((row) => ({
      rule: row.rule_key,
      window_start: new Date(row.window_start).toISOString(),
      window_end: new Date(row.window_end).toISOString(),
      evidence: row.evidence,
    }));
  });

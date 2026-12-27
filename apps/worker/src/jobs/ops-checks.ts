import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { QuerySql } from '@1minitman/db';
import { defineJob } from '../platform/job';
import { notifySuperAdmins } from '../platform/super-admins';
import { PARTITIONED_TABLES } from './partitions-ensure';

// `ops.checks` (P-1089, TRX-865; P-1082 survey #15; migration 0328), every 5 minutes. Two things
// whose source rule is "must be empty", each raised to the super admins at priority 1:
//
// - `security.mfa_gap`: an active admin without a confirmed MFA factor (`v_admin_mfa_gaps`). Once
//   per admin and episode: the key names the admin and the newest revocation among their factors
//   (`never` when none was revoked), so a gap that lasts is raised once, and a new gap after the
//   admin enrolled and lost a factor again is raised again. Title and link: the admin's id only,
//   never the e-mail the view also carries;
// - `db.default_partition`: a row in the DEFAULT partition of a monthly-partitioned table
//   (`PARTITIONED_TABLES`, as `partitions.ensure` keeps them): a month with no partition of its
//   own, which retention can never detach. Once per table and UTC day while it lasts.

export const OPS_CHECKS_JOB = 'ops.checks';
export const MFA_GAP_TYPE = 'security.mfa_gap';
export const DEFAULT_PARTITION_TYPE = 'db.default_partition';

export const checkMfaGaps = async (
  sql: QuerySql,
  { onlyAdminIds }: { onlyAdminIds?: readonly string[] } = {},
): Promise<{ gaps: number; notified: number }> => {
  const gaps = await sql<{ admin_id: string; since: string | null }[]>`
    SELECT g.admin_id::text AS admin_id,
           (SELECT to_char(max(f.revoked_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
              FROM admin_mfa_factors f WHERE f.admin_id = g.admin_id) AS since
      FROM v_admin_mfa_gaps g
     WHERE ${onlyAdminIds ? sql`g.admin_id = ANY(${[...onlyAdminIds]}::uuid[])` : sql`true`}
     ORDER BY g.admin_id`;
  let notified = 0;
  for (const gap of gaps) {
    notified += await notifySuperAdmins(sql, {
      type: MFA_GAP_TYPE,
      title: gap.admin_id,
      link: ADMIN_NOTICE_LINKS.admin(gap.admin_id),
      dedupeKey: `${MFA_GAP_TYPE}:${gap.admin_id}:${gap.since ?? 'never'}`,
    });
  }
  return { gaps: gaps.length, notified };
};

export const checkDefaultPartitions = async (
  sql: QuerySql,
  {
    tables = PARTITIONED_TABLES,
    now = new Date(),
  }: { tables?: readonly string[]; now?: Date } = {},
): Promise<{ tables: string[]; notified: number }> => {
  const day = now.toISOString().slice(0, 10);
  const found: string[] = [];
  let notified = 0;
  for (const table of tables) {
    const partition = `${table}_default`;
    const [present] = await sql<{ exists: boolean }[]>`
      SELECT to_regclass(${partition}) IS NOT NULL AS exists`;
    if (!present?.exists) continue;
    const [row] = await sql<{ any: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM ${sql(partition)}) AS any`;
    if (!row?.any) continue;
    found.push(table);
    notified += await notifySuperAdmins(sql, {
      type: DEFAULT_PARTITION_TYPE,
      title: table,
      link: ADMIN_NOTICE_LINKS.jobs(),
      dedupeKey: `${DEFAULT_PARTITION_TYPE}:${table}:${day}`,
    });
  }
  return { tables: found, notified };
};

export const opsChecks = defineJob({
  name: OPS_CHECKS_JOB,
  async handle(_payload, { database, logger }) {
    const mfa = await checkMfaGaps(database.sql);
    const partitions = await checkDefaultPartitions(database.sql);
    const outcome = { mfaGaps: mfa.gaps, defaultPartitions: partitions.tables };
    if (mfa.gaps > 0 || partitions.tables.length > 0) logger.warn('ops checks found rows', outcome);
    else logger.info('ops checks clean', outcome);
  },
});

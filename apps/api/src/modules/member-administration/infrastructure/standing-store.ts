import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { AccountStatus } from '../domain/standing';
import type {
  AppealRow,
  RestrictionRow,
  StandingStore,
  StandingTx,
} from '../application/standing-ports';

// PostgreSQL side of the member's standing and appeals (MOD-05-API-07). `account_restrictions`,
// `appeals` and `moderation_cases` have no row-level policy, so every query names the member's id.

const iso = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string).toISOString();

const RESTRICTION_COLUMNS = sql`
  r.id::text AS id, r.kind::text AS kind, r.scope, r.ends_at, r.lifted_at, r.created_at,
  r.member_message_key, d.category AS reason_category, r.paid_days_credited`;
const RESTRICTION_FROM = sql`
  account_restrictions r
  LEFT JOIN decision_reasons d ON d.domain = 'sanction' AND d.code = r.reason_code`;

const toRestriction = (row: Record<string, unknown>): RestrictionRow => ({
  ...(row as unknown as RestrictionRow),
  ends_at: iso(row.ends_at),
  lifted_at: iso(row.lifted_at),
  created_at: iso(row.created_at)!,
  paid_days_credited: Number(row.paid_days_credited),
});

export const standingTx = (tx: Tx, memberId: string): StandingTx => ({
  async status() {
    const [row] = await tx.execute<{ status: AccountStatus }>(
      sql`SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`,
    );
    return row?.status ?? null;
  },
  async liveRestrictions() {
    const rows = await tx.execute<Record<string, unknown>>(sql`
      SELECT ${RESTRICTION_COLUMNS} FROM ${RESTRICTION_FROM}
       WHERE r.user_id = ${memberId}::uuid AND r.lifted_at IS NULL AND r.starts_at <= now()
         AND (r.ends_at IS NULL OR r.ends_at > now())`);
    return rows.map(toRestriction);
  },
  async lastLifted() {
    const [row] = await tx.execute<Record<string, unknown>>(sql`
      SELECT ${RESTRICTION_COLUMNS} FROM ${RESTRICTION_FROM}
       WHERE r.user_id = ${memberId}::uuid AND r.lifted_at IS NOT NULL
       ORDER BY r.lifted_at DESC LIMIT 1`);
    return row ? toRestriction(row) : null;
  },
  async restriction(id) {
    const [row] = await tx.execute<Record<string, unknown>>(sql`
      SELECT ${RESTRICTION_COLUMNS} FROM ${RESTRICTION_FROM}
       WHERE r.id = ${id}::uuid AND r.user_id = ${memberId}::uuid`);
    return row ? toRestriction(row) : null;
  },
  async appealOf(restrictionId) {
    const [row] = await tx.execute<{ public_ref: string; status: AppealRow['status'] }>(sql`
      SELECT public_ref, status::text AS status FROM appeals
       WHERE restriction_id = ${restrictionId}::uuid AND user_id = ${memberId}::uuid`);
    return row ?? null;
  },
  async config(key) {
    const [row] = await tx.execute<{ value: unknown }>(
      sql`SELECT value FROM remote_config WHERE key = ${key}`,
    );
    return row?.value;
  },
  async insertAppeal(restrictionId, text, slaHours) {
    const [appeal] = await tx.execute<{
      id: string;
      public_ref: string;
      status: AppealRow['status'];
    }>(sql`
      INSERT INTO appeals (user_id, restriction_id, text)
      VALUES (${memberId}::uuid, ${restrictionId}::uuid, ${text})
      ON CONFLICT (restriction_id) DO NOTHING
      RETURNING id::text AS id, public_ref, status::text AS status`);
    if (!appeal) return null;
    const [opened] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country, sla_due_at)
      SELECT 'appeal', u.id, 'appeals', ${appeal.id}::uuid, u.country,
             now() + make_interval(hours => ${slaHours}::int)
        FROM users u WHERE u.id = ${memberId}::uuid
      ON CONFLICT (kind, source_table, source_id) DO NOTHING
      RETURNING id::text AS id`);
    if (opened) {
      await tx.execute(
        sql`UPDATE appeals SET case_id = ${opened.id}::uuid WHERE id = ${appeal.id}::uuid`,
      );
    }
    return { public_ref: appeal.public_ref, status: appeal.status };
  },
});

export const postgresStandingStore = (database: Database): StandingStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(standingTx(tx, memberId))),
});

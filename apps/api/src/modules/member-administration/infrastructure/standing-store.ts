import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { AccountStatus } from '../domain/standing';
import type {
  AgeCheckRow,
  AppealRow,
  RestrictionRow,
  StandingStore,
  StandingTx,
  WarningRow,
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

/** The member's `warn` actions with no later action reversing them (`reverses_action_id`). */
// P-1483 (TRX-1258; GAP-MOD09-103): and the reason's own warning text, beside its member text.
const WARNING_COLUMNS = sql`a.id::text AS id, a.created_at, d.member_message_key AS message_key,
  d.member_warning_key`;
const WARNING_FROM = sql`
  moderation_actions a
  LEFT JOIN decision_reasons d ON d.domain = 'sanction' AND d.code = a.reason_code`;
const WARNING_OF = (memberId: string) => sql`
  a.target_user_id = ${memberId}::uuid AND a.action = 'warn'
  AND NOT EXISTS (SELECT 1 FROM moderation_actions v WHERE v.reverses_action_id = a.id)`;

const toWarning = (row: Record<string, unknown>): WarningRow => ({
  id: row.id as string,
  created_at: iso(row.created_at)!,
  message_key: (row.message_key as string | null) ?? null,
  member_warning_key: (row.member_warning_key as string | null) ?? null,
});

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
  // MOD-09-API-05 (P-0502, TRX-291). `age_verification_requests` is read under its own-row policy
  // (migration 0178); `moderation_actions`, `appeals` and `appeal_evidence` name the member.
  async ageCheck() {
    const [row] = await tx.execute<Record<string, unknown>>(sql`
      SELECT status, due_at, submitted_at FROM age_verification_requests
       WHERE user_id = ${memberId}::uuid
       ORDER BY created_at DESC, id DESC LIMIT 1`);
    return row
      ? {
          status: row.status as AgeCheckRow['status'],
          due_at: iso(row.due_at),
          submitted_at: iso(row.submitted_at),
        }
      : null;
  },
  async warnings(since) {
    const rows = await tx.execute<Record<string, unknown>>(sql`
      SELECT ${WARNING_COLUMNS} FROM ${WARNING_FROM}
       WHERE ${WARNING_OF(memberId)} AND a.created_at >= ${since.toISOString()}::timestamptz
       ORDER BY a.created_at DESC, a.id DESC`);
    return rows.map(toWarning);
  },
  async warning(actionId) {
    const [row] = await tx.execute<Record<string, unknown>>(sql`
      SELECT ${WARNING_COLUMNS} FROM ${WARNING_FROM}
       WHERE ${WARNING_OF(memberId)} AND a.id = ${actionId}::uuid`);
    return row ? toWarning(row) : null;
  },
  async appealOfAction(actionId) {
    const [row] = await tx.execute<{ public_ref: string; status: AppealRow['status'] }>(sql`
      SELECT public_ref, status::text AS status FROM appeals
       WHERE moderation_action_id = ${actionId}::uuid AND user_id = ${memberId}::uuid`);
    return row ?? null;
  },
  async insertActionAppeal(actionId, text, slaHours) {
    const [appeal] = await tx.execute<{
      id: string;
      public_ref: string;
      status: AppealRow['status'];
    }>(sql`
      INSERT INTO appeals (user_id, moderation_action_id, text)
      VALUES (${memberId}::uuid, ${actionId}::uuid, ${text})
      ON CONFLICT (moderation_action_id) DO NOTHING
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
  async ownEvidence(mediaIds) {
    if (mediaIds.length === 0) return [];
    return [
      ...(await tx.execute<{ id: string; status: string }>(sql`
        SELECT id::text AS id, status::text AS status FROM media_assets
         WHERE id = ANY(${`{${mediaIds.join(',')}}`}::uuid[]) AND user_id = ${memberId}::uuid
           AND kind = 'evidence' AND deleted_at IS NULL`)),
    ];
  },
  async attachEvidence(publicRef, mediaIds) {
    if (mediaIds.length === 0) return;
    await tx.execute(sql`
      INSERT INTO appeal_evidence (appeal_id, media_id)
      SELECT p.id, m.id
        FROM appeals p, unnest(${`{${mediaIds.join(',')}}`}::uuid[]) AS m(id)
       WHERE p.public_ref = ${publicRef} AND p.user_id = ${memberId}::uuid`);
  },
});

export const postgresStandingStore = (database: Database): StandingStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(standingTx(tx, memberId))),
});

import {
  AdminAbuseRuleCreateSchema,
  AdminAbuseRulePatchSchema,
  type AbuseSurface,
} from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { bigint, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import {
  withAuditedAdminTx,
  type ApprovalExecutor,
  type ApprovalFields,
  type ApprovalRegistry,
} from '../../admin-access';
import type {
  RuleHitsPage,
  RuleHitsQuery,
  RuleListQuery,
  RulePage,
  RuleStore,
  RuleView,
} from '../application/ports';
import {
  patternProblem,
  RULE_CREATE,
  RULE_DISABLE,
  RULE_UPDATE,
  RULES_MANAGE,
  type FieldProblem,
} from '../domain/rules';

// A17 abuse rules in PostgreSQL (MOD-09-API-09, P-0498; rules 28–31; TRX-287). Reads use the plain
// admin pool; every change is an approval (`abuse_rule.create`, `.update`, `.disable`), so the
// only writes are the executors', inside the engine's audited transaction.

/** What an executor's check answers when it refuses. */
type ApprovalCheckRefusal = NonNullable<
  Awaited<ReturnType<NonNullable<ApprovalExecutor['check']>>>
>;

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The list view's keyset columns (migration 0107; no drizzle model of the view is needed). */
const view = pgTable('v_abuse_rules_admin', {
  id: uuid('id').notNull(),
  key: text('key').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  hits7d: integer('hits_7d').notNull(),
});

/** Hits page newest first; the identity id breaks ties (a bigint, so it travels as text). */
const hitsTable = pgTable('abuse_rule_hits', {
  id: bigint('id', { mode: 'bigint' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});
const hitList = defineKeysetList({
  list: 'admin.abuse_rule_hits',
  sorts: {
    'created_at:desc': { column: hitsTable.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: hitsTable.id,
  idKind: 'bigint',
});

const ruleList = defineKeysetList({
  list: 'admin.abuse_rules',
  sorts: {
    'key:asc': { column: view.key, kind: 'text', direction: 'asc' },
    'hits_7d:desc': { column: view.hits7d, kind: 'integer', direction: 'desc' },
    'updated_at:desc': { column: view.updatedAt, kind: 'timestamp', direction: 'desc' },
  },
  id: view.id,
});

type Row = {
  id: string;
  key: string;
  name: string;
  kind: RuleView['kind'];
  pattern: string | null;
  applies_to: RuleView['applies_to'];
  action: RuleView['action'];
  threshold: Record<string, unknown>;
  locales: RuleView['locales'];
  is_active: boolean;
  version: number;
  hits_7d: number;
  pending_approval_id: string | null;
  updated_by: string | null;
  updated_by_name: string | null;
  updated_at: string;
};

const COLUMNS = sql`v_abuse_rules_admin.id, v_abuse_rules_admin.key, v_abuse_rules_admin.name,
  v_abuse_rules_admin.kind::text AS kind, v_abuse_rules_admin.pattern,
  v_abuse_rules_admin.applies_to, v_abuse_rules_admin.action::text AS action,
  v_abuse_rules_admin.threshold, v_abuse_rules_admin.locales::text[] AS locales,
  v_abuse_rules_admin.is_active, v_abuse_rules_admin.version, v_abuse_rules_admin.hits_7d,
  pending.id AS pending_approval_id,
  COALESCE(last_change.requested_by, v_abuse_rules_admin.created_by) AS updated_by,
  editor.display_name AS updated_by_name,
  ${iso(sql`v_abuse_rules_admin.updated_at`)} AS updated_at`;

/** The pending change of each rule, and who asked for the last one that ran. */
const JOINS = sql`
  LEFT JOIN LATERAL (
    SELECT a.id FROM admin_approvals a
     WHERE a.target_type = 'abuse_rules' AND a.target_id = v_abuse_rules_admin.id::text
       AND a.status = 'pending'
     ORDER BY a.requested_at DESC LIMIT 1) pending ON true
  LEFT JOIN LATERAL (
    SELECT a.requested_by FROM admin_approvals a
     WHERE a.target_type = 'abuse_rules' AND a.target_id = v_abuse_rules_admin.id::text
       AND a.status = 'executed'
     ORDER BY a.decided_at DESC NULLS LAST LIMIT 1) last_change ON true
  LEFT JOIN admin_users editor
         ON editor.id = COALESCE(last_change.requested_by, v_abuse_rules_admin.created_by)`;

const toView = (row: Row): RuleView => ({
  id: row.id,
  key: row.key,
  name: row.name,
  kind: row.kind,
  pattern: row.pattern,
  applies_to: row.applies_to,
  action: row.action,
  threshold: row.threshold,
  locales: row.locales,
  is_active: row.is_active,
  version: row.version,
  hits_7d: row.hits_7d,
  pending_approval_id: row.pending_approval_id,
  updated_by:
    row.updated_by && row.updated_by_name
      ? { admin_id: row.updated_by, display_name: row.updated_by_name }
      : null,
  updated_at: row.updated_at,
});

const fieldRefusal = (problem: FieldProblem): ApprovalCheckRefusal => ({
  code: 'validation',
  details: { errors: [problem] },
});

/** The rule fields a change writes, as the contract has them. */
interface RuleFields extends ApprovalFields {
  name: string;
  kind: RuleView['kind'];
  pattern?: string | undefined;
  applies_to: AbuseSurface[];
  action: RuleView['action'];
  threshold?: Record<string, unknown> | undefined;
  locales: RuleView['locales'];
  is_active: boolean;
}

/**
 * Rule 29's total, checked when asked and again when approved (the 0098 trigger is the last
 * guard): an active `regex` rule may not take a surface past
 * `abuse_rules.max_active_regex_per_surface` active regex rules.
 */
const capProblem = async (
  tx: Tx,
  rule: Pick<RuleFields, 'kind' | 'is_active' | 'applies_to'>,
  ruleId: string | null,
): Promise<FieldProblem | null> => {
  if (rule.kind !== 'regex' || !rule.is_active) return null;
  const [row] = await tx.execute<{ cap: number | null; surface: string | null }>(sql`
    SELECT (SELECT (value #>> '{}')::int FROM remote_config
             WHERE key = 'abuse_rules.max_active_regex_per_surface') AS cap,
           (SELECT s FROM unnest(${`{${rule.applies_to.join(',')}}`}::text[]) s
             WHERE (SELECT count(*) FROM abuse_rules r
                     WHERE r.is_active AND r.kind = 'regex' AND s = ANY (r.applies_to)
                       AND (${ruleId}::uuid IS NULL OR r.id <> ${ruleId}::uuid))
                   >= (SELECT (value #>> '{}')::int FROM remote_config
                        WHERE key = 'abuse_rules.max_active_regex_per_surface')
             ORDER BY s LIMIT 1) AS surface`);
  if (row?.cap === null || row?.cap === undefined || !row.surface) return null;
  return {
    path: 'is_active',
    code: 'not_allowed',
    message: `${row.surface} already runs ${row.cap} active regex rules`,
  };
};

const changeProblem = async (
  tx: Tx,
  fields: RuleFields,
  ruleId: string | null,
): Promise<ApprovalCheckRefusal | null> => {
  const pattern = patternProblem(fields);
  if (pattern) return fieldRefusal(pattern);
  const cap = await capProblem(tx, fields, ruleId);
  return cap ? fieldRefusal(cap) : null;
};

const lockRule = async (tx: Tx, id: string | null) => {
  if (!id) return undefined;
  const [row] = await tx.execute<{ version: number; key: string }>(sql`
    SELECT version, key FROM abuse_rules WHERE id = ${id}::uuid FOR UPDATE`);
  return row;
};

const write = (fields: RuleFields) => ({
  name: fields.name,
  kind: fields.kind,
  pattern: fields.pattern ?? null,
  appliesTo: `{${fields.applies_to.join(',')}}`,
  action: fields.action,
  threshold: JSON.stringify(fields.threshold ?? {}),
  locales: `{${fields.locales.join(',')}}`,
  isActive: fields.is_active,
});

type CreateChange = RuleFields & { key: string };

/** Rule 28: a new rule, once a second admin approves it. */
export const ruleCreateExecutor: ApprovalExecutor<CreateChange> = {
  action: RULE_CREATE,
  permissionKey: RULES_MANAGE,
  targetType: 'abuse_rules',
  parse: (change) => {
    const parsed = AdminAbuseRuleCreateSchema.safeParse({
      reason: 'stored change',
      ...(change as object),
    });
    if (!parsed.success) return null;
    const { reason: _reason, ...fields } = parsed.data;
    return fields as CreateChange;
  },
  current: () => Promise.resolve({}),
  async check(tx, _targetId, change) {
    const [taken] = await tx.execute<{ id: string }>(sql`
      SELECT id FROM abuse_rules WHERE key = ${change.key}`);
    if (taken) return { code: 'duplicate', details: { detail: 'A rule with this key exists.' } };
    return changeProblem(tx, change, null);
  },
  async execute(tx, { change, requestedBy }) {
    const w = write(change);
    const [made] = await tx.execute<{ id: string }>(sql`
      INSERT INTO abuse_rules (key, name, kind, pattern, applies_to, action, threshold, locales,
                               is_active, created_by)
      VALUES (${change.key}, ${w.name}, ${w.kind}::rule_kind_t, ${w.pattern},
              ${w.appliesTo}::text[], ${w.action}::rule_action_t, ${w.threshold}::jsonb,
              ${w.locales}::app_locale[], ${w.isActive}, ${requestedBy}::uuid)
      RETURNING id::text AS id`);
    return {
      before: {},
      after: { id: made!.id, key: change.key, version: 1 },
      plain: ['id', 'key', 'version'],
    };
  },
};

type UpdateChange = RuleFields;

/**
 * Rule 28: a changed rule (`abuse_rule.update`) or a rule switched off (`abuse_rule.disable`).
 * `current` is the version, so an approval another change overtook is refused; executed, the
 * 0098 trigger bumps the version.
 */
const updateExecutor = (action: string): ApprovalExecutor<UpdateChange> => ({
  action,
  permissionKey: RULES_MANAGE,
  targetType: 'abuse_rules',
  parse: (change) => {
    const parsed = AdminAbuseRulePatchSchema.safeParse({
      reason: 'stored change',
      ...(change as object),
    });
    if (!parsed.success) return null;
    const { reason: _reason, ...fields } = parsed.data;
    return fields as UpdateChange;
  },
  async current(tx, id) {
    const row = await lockRule(tx, id);
    return row ? { version: row.version } : null;
  },
  async check(tx, id, change) {
    if (!(await lockRule(tx, id))) return { code: 'not_found' };
    return changeProblem(tx, change, id);
  },
  async execute(tx, { targetId, change }) {
    const before = await lockRule(tx, targetId);
    const w = write(change);
    const [after] = await tx.execute<{ version: number }>(sql`
      UPDATE abuse_rules
         SET name = ${w.name}, kind = ${w.kind}::rule_kind_t, pattern = ${w.pattern},
             applies_to = ${w.appliesTo}::text[], action = ${w.action}::rule_action_t,
             threshold = ${w.threshold}::jsonb, locales = ${w.locales}::app_locale[],
             is_active = ${w.isActive}, updated_at = now()
       WHERE id = ${targetId}::uuid
      RETURNING version`);
    return {
      before: { version: before?.version },
      after: { version: after?.version, is_active: change.is_active },
      plain: ['version', 'is_active'],
    };
  },
});

export const ruleUpdateExecutor = updateExecutor(RULE_UPDATE);
export const ruleDisableExecutor = updateExecutor(RULE_DISABLE);

/** Registers the three rule executors with the MOD-01 engine (start-up). */
export const registerRuleExecutors = (registry: ApprovalRegistry): void => {
  registry.register(ruleCreateExecutor);
  registry.register(ruleUpdateExecutor);
  registry.register(ruleDisableExecutor);
};

/** P-1007 (TRX-783): A17's rule-hits "top members"; the contract holds the list to 20 (`.max(20)`). */
export const RULE_HITS_SETTINGS = {
  'abuse_rules.hits_top_members': { fallback: 20, min: 1, max: 20 },
} as const;

export const postgresRuleStore = (
  database: Database,
  /** `abuse_rules.hits_top_members`, read per detail (P-1007); else 20. */
  topMembers: () => number = () => RULE_HITS_SETTINGS['abuse_rules.hits_top_members'].fallback,
): RuleStore => ({
  async recordTest(context, ruleId, counts) {
    await withAuditedAdminTx(database, context, (_tx, audit) =>
      audit({
        action: 'abuse_rule.test',
        targetType: 'abuse_rules',
        targetId: ruleId ?? undefined,
        after: counts,
        plain: ['sample_length', 'matched_rules'],
      }),
    );
  },

  async list(query: RuleListQuery): Promise<RulePage> {
    const page = ruleList.plan(query);
    const rows = await database.db.execute<Row & { cursor_key: string }>(sql`
      SELECT ${COLUMNS}, ${page.key} AS cursor_key
        FROM v_abuse_rules_admin ${JOINS}
       WHERE true
         ${query.kind ? sql`AND v_abuse_rules_admin.kind::text = ${query.kind}` : sql``}
         ${query.action ? sql`AND v_abuse_rules_admin.action::text = ${query.action}` : sql``}
         ${query.surface ? sql`AND ${query.surface} = ANY (v_abuse_rules_admin.applies_to)` : sql``}
         ${
           query.locale
             ? sql`AND (cardinality(v_abuse_rules_admin.locales) = 0
                    OR ${query.locale}::app_locale = ANY (v_abuse_rules_admin.locales))`
             : sql``
         }
         ${query.active === undefined ? sql`` : sql`AND v_abuse_rules_admin.is_active = ${query.active}`}
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)}
       LIMIT ${page.fetch}`);
    return page.toResponse([...rows], toView);
  },

  async one(id: string): Promise<RuleView> {
    const [row] = await database.db.execute<Row>(sql`
      SELECT ${COLUMNS} FROM v_abuse_rules_admin ${JOINS}
       WHERE v_abuse_rules_admin.id = ${id}::uuid`);
    if (!row) throw new ProblemError('not_found');
    return toView(row);
  },

  /** Rule 31: ids, enums and counts only; no hit holds text. */
  async hits(id: string, query: RuleHitsQuery): Promise<RuleHitsPage> {
    const [exists] = await database.db.execute<{ id: string }>(sql`
      SELECT id FROM abuse_rules WHERE id = ${id}::uuid`);
    if (!exists) throw new ProblemError('not_found');
    const since = sql`now() - make_interval(days => ${query.days})`;
    const page = hitList.plan({ ...query, sort: 'created_at:desc' });
    const items = await database.db.execute<{
      id: string;
      user_id: string | null;
      nickname: string | null;
      country: string | null;
      erased: boolean;
      surface: string;
      action_taken: RuleView['action'];
      subject_ref: string | null;
      created_at: string;
      cursor_key: string;
    }>(sql`
      SELECT abuse_rule_hits.id::text AS id, abuse_rule_hits.user_id, p.nickname,
             u.country::text AS country, COALESCE(u.deleted_at IS NOT NULL, false) AS erased,
             abuse_rule_hits.surface, abuse_rule_hits.action_taken::text AS action_taken,
             abuse_rule_hits.subject_ref, ${iso(sql`abuse_rule_hits.created_at`)} AS created_at,
             ${page.key} AS cursor_key
        FROM abuse_rule_hits
        LEFT JOIN users u ON u.id = abuse_rule_hits.user_id
        LEFT JOIN profiles p ON p.user_id = abuse_rule_hits.user_id
       WHERE abuse_rule_hits.rule_id = ${id}::uuid AND abuse_rule_hits.created_at > ${since}
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)}
       LIMIT ${page.fetch}`);
    const byDay = await database.db.execute<{ day: string; count: number }>(sql`
      SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
             count(*)::int AS count
        FROM abuse_rule_hits WHERE rule_id = ${id}::uuid AND created_at > ${since}
       GROUP BY 1 ORDER BY 1`);
    const bySurface = await database.db.execute<{ surface: string; count: number }>(sql`
      SELECT surface, count(*)::int AS count
        FROM abuse_rule_hits WHERE rule_id = ${id}::uuid AND created_at > ${since}
       GROUP BY 1 ORDER BY 2 DESC, 1`);
    const byAction = await database.db.execute<{ action: RuleView['action']; count: number }>(sql`
      SELECT action_taken::text AS action, count(*)::int AS count
        FROM abuse_rule_hits WHERE rule_id = ${id}::uuid AND created_at > ${since}
       GROUP BY 1 ORDER BY 2 DESC, 1`);
    const top = await database.db.execute<{
      user_id: string;
      nickname: string | null;
      country: string | null;
      erased: boolean;
      count: number;
    }>(sql`
      SELECT h.user_id, p.nickname, u.country::text AS country,
             COALESCE(u.deleted_at IS NOT NULL, false) AS erased, count(*)::int AS count
        FROM abuse_rule_hits h
        LEFT JOIN users u ON u.id = h.user_id
        LEFT JOIN profiles p ON p.user_id = h.user_id
       WHERE h.rule_id = ${id}::uuid AND h.created_at > ${since} AND h.user_id IS NOT NULL
       GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC, 1 LIMIT ${topMembers()}`);
    const member = (row: {
      user_id: string | null;
      nickname: string | null;
      country: string | null;
      erased: boolean;
    }) => ({
      user_id: row.user_id,
      nickname: row.nickname,
      country: row.country,
      erased: row.erased,
    });
    const listed = page.toResponse([...items], (row) => ({
      id: row.id,
      member: row.user_id ? member(row) : null,
      surface: row.surface,
      action_taken: row.action_taken,
      subject_ref: row.subject_ref,
      created_at: row.created_at,
    }));
    return {
      ...listed,
      summary: {
        by_day: [...byDay],
        by_surface: [...bySurface],
        by_action: [...byAction],
        top_members: top.map((row) => ({ member: member(row), count: row.count })),
      },
    };
  },
});

import type { Database, Tx } from '@1minitman/db';
import {
  CLOUDFLARE_IP_PREFIXES_TEXT,
  CLOUDFLARE_PUSHED_LISTS,
  cloudflareAcceptsCidr,
  IP_DENY_MAX_DAYS,
  pushedToCloudflare,
  type AdminIpRule,
  type AdminIpRulePage,
} from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { linkDetection, proposable, reopenDetection } from './detections';

// IP allow and deny rules (MOD-17-API-04, P-0773; TRX-548; MOD-17 plan §4.1, §4.3 rules 1–5 and
// 9; [ADM A32]; coordinator rulings of 21 Dec 2026). Three approval executors under
// `security.ip_lists`: create, update (expiry, label) and remove. Each checks its rules when asked
// and again when approved:
//   * rule 3: a deny rule expires in the future and no later than 90 days after its creation;
//   * a live rule, or a pending request, with the same network, list and scope is a 409 duplicate
//     (§9: two admins proposing the same block);
//   * rule 9: a change touching the `admin` or `all` scope that would leave no live super-admin
//     session able to pass MOD-01's IP check is refused (422, field code `self_lockout`) unless
//     `confirm_lockout` repeats the rule's canonical CIDR; it still needs approval.
// The rule is written when approved; the API enforces it at once (MOD-17-API-02). Nothing is sent
// to Cloudflare here: an approved change to a rule the edge holds (a deny rule of scope `all`) files
// an `ip_rules.sync` run in the same transaction, which the worker starts within seconds
// (MOD-17-WRK-01, P-1120; rules 2 and 4). Such a rule must be of a size Cloudflare's IP Access
// Rules take (coordinator ruling, 27 Dec 2026). The network and the label are personal data: they
// stay out of the audit rows' plain fields, so they show as `[masked]`.

export const IP_LISTS_PERMISSION = 'security.ip_lists';
export const IP_RULE_CREATE_ACTION = 'security.ip_rule.create';
export const IP_RULE_UPDATE_ACTION = 'security.ip_rule.update';
export const IP_RULE_REMOVE_ACTION = 'security.ip_rule.remove';
const TARGET = 'ip_access_rules';
/** The worker job that copies rules to Cloudflare (MOD-17-WRK-01, P-1120). */
export const IP_RULES_SYNC_JOB = 'ip_rules.sync';
/** The lists pushed to Cloudflare, for SQL (CLOUDFLARE_PUSHED_LISTS). */
const PUSHED = `{${Object.keys(CLOUDFLARE_PUSHED_LISTS).join(',')}}`;
/** The fields shown plain in the audit rows: never the network or the label. */
const PLAIN = ['list', 'scope', 'expires_at', 'state', 'removed_at'] as const;

type Row = Record<string, unknown>;
const rows = async (tx: Pick<Tx, 'execute'>, query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];
const iso = (v: unknown) =>
  v === null || v === undefined ? null : new Date(v as string).toISOString();

/**
 * Where a rule stands with Cloudflare (`sync_state`, GAP-MOD17-05; P-1120): a rule never pushed is
 * `api_only`; a live rule not yet confirmed there (no Cloudflare id, or changed since) and an ended
 * rule still there are `pending`, or `error` when the last attempt failed. The WAF page's drift
 * (network-waf) counts the same rules.
 */
export const SYNC_STATE = sql`CASE
  WHEN ip_access_rules.scope <> 'all' OR NOT (ip_access_rules.list::text = ANY(${PUSHED}::text[])) THEN 'api_only'
  WHEN ip_access_rules.removed_at IS NULL AND (ip_access_rules.expires_at IS NULL OR ip_access_rules.expires_at > now())
    THEN CASE WHEN ip_access_rules.sync_error IS NOT NULL THEN 'error'
              WHEN ip_access_rules.cf_rule_id IS NULL OR ip_access_rules.synced_at IS NULL THEN 'pending'
              ELSE 'in_sync' END
  WHEN ip_access_rules.cf_rule_id IS NULL THEN 'in_sync'
  WHEN ip_access_rules.sync_error IS NOT NULL THEN 'error'
  ELSE 'pending' END`;

const COLUMNS = sql`ip_access_rules.id::text AS id, ip_access_rules.cidr::text AS cidr, ip_access_rules.list::text AS list, ip_access_rules.scope, ip_access_rules.label,
  ip_access_rules.reason, ip_access_rules.expires_at, ip_access_rules.created_by::text AS created_by, ip_access_rules.created_at, ip_access_rules.removed_at,
  ip_access_rules.approval_id::text AS approval_id, ip_access_rules.detection_id::text AS detection_id, ip_access_rules.synced_at,
  ip_access_rules.sync_error, ${SYNC_STATE} AS sync_state,
  CASE WHEN ip_access_rules.removed_at IS NOT NULL THEN 'removed'
       WHEN ip_access_rules.expires_at IS NOT NULL AND ip_access_rules.expires_at <= now() THEN 'expired'
       ELSE 'live' END AS state`;

const toRule = (row: Row): AdminIpRule => ({
  id: row.id as string,
  cidr: row.cidr as string,
  list: row.list as AdminIpRule['list'],
  scope: row.scope as AdminIpRule['scope'],
  label: (row.label as string | null) ?? null,
  reason: row.reason as string,
  expires_at: iso(row.expires_at),
  state: row.state as AdminIpRule['state'],
  created_by: (row.created_by as string | null) ?? null,
  created_at: iso(row.created_at)!,
  removed_at: iso(row.removed_at),
  approval_id: (row.approval_id as string | null) ?? null,
  detection_id: (row.detection_id as string | null) ?? null,
  synced_at: iso(row.synced_at),
  sync_error: (row.sync_error as string | null) ?? null,
  sync_state: row.sync_state as AdminIpRule['sync_state'],
});

// ---- reads ---------------------------------------------------------------------------------------

const table = pgTable('ip_access_rules', {
  id: uuid('id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});
export const ipRuleList = defineKeysetList({
  list: 'admin.network.ip_rules',
  sorts: { 'created_at:desc': { column: table.createdAt, kind: 'timestamp', direction: 'desc' } },
  id: table.id,
});

export interface IpRuleListQuery {
  list?: 'allow' | 'deny' | undefined;
  scope?: 'admin' | 'api' | 'webhooks' | 'all' | undefined;
  state?: 'live' | 'expired' | 'removed' | undefined;
  contains?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

export interface IpRuleReads {
  list(query: IpRuleListQuery): Promise<AdminIpRulePage>;
  get(id: string): Promise<AdminIpRule | null>;
  /** The canonical form of `cidr`, or null when PostgreSQL does not read it as a network. */
  canonical(cidr: string): Promise<string | null>;
}

export const createIpRuleReads = (database: Database): IpRuleReads => ({
  async list({ list, scope, state, contains, limit, cursor }) {
    const page = ipRuleList.plan({ limit, sort: 'created_at:desc', ...(cursor ? { cursor } : {}) });
    const filters: SQL[] = [sql`true`];
    if (list) filters.push(sql`ip_access_rules.list = ${list}::list_kind_t`);
    if (scope) filters.push(sql`ip_access_rules.scope = ${scope}`);
    if (state === 'removed') filters.push(sql`ip_access_rules.removed_at IS NOT NULL`);
    if (state === 'expired') {
      filters.push(
        sql`ip_access_rules.removed_at IS NULL AND ip_access_rules.expires_at IS NOT NULL AND ip_access_rules.expires_at <= now()`,
      );
    }
    if (state === 'live') {
      filters.push(
        sql`ip_access_rules.removed_at IS NULL AND (ip_access_rules.expires_at IS NULL OR ip_access_rules.expires_at > now())`,
      );
    }
    // Already parsed: the route takes `contains` as an IPv4 or IPv6 address (the list query's
    // schema), so it reaches the cast only in a form `inet` takes.
    if (contains) filters.push(sql`ip_access_rules.cidr >>= ${contains}::inet`);
    if (page.where) filters.push(page.where);
    const found = await rows(
      database.db,
      sql`SELECT ${COLUMNS}, ${page.key} AS cursor_key FROM ip_access_rules
           WHERE ${sql.join(filters, sql` AND `)}
           ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
    );
    return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toRule);
  },
  async get(id) {
    const [row] = await rows(
      database.db,
      sql`SELECT ${COLUMNS} FROM ip_access_rules WHERE ip_access_rules.id = ${id}::uuid`,
    );
    return row ? toRule(row) : null;
  },
  async canonical(cidr) {
    try {
      const [row] = await rows(database.db, sql`SELECT ${cidr}::cidr::text AS cidr`);
      return (row?.cidr as string | undefined) ?? null;
    } catch {
      return null;
    }
  },
});

// ---- the checks --------------------------------------------------------------------------------

type Refusal = {
  code: 'duplicate' | 'illegal_state' | 'validation';
  details: Record<string, unknown>;
};
const field = (path: string, code: string, message: string): Refusal => ({
  code: 'validation',
  details: { errors: [{ path, code, message }] },
});

/** Rule 3 for a deny rule (`createdAt` null: a new rule, created now). */
const expiryRefusal = async (
  tx: Tx,
  list: string,
  expiresAt: string | null,
  createdAt: string | null,
): Promise<Refusal | null> => {
  if (expiresAt === null) {
    return list === 'deny'
      ? field('expires_at', 'required', 'A deny rule needs an expiry (rule 3)')
      : null;
  }
  const [row] = await rows(
    tx,
    sql`SELECT ${expiresAt}::timestamptz > now() AS future,
               ${expiresAt}::timestamptz <= COALESCE(${createdAt}::timestamptz, now())
                 + make_interval(days => ${IP_DENY_MAX_DAYS}) AS within`,
  );
  if (!row!.future) return field('expires_at', 'out_of_range', 'The expiry must be in the future');
  if (list === 'deny' && !row!.within) {
    return field(
      'expires_at',
      'out_of_range',
      `A deny rule expires within ${IP_DENY_MAX_DAYS} days of its creation (rule 3)`,
    );
  }
  return null;
};

/**
 * A live rule or a pending create request with the same network, list and scope. `self` is the
 * asking request's own target id: at approval its row is still pending and is not a duplicate.
 */
const duplicate = async (
  tx: Tx,
  cidr: string,
  list: string,
  scope: string,
  self: string | null,
) => {
  const [row] = await rows(
    tx,
    sql`SELECT EXISTS (
          SELECT 1 FROM ip_access_rules r
           WHERE r.cidr = ${cidr}::cidr AND r.list = ${list}::list_kind_t AND r.scope = ${scope}
             AND r.removed_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > now())
        ) OR EXISTS (
          SELECT 1 FROM admin_approvals a
           WHERE a.action = ${IP_RULE_CREATE_ACTION} AND a.status = 'pending' AND a.expires_at > now()
             AND (${self}::text IS NULL OR a.target_id IS DISTINCT FROM ${self}::text)
             AND (a.payload -> 'after' ->> 'cidr')::cidr = ${cidr}::cidr
             AND a.payload -> 'after' ->> 'list' = ${list}
             AND a.payload -> 'after' ->> 'scope' = ${scope}
        ) AS taken`,
  );
  return row!.taken === true;
};

interface WouldBe {
  /** A rule the change leaves out (updated or removed). */
  excludeId: string | null;
  /** The rule the change puts in, when live after it and in `admin` or `all`. */
  add: { cidr: string; list: string } | null;
}

/**
 * Rule 9: whether, after the change, no live super-admin session's address passes MOD-01's IP
 * check (scopes `admin` and `all`: a deny containing it refuses; with any allow live, it must be
 * inside one). False when no super admin has a live session: there is no one to lock out.
 */
export const locksOutSuperAdmins = async (tx: Tx, change: WouldBe): Promise<boolean> => {
  const [row] = await rows(
    tx,
    sql`WITH rules AS (
          SELECT cidr, list FROM ip_access_rules
           WHERE removed_at IS NULL AND scope IN ('admin', 'all')
             AND (expires_at IS NULL OR expires_at > now())
             AND (${change.excludeId}::uuid IS NULL OR id <> ${change.excludeId}::uuid)
          UNION ALL
          SELECT ${change.add?.cidr ?? null}::cidr, ${change.add?.list ?? null}::list_kind_t
           WHERE ${change.add !== null}
        ),
        sessions AS (
          SELECT DISTINCT s.ip FROM admin_sessions s
            JOIN admin_users u ON u.id = s.admin_id AND u.status = 'active'
            JOIN admin_user_roles g ON g.admin_id = u.id AND g.scope_kind = 'global'
                                   AND g.revoked_at IS NULL
                                   AND (g.expires_at IS NULL OR g.expires_at > now())
            JOIN admin_roles r ON r.id = g.role_id AND r.key = 'super_admin'
           WHERE s.revoked_at IS NULL AND s.expires_at > now()
             AND (s.idle_expires_at IS NULL OR s.idle_expires_at > now()) AND s.ip IS NOT NULL
        )
        SELECT (SELECT count(*) FROM sessions)::int AS sessions,
               (SELECT count(*) FROM sessions x
                 WHERE NOT EXISTS (SELECT 1 FROM rules WHERE list = 'deny' AND cidr >>= x.ip)
                   AND (NOT EXISTS (SELECT 1 FROM rules WHERE list = 'allow')
                        OR EXISTS (SELECT 1 FROM rules WHERE list = 'allow' AND cidr >>= x.ip))
               )::int AS passing`,
  );
  return Number(row!.sessions) > 0 && Number(row!.passing) === 0;
};

const lockoutRefusal = async (
  tx: Tx,
  scope: string,
  change: WouldBe,
  cidr: string,
  confirm: string | undefined,
): Promise<Refusal | null> => {
  if (scope !== 'admin' && scope !== 'all') return null;
  if (!(await locksOutSuperAdmins(tx, change))) return null;
  if (confirm !== undefined && confirm === cidr) return null;
  return field(
    'confirm_lockout',
    'self_lockout',
    'This change would leave no live super-admin session able to reach the console; type the network again to confirm',
  );
};

/**
 * A rule Cloudflare will hold must be of a size its IP Access Rules take (coordinator ruling, 27 Dec
 * 2026; CLOUDFLARE_IP_PREFIXES): refused when asked, and again when approved.
 */
const prefixRefusal = (c: { cidr: string; list: string; scope: string }): Refusal | null =>
  pushedToCloudflare(c.list, c.scope) && !cloudflareAcceptsCidr(c.cidr)
    ? field(
        'cidr',
        'not_allowed',
        `A ${c.list} rule of scope all goes to Cloudflare, which takes only these sizes: ${CLOUDFLARE_IP_PREFIXES_TEXT}`,
      )
    : null;

/**
 * Rules 2 and 4 (P-1120): an approved change to a rule Cloudflare holds files an `ip_rules.sync`
 * run in the approval's transaction. One waiting run per job (0020's partial unique index): when one
 * is already waiting nothing is filed, as that run reads the rules when it starts.
 */
const fileSyncRun = async (
  tx: Tx,
  rule: { list: string; scope: string },
  requestedBy: string,
): Promise<void> => {
  if (!pushedToCloudflare(rule.list, rule.scope)) return;
  await tx.execute(sql`
    INSERT INTO job_run_requests (job_name, kind, requested_by)
    VALUES (${IP_RULES_SYNC_JOB}, 'run', ${requestedBy}::uuid)
    ON CONFLICT DO NOTHING`);
};

const throwRefusal = (refusal: Refusal | null) => {
  if (refusal) throw new ProblemError(refusal.code, refusal.details as ProblemDetails);
};

// ---- create ------------------------------------------------------------------------------------

const createChange = z
  .object({
    cidr: z.string(),
    list: z.enum(['allow', 'deny']),
    scope: z.enum(['admin', 'api', 'webhooks', 'all']),
    label: z.string().nullable(),
    reason: z.string(),
    expires_at: z.string().nullable(),
    detection_id: z.string().nullable(),
    confirm_lockout: z.string().optional(),
  })
  .strict();
export type IpRuleCreateChange = z.infer<typeof createChange>;

/**
 * P-0781: a response to a detection needs a detection that may take one (open, or its last
 * response dead, or linked to this request), naming this very IP prefix.
 */
const detectionRefusal = async (
  tx: Tx,
  self: string | null,
  c: IpRuleCreateChange,
): Promise<Refusal | null> => {
  if (c.detection_id === null) return null;
  const subject = await proposable(tx, c.detection_id, {
    action: IP_RULE_CREATE_ACTION,
    targetId: self,
  });
  if (!subject) {
    return {
      code: 'illegal_state',
      details: { detail: 'This detection already has a response, or is dismissed.' },
    };
  }
  if (subject.subjectKind !== 'ip_prefix') {
    return field('type', 'not_allowed', 'An IP rule answers only a detection of an IP prefix');
  }
  const [same] = await rows(
    tx,
    sql`SELECT ${subject.subjectValue}::cidr = ${c.cidr}::cidr AS same`,
  );
  return same?.same === true
    ? null
    : field('cidr', 'not_allowed', 'The rule must cover the detection\u2019s prefix');
};

const createRefusal = async (
  tx: Tx,
  self: string | null,
  c: IpRuleCreateChange,
): Promise<Refusal | null> =>
  (await detectionRefusal(tx, self, c)) ??
  prefixRefusal(c) ??
  (await expiryRefusal(tx, c.list, c.expires_at, null)) ??
  ((await duplicate(tx, c.cidr, c.list, c.scope, self))
    ? {
        code: 'duplicate',
        details: { detail: 'A live rule or a pending request has this network, list and scope.' },
      }
    : null) ??
  (await lockoutRefusal(
    tx,
    c.scope,
    { excludeId: null, add: { cidr: c.cidr, list: c.list } },
    c.cidr,
    c.confirm_lockout,
  ));

export const createIpRuleCreateExecutor = (): ApprovalExecutor<IpRuleCreateChange> => ({
  action: IP_RULE_CREATE_ACTION,
  permissionKey: IP_LISTS_PERMISSION,
  targetType: TARGET,
  parse: (value) => createChange.safeParse(value).data ?? null,
  // The target id is the new rule's id, chosen by the request; nothing exists until approval.
  current: async () => ({}),
  async check(tx, targetId, change) {
    // At approval the request's own row is still pending: its target id keeps it out of the
    // duplicate check.
    return createRefusal(tx, targetId, change);
  },
  maskFor: (reader) =>
    reader.has(IP_LISTS_PERMISSION) ? [] : ['cidr', 'label', 'confirm_lockout'],
  // P-0781 (rule 7): a response links its detection when asked, and a rejected or cancelled one
  // reopens it. Expiry is not a close (the engine runs no hook): reads show it as dead instead.
  async afterRequest(tx, { approvalId, change, requestedBy, audit }) {
    if (change.detection_id === null) return;
    await linkDetection(tx, {
      detectionId: change.detection_id,
      approvalId,
      requestedBy,
      response: change.list === 'deny' ? 'block_ip' : 'allow_list',
      audit,
    });
  },
  onClosed: (tx, { approvalId }) => reopenDetection(tx, approvalId),
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    if (!targetId) throw new Error('an IP rule request needs its rule id');
    throwRefusal(await createRefusal(tx, targetId, change));
    const [made] = await rows(
      tx,
      sql`INSERT INTO ip_access_rules (id, cidr, list, scope, label, reason, expires_at, created_by,
                                       approval_id, detection_id)
          VALUES (${targetId}::uuid, ${change.cidr}::cidr, ${change.list}::list_kind_t, ${change.scope}, ${change.label},
                  ${change.reason}, ${change.expires_at}::timestamptz, ${requestedBy}::uuid,
                  ${approvalId}::uuid, ${change.detection_id}::uuid)
          RETURNING id::text AS id`,
    );
    await fileSyncRun(tx, change, requestedBy);
    return {
      before: null,
      after: {
        cidr: change.cidr,
        label: change.label,
        list: change.list,
        scope: change.scope,
        expires_at: change.expires_at,
        state: 'live',
      },
      plain: PLAIN,
      createdId: made!.id as string,
    };
  },
});

// ---- update and remove -------------------------------------------------------------------------

interface LockedRule {
  cidr: string;
  list: string;
  scope: string;
  label: string | null;
  expires_at: string | null;
  created_at: string;
  removed_at: string | null;
}
const lockRule = async (tx: Tx, id: string): Promise<LockedRule | null> => {
  const [row] = await rows(
    tx,
    sql`SELECT cidr::text AS cidr, list::text AS list, scope, label, expires_at::text AS expires_at,
               created_at::text AS created_at, removed_at::text AS removed_at
          FROM ip_access_rules WHERE id = ${id}::uuid FOR UPDATE`,
  );
  return (row as unknown as LockedRule | undefined) ?? null;
};

const updateChange = z
  .object({
    expires_at: z.string().optional(),
    label: z.string().optional(),
    confirm_lockout: z.string().optional(),
  })
  .strict();
export type IpRuleUpdateChange = z.infer<typeof updateChange>;

const updateRefusal = async (
  tx: Tx,
  id: string,
  rule: LockedRule | null,
  c: IpRuleUpdateChange,
): Promise<Refusal | null> => {
  if (!rule) return { code: 'illegal_state', details: { detail: 'There is no such rule.' } };
  if (rule.removed_at !== null) {
    return { code: 'illegal_state', details: { detail: 'This rule is removed.' } };
  }
  if (c.expires_at === undefined) return null;
  return (
    (await expiryRefusal(tx, rule.list, c.expires_at, rule.created_at)) ??
    (await lockoutRefusal(
      tx,
      rule.scope,
      { excludeId: id, add: { cidr: rule.cidr, list: rule.list } },
      rule.cidr,
      c.confirm_lockout,
    ))
  );
};

export const createIpRuleUpdateExecutor = (): ApprovalExecutor<IpRuleUpdateChange> => ({
  action: IP_RULE_UPDATE_ACTION,
  permissionKey: IP_LISTS_PERMISSION,
  targetType: TARGET,
  parse: (value) => updateChange.safeParse(value).data ?? null,
  async current(tx, targetId) {
    if (!targetId) return null;
    const rule = await lockRule(tx, targetId);
    return rule ? { expires_at: rule.expires_at, label: rule.label } : null;
  },
  async check(tx, targetId, change) {
    if (!targetId) return { code: 'not_found' };
    return updateRefusal(tx, targetId, await lockRule(tx, targetId), change);
  },
  maskFor: (reader) => (reader.has(IP_LISTS_PERMISSION) ? [] : ['label', 'confirm_lockout']),
  async execute(tx, { targetId, change, requestedBy }) {
    if (!targetId) throw new Error('an IP rule update needs its rule');
    const rule = await lockRule(tx, targetId);
    throwRefusal(await updateRefusal(tx, targetId, rule, change));
    await tx.execute(sql`
      UPDATE ip_access_rules
         SET expires_at = COALESCE(${change.expires_at ?? null}::timestamptz, expires_at),
             label = COALESCE(${change.label ?? null}, label),
             synced_at = NULL
       WHERE id = ${targetId}::uuid`);
    await fileSyncRun(tx, rule!, requestedBy);
    return {
      before: {
        expires_at: rule!.expires_at,
        label: rule!.label,
        list: rule!.list,
        scope: rule!.scope,
      },
      after: {
        expires_at: change.expires_at ?? rule!.expires_at,
        label: change.label ?? rule!.label,
        list: rule!.list,
        scope: rule!.scope,
      },
      plain: PLAIN,
    };
  },
});

const removeChange = z
  .object({ remove: z.literal(true), confirm_lockout: z.string().optional() })
  .strict();
export type IpRuleRemoveChange = z.infer<typeof removeChange>;

const removeRefusal = async (
  tx: Tx,
  id: string,
  rule: LockedRule | null,
  c: IpRuleRemoveChange,
): Promise<Refusal | null> => {
  if (!rule) return { code: 'illegal_state', details: { detail: 'There is no such rule.' } };
  if (rule.removed_at !== null) {
    return { code: 'illegal_state', details: { detail: 'This rule is already removed.' } };
  }
  // Removing an allow rule can lock out; removing a deny rule never does.
  return lockoutRefusal(tx, rule.scope, { excludeId: id, add: null }, rule.cidr, c.confirm_lockout);
};

export const createIpRuleRemoveExecutor = (): ApprovalExecutor<IpRuleRemoveChange> => ({
  action: IP_RULE_REMOVE_ACTION,
  permissionKey: IP_LISTS_PERMISSION,
  targetType: TARGET,
  parse: (value) => removeChange.safeParse(value).data ?? null,
  async current(tx, targetId) {
    if (!targetId) return null;
    const rule = await lockRule(tx, targetId);
    return rule ? { removed_at: rule.removed_at } : null;
  },
  async check(tx, targetId, change) {
    if (!targetId) return { code: 'not_found' };
    return removeRefusal(tx, targetId, await lockRule(tx, targetId), change);
  },
  maskFor: (reader) => (reader.has(IP_LISTS_PERMISSION) ? [] : ['confirm_lockout']),
  async execute(tx, { targetId, change, requestedBy }) {
    if (!targetId) throw new Error('an IP rule removal needs its rule');
    const rule = await lockRule(tx, targetId);
    throwRefusal(await removeRefusal(tx, targetId, rule, change));
    const [done] = await rows(
      tx,
      sql`UPDATE ip_access_rules SET removed_at = now(), synced_at = NULL
           WHERE id = ${targetId}::uuid RETURNING removed_at`,
    );
    await fileSyncRun(tx, rule!, requestedBy);
    return {
      before: { state: 'live', list: rule!.list, scope: rule!.scope },
      after: {
        state: 'removed',
        removed_at: iso(done!.removed_at),
        list: rule!.list,
        scope: rule!.scope,
      },
      plain: PLAIN,
    };
  },
});

/** Registers the three executors with the MOD-01 engine; called once at start-up. */
export const registerIpRuleExecutors = (registry: ApprovalRegistry): void => {
  registry.register(createIpRuleCreateExecutor());
  registry.register(createIpRuleUpdateExecutor());
  registry.register(createIpRuleRemoveExecutor());
};

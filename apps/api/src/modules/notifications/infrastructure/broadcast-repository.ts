import {
  BROADCAST_CHANNELS,
  type BroadcastAudience,
  type BroadcastContent,
  type BroadcastEstimate,
  type ProblemCode,
} from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import {
  broadcastProblem,
  decodeBroadcastCursor,
  encodeBroadcastCursor,
  isCancellable,
  type BroadcastSource,
  type CategoryFacts,
  type TemplateFacts,
} from '../domain/broadcasts';

// The admin broadcast reads and the writes that need no approval (MOD-11-API-05a; [ADM A26];
// rules 15–17; GAP-MOD11-27 to -35). Each write is one audited transaction on the row it holds
// locked. Scheduling is the approval executor's (broadcast-executors.ts); the fan-out is
// MOD-11-API-05b.
//
// A request that expires or fails to be decided leaves the row `pending_approval` with no live
// approval: such a row reads and behaves as a draft (its effective status), and the next write
// stores it so. Nothing is written for it on a read.

type Row = Record<string, unknown>;
export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type Result<T> = { ok: true; value: T } | Refusal;
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: null;
  has_more: boolean;
}

/** A broadcast holds no personal data (its table comment: "PII: none"); every field is plain. */
export const BROADCAST_PLAIN = [
  'name',
  'category_key',
  'channels',
  'audience',
  'template_code',
  'content',
  'deep_link',
  'scheduled_for',
  'status',
  'approval_id',
  'estimate',
  'cancelled_at',
] as const;

/** The approval a `pending_approval` row waits on is still open: pending in time, or failed. */
export const LIVE_APPROVAL = sql`EXISTS (
  SELECT 1 FROM admin_approvals a
   WHERE a.id = b.approval_id
     AND (a.status = 'failed' OR (a.status = 'pending' AND a.expires_at > now())))`;
const LAPSED = sql`(b.status = 'pending_approval' AND NOT ${LIVE_APPROVAL})`;

export const BROADCAST_COLUMNS = sql`b.id, b.name, b.category_key, b.channels::text[] AS channels,
  b.audience, b.template_code, b.content, b.deep_link, b.scheduled_for,
  CASE WHEN ${LAPSED} THEN 'draft' ELSE b.status END AS status,
  CASE WHEN ${LAPSED} THEN NULL ELSE b.approval_id END AS approval_id,
  b.estimate, b.stats, b.created_by, b.created_at, b.updated_at, b.sent_at, b.cancelled_at,
  ((extract(epoch from b.updated_at) * 1000000)::bigint)::text AS version_token`;

const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

export const broadcastOut = (row: Row): Row => ({
  ...row,
  template_code: row.template_code ?? null,
  content: row.content ?? null,
  deep_link: row.deep_link ?? null,
  approval_id: row.approval_id ?? null,
  estimate: row.estimate ?? null,
  created_by: row.created_by ?? null,
  scheduled_for: iso(row.scheduled_for),
  created_at: iso(row.created_at),
  updated_at: iso(row.updated_at),
  sent_at: iso(row.sent_at),
  cancelled_at: iso(row.cancelled_at),
});

/** Ends a write transaction with a refusal; nothing is written or audited. */
class Stop extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
const stop = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Stop({ ok: false, code, ...(details ? { details } : {}) });
};
export const fieldErrors = (path: string, message: string) => ({
  errors: [{ path, code: 'invalid_format', message }],
});
const fieldStop = (path: string, message: string): never =>
  stop('validation', fieldErrors(path, message));

export const rows = async (tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
const channelArray = (channels: readonly string[]) =>
  sql`${`{${channels.join(',')}}`}::notif_channel_t[]`;

/** The row as it is now, locked; its status and approval are the effective ones. */
export const lockBroadcast = async (tx: Tx, id: string): Promise<Row | null> => {
  const [row] = await rows(
    tx,
    sql`SELECT ${BROADCAST_COLUMNS} FROM broadcast_campaigns b WHERE b.id = ${id} FOR UPDATE OF b`,
  );
  return row ? broadcastOut(row) : null;
};

/** What rule 17 needs to know about the draft's category and template. */
export const sourceFacts = async (
  tx: Tx,
  categoryKey: string,
  templateCode: string | null,
): Promise<{ category: CategoryFacts | null; template: TemplateFacts | null }> => {
  const [category] = await rows(
    tx,
    sql`SELECT key, is_transactional FROM notification_categories WHERE key = ${categoryKey}`,
  );
  const [template] =
    templateCode === null
      ? []
      : await rows(
          tx,
          sql`SELECT category_key, channels::text[] AS channels, is_active
                FROM notification_templates WHERE code = ${templateCode}`,
        );
  return {
    category: (category as CategoryFacts | undefined) ?? null,
    template: (template as TemplateFacts | undefined) ?? null,
  };
};

/** Rule 17 and the source rule on `draft`, against the catalogue; a field problem or null. */
export const checkSource = async (tx: Tx, draft: BroadcastSource) => {
  const { category, template } = await sourceFacts(tx, draft.category_key, draft.template_code);
  return broadcastProblem(draft, category, template);
};

const audited = <T>(
  database: Database,
  context: AuditContext,
  fn: Parameters<typeof withAuditedAdminTx<T>>[2],
) =>
  withAuditedAdminTx(database, context, fn)
    .then((value): Result<T> => ({ ok: true, value }))
    .catch((error: unknown) => {
      if (error instanceof Stop) return error.refusal;
      throw error;
    });

const pick = (row: Row, fields: readonly string[]) =>
  Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));

/** Each value of `list` as a text, safely: `ANY(SELECT jsonb_array_elements_text(…))`. */
const anyOf = (list: readonly (string | number)[]) =>
  sql`ANY (SELECT jsonb_array_elements_text(${JSON.stringify(list.map(String))}::jsonb))`;

/** GAP-MOD11-27: every key narrows; `{}` is every member (rule 16 then keeps the active ones). */
const audienceWhere = (audience: BroadcastAudience): SQL => {
  const where: SQL[] = [sql`true`];
  if (audience.countries) where.push(sql`u.country::text = ${anyOf(audience.countries)}`);
  if (audience.city_ids) {
    where.push(sql`EXISTS (SELECT 1 FROM profiles p
                            WHERE p.user_id = u.id AND p.city_id::text = ${anyOf(audience.city_ids)})`);
  }
  if (audience.roles) where.push(sql`u.role::text = ${anyOf(audience.roles)}`);
  if (audience.plans) where.push(sql`u.plan::text = ${anyOf(audience.plans)}`);
  if (audience.locales) where.push(sql`u.locale::text = ${anyOf(audience.locales)}`);
  if (audience.active_within_days !== undefined) {
    where.push(
      sql`u.last_active_at >= now() - make_interval(days => ${audience.active_within_days})`,
    );
  }
  return sql.join(where, sql` AND `);
};

const MAX_PER_DAY_KEY = 'notifications.broadcast_max_per_day';

/**
 * Rule 16 (GAP-MOD11-31, -35; coordinator 10 Dec 2026), counted for the estimate. A member is
 * reached on a channel when they are `active`; for a marketing category, their latest `marketing`
 * consent is a grant; they had fewer than `notifications.broadcast_max_per_day` broadcasts in the
 * last 24 hours; the category is on for the channel (their switch, or the category's default);
 * and the channel can reach them (an active push token; a verified, unsuppressed e-mail, where a
 * transactional category still reaches an `unsubscribe_marketing` address, rule 13). Each member
 * left out is counted under the first reason that applies, in that order.
 */
export const estimateReach = async (
  tx: Tx,
  draft: { audience: BroadcastAudience; category_key: string; channels: readonly string[] },
  now: Date,
): Promise<BroadcastEstimate | null> => {
  const [cfg] = await rows(
    tx,
    sql`SELECT (value #>> '{}')::int AS cap FROM remote_config WHERE key = ${MAX_PER_DAY_KEY}`,
  );
  const [category] = await rows(
    tx,
    sql`SELECT is_transactional, is_marketing, default_push, default_email
          FROM notification_categories WHERE key = ${draft.category_key}`,
  );
  if (!cfg || cfg.cap === null || !category) return null;
  const pref = (channel: string, fallback: boolean) =>
    sql`coalesce((SELECT np.enabled FROM notification_preferences np
                   WHERE np.user_id = u.id AND np.category_key = ${draft.category_key}
                     AND np.channel = ${channel}::notif_channel_t), ${fallback})`;
  const consent = category.is_marketing
    ? sql`coalesce((SELECT c.action = 'granted' FROM consent_records c
                     WHERE c.user_id = u.id AND c.kind = 'marketing'
                     ORDER BY c.created_at DESC, c.id DESC LIMIT 1), false)`
    : sql`true`;
  const suppressedReasons = category.is_transactional
    ? sql`AND s.reason <> 'unsubscribe_marketing'`
    : sql``;
  const chosen = new Set(draft.channels);
  const reached = (channel: string, ok: SQL) => (chosen.has(channel) ? ok : sql`false`);
  const found = await rows(
    tx,
    sql`WITH m AS (
          SELECT u.locale::text AS locale,
                 u.status = 'active' AS active,
                 ${consent} AS consent_ok,
                 (SELECT count(DISTINCT n.broadcast_id) FROM notifications n
                   WHERE n.user_id = u.id AND n.broadcast_id IS NOT NULL
                     AND n.created_at > now() - interval '24 hours') < ${cfg.cap as number} AS cap_ok,
                 ${pref('push', category.default_push as boolean)} AS push_on,
                 EXISTS (SELECT 1 FROM push_tokens t
                          WHERE t.user_id = u.id AND t.is_active AND t.invalidated_at IS NULL
                            AND t.os_permission <> 'denied') AS push_reach,
                 ${pref('email', category.default_email as boolean)} AS email_on,
                 u.email_verified_at IS NOT NULL AS email_reach,
                 EXISTS (SELECT 1 FROM email_suppressions s
                          WHERE s.email = u.email ${suppressedReasons}) AS email_suppressed,
                 ${pref('in_app', true)} AS in_app_on
            FROM users u
           WHERE ${audienceWhere(draft.audience)}
        ), b AS (
          SELECT *, active AND consent_ok AND cap_ok AS base FROM m
        ), r AS (
          SELECT *,
                 base AND push_on AND push_reach AS push_ok,
                 base AND email_on AND email_reach AND NOT email_suppressed AS email_ok,
                 base AND in_app_on AS in_app_ok
            FROM b
        )
        SELECT locale,
               count(*) FILTER (WHERE NOT active)::int AS not_active,
               count(*) FILTER (WHERE active AND NOT consent_ok)::int AS no_marketing_consent,
               count(*) FILTER (WHERE active AND consent_ok AND NOT cap_ok)::int AS daily_cap,
               count(*) FILTER (WHERE base AND NOT push_on)::int AS push_opted_out,
               count(*) FILTER (WHERE base AND NOT email_on)::int AS email_opted_out,
               count(*) FILTER (WHERE base AND NOT in_app_on)::int AS in_app_opted_out,
               count(*) FILTER (WHERE base AND push_on AND NOT push_reach)::int AS push_unreachable,
               count(*) FILTER (WHERE base AND email_on AND NOT email_reach)::int AS email_unreachable,
               0 AS in_app_unreachable,
               count(*) FILTER (WHERE base AND email_on AND email_reach AND email_suppressed)::int
                 AS suppressed,
               count(*) FILTER (WHERE push_ok)::int AS push,
               count(*) FILTER (WHERE email_ok)::int AS email,
               count(*) FILTER (WHERE in_app_ok)::int AS in_app,
               count(*) FILTER (WHERE ${reached('push', sql`push_ok`)}
                                   OR ${reached('email', sql`email_ok`)}
                                   OR ${reached('in_app', sql`in_app_ok`)})::int AS members
          FROM r GROUP BY locale ORDER BY locale`,
  );
  const sum = (field: string) => found.reduce((total, row) => total + Number(row[field]), 0);
  const perChannel = (suffix: string) =>
    Object.fromEntries(
      BROADCAST_CHANNELS.map((channel) => [
        channel,
        chosen.has(channel) ? sum(`${channel}${suffix}`) : 0,
      ]),
    ) as { push: number; email: number; in_app: number };
  const recipients = Object.fromEntries(
    BROADCAST_CHANNELS.map((channel) => [
      channel,
      chosen.has(channel)
        ? Object.fromEntries(
            found
              .filter((row) => Number(row[channel]) > 0)
              .map((row) => [row.locale as string, Number(row[channel])]),
          )
        : {},
    ]),
  ) as BroadcastEstimate['recipients'];
  return {
    computed_at: now.toISOString(),
    members: sum('members'),
    recipients,
    excluded: {
      not_active: sum('not_active'),
      opted_out: perChannel('_opted_out'),
      unreachable: perChannel('_unreachable'),
      no_marketing_consent: sum('no_marketing_consent'),
      suppressed: chosen.has('email') ? sum('suppressed') : 0,
      daily_cap: sum('daily_cap'),
    },
  };
};

export interface BroadcastCreate {
  name: string;
  category_key: string;
  channels: string[];
  audience: BroadcastAudience;
  template_code: string | null;
  content: BroadcastContent | null;
  deep_link: string | null;
  scheduled_for: string | null;
}
export type BroadcastChanges = Partial<BroadcastCreate>;

/** What a cancel ended, so the route can withdraw the requester's own approval request. */
export interface Cancelled {
  broadcast: Row;
  /** The approval the broadcast was waiting on, while it was still open. */
  approval: { id: string; requestedBy: string } | null;
}

export interface BroadcastRepository {
  list(query: {
    status?: string | undefined;
    limit: number;
    cursor?: string | undefined;
  }): Promise<Page<Row>>;
  get(id: string): Promise<Row | null>;
  create(context: AuditContext, createdBy: string, values: BroadcastCreate): Promise<Result<Row>>;
  /** Only a draft; the change clears the estimate. */
  /** At `version` (the ETag), or 412 `precondition_failed`. */
  update(
    context: AuditContext,
    id: string,
    version: string,
    changes: BroadcastChanges,
  ): Promise<Result<Row>>;
  /** Only a draft; stores the estimate on it. */
  estimate(context: AuditContext, id: string): Promise<Result<Row>>;
  cancel(context: AuditContext, id: string): Promise<Result<Cancelled>>;
}

const FIELDS = [
  'name',
  'category_key',
  'channels',
  'audience',
  'template_code',
  'content',
  'deep_link',
  'scheduled_for',
] as const;

const setField = (field: (typeof FIELDS)[number], value: unknown): SQL => {
  if (field === 'channels') return sql`channels = ${channelArray(value as string[])}`;
  if (field === 'audience') return sql`audience = ${jsonb(value)}`;
  if (field === 'content') return sql`content = ${value === null ? null : jsonb(value)}`;
  if (field === 'scheduled_for') return sql`scheduled_for = ${value as string | null}::timestamptz`;
  return sql`${sql.identifier(field)} = ${value as string | null}`;
};

export const createBroadcastRepository = (
  database: Database,
  now: () => Date = () => new Date(),
): BroadcastRepository => {
  const one = async (tx: Tx | Database['db'], id: string) => {
    const [row] = await rows(
      tx,
      sql`SELECT ${BROADCAST_COLUMNS} FROM broadcast_campaigns b WHERE b.id = ${id}`,
    );
    return row ? broadcastOut(row) : null;
  };

  /** The row locked, a draft (effectively), or the transaction stops. */
  const lockDraft = async (tx: Tx, id: string, version?: string) => {
    const row = await lockBroadcast(tx, id);
    if (!row) return stop('not_found');
    // The row's `updated_at` in microseconds is its version (1MM-STD-16 §5): a lost update is 412.
    if (version !== undefined && row.version_token !== version) {
      return stop('precondition_failed', { detail: 'The broadcast changed since it was read.' });
    }
    if (row.status !== 'draft') {
      return stop('illegal_state', {
        detail: `The broadcast is ${String(row.status)}; only a draft changes.`,
      });
    }
    return row;
  };

  return {
    async list({ status, limit, cursor }) {
      const before = cursor ? decodeBroadcastCursor(cursor) : null;
      const where: SQL[] = [sql`true`];
      if (before) where.push(sql`b.id < ${before}::uuid`);
      if (status) {
        where.push(sql`(CASE WHEN ${LAPSED} THEN 'draft' ELSE b.status END) = ${status}`);
      }
      const found = await rows(
        database.db,
        sql`SELECT ${BROADCAST_COLUMNS} FROM broadcast_campaigns b
             WHERE ${sql.join(where, sql` AND `)}
             ORDER BY b.id DESC LIMIT ${limit + 1}`,
      );
      const items = found
        .slice(0, limit)
        .map(broadcastOut)
        .map(({ version_token: _token, ...item }) => item);
      const hasMore = found.length > limit;
      return {
        items,
        next_cursor: hasMore ? encodeBroadcastCursor(items.at(-1)!.id as string) : null,
        prev_cursor: null,
        has_more: hasMore,
      };
    },

    get: (id) => one(database.db, id),

    create: (context, createdBy, values) =>
      audited(database, context, async (tx, audit) => {
        const problem = await checkSource(tx, values);
        if (problem) fieldStop(problem.path, problem.message);
        const [inserted] = await rows(
          tx,
          sql`INSERT INTO broadcast_campaigns
                (name, category_key, channels, audience, template_code, content, deep_link,
                 scheduled_for, created_by)
              VALUES (${values.name}, ${values.category_key}, ${channelArray(values.channels)},
                      ${jsonb(values.audience)}, ${values.template_code},
                      ${values.content === null ? null : jsonb(values.content)}, ${values.deep_link},
                      ${values.scheduled_for}::timestamptz, ${createdBy})
              RETURNING id`,
        );
        const created = (await one(tx, inserted!.id as string))!;
        await audit({
          action: 'broadcast.create',
          targetType: 'broadcast_campaigns',
          targetId: created.id as string,
          before: null,
          after: pick(created, BROADCAST_PLAIN),
          plain: BROADCAST_PLAIN,
        });
        return created;
      }),

    update: (context, id, version, changes) =>
      audited(database, context, async (tx, audit) => {
        const locked = await lockDraft(tx, id, version);
        const fields = FIELDS.filter((field) => changes[field] !== undefined);
        if (fields.length === 0) fieldStop('', 'Nothing to change');
        const next = { ...locked, ...changes } as unknown as BroadcastSource;
        const problem = await checkSource(tx, next);
        if (problem) fieldStop(problem.path, problem.message);
        await tx.execute(sql`
          UPDATE broadcast_campaigns
             SET ${sql.join(
               fields.map((field) => setField(field, changes[field])),
               sql`, `,
             )},
                 estimate = NULL, status = 'draft', approval_id = NULL, updated_at = now()
           WHERE id = ${id}`);
        const changed = (await one(tx, id))!;
        const touched = [...fields, 'estimate'];
        await audit({
          action: 'broadcast.update',
          targetType: 'broadcast_campaigns',
          targetId: id,
          before: pick(locked, touched),
          after: pick(changed, touched),
          plain: BROADCAST_PLAIN,
        });
        return changed;
      }),

    estimate: (context, id) =>
      audited(database, context, async (tx, audit) => {
        const locked = await lockDraft(tx, id);
        const estimate = await estimateReach(
          tx,
          locked as unknown as {
            audience: BroadcastAudience;
            category_key: string;
            channels: string[];
          },
          now(),
        );
        // The cap or the category is missing from the seeded data: a deployment fault.
        if (!estimate) return stop('dependency_unavailable');
        await tx.execute(sql`
          UPDATE broadcast_campaigns
             SET estimate = ${jsonb(estimate)}, status = 'draft', approval_id = NULL,
                 updated_at = now()
           WHERE id = ${id}`);
        const changed = (await one(tx, id))!;
        await audit({
          action: 'broadcast.update',
          targetType: 'broadcast_campaigns',
          targetId: id,
          before: pick(locked, ['estimate']),
          after: pick(changed, ['estimate']),
          plain: BROADCAST_PLAIN,
        });
        return changed;
      }),

    cancel: (context, id) =>
      audited(database, context, async (tx, audit) => {
        const locked = await lockBroadcast(tx, id);
        if (!locked) return stop('not_found');
        const status = locked.status as string;
        if (!isCancellable(status)) {
          return stop('illegal_state', { detail: `The broadcast is ${status} already.` });
        }
        const [approval] = locked.approval_id
          ? await rows(
              tx,
              sql`SELECT id, requested_by AS "requestedBy" FROM admin_approvals
                   WHERE id = ${locked.approval_id as string} AND status = 'pending'
                     AND expires_at > now()`,
            )
          : [];
        await tx.execute(sql`
          UPDATE broadcast_campaigns
             SET status = 'cancelled', cancelled_at = now(), updated_at = now()
           WHERE id = ${id}`);
        const changed = (await one(tx, id))!;
        await audit({
          action: 'broadcast.cancel',
          targetType: 'broadcast_campaigns',
          targetId: id,
          before: pick(locked, ['status', 'cancelled_at']),
          after: pick(changed, ['status', 'cancelled_at']),
          plain: BROADCAST_PLAIN,
        });
        return {
          broadcast: changed,
          approval: approval
            ? { id: approval.id as string, requestedBy: approval.requestedBy as string }
            : null,
        };
      }),
  };
};

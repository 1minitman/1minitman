import {
  maskEmail,
  maskPhone,
  NOTIFICATION_LOG_DAYS,
  NOTIFICATION_LOG_DEFAULT_HOURS,
  type ProblemCode,
} from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { emailSuppressions, notifications, trustedContactMessages } from '@1minitman/db/schema';
import { and, eq, gte, lt, sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList, type ListPage } from '../../../platform/pagination';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';

// The A26 logs (MOD-11-API-06; [ADM A26], rule 20; TRX-165). Notifications show their parameters
// by name only (GAP-MOD11-22); a suppressed address leaves only masked, and the row's `id` only
// inside a cursor (GAP-MOD11-23, GAP-MOD11-26); a trusted contact's number only masked
// (GAP-MOD11-25). Nothing here writes but the removal of a suppression, which is audited.

const HOUR = 3_600_000;

interface ListQuery {
  limit: number;
  cursor?: string;
  sort: string;
}
interface Window {
  from?: string;
  to?: string;
}

export interface NotificationLogQuery extends ListQuery, Window {
  template_code?: string;
  channel?: string;
  status?: string;
  provider?: string;
  user_id?: string;
}
export interface TrustedMessageQuery extends ListQuery, Window {
  kind?: string;
  direction?: string;
  status?: string;
  user_id?: string;
}
export interface SuppressionQuery extends ListQuery {
  reason?: string;
}

export interface Suppression {
  email_masked: string;
  reason: string;
  created_at: string;
}

export type Removal =
  | { ok: true; value: Suppression }
  | { ok: false; code: ProblemCode; details?: Record<string, unknown> };

/** Ends the removal with a refusal: nothing is written or audited. */
class Stop extends Error {
  constructor(readonly refusal: Extract<Removal, { ok: false }>) {
    super(refusal.code);
  }
}

const iso = (value: Date | string | null): string | null =>
  value === null
    ? null
    : value instanceof Date
      ? value.toISOString()
      : new Date(value).toISOString();

const fieldError = (path: string, message: string) =>
  new ProblemError('validation', { errors: [{ path, code: 'invalid_format', message }] });

/**
 * Rule 20: `to` defaults to now and `from` to 24 hours before it; `from` may not be more than 90
 * days back, nor at or after `to`.
 */
export const logWindow = (query: Window, now: Date): { from: Date; to: Date } => {
  const to = query.to ? new Date(query.to) : now;
  const from = query.from
    ? new Date(query.from)
    : new Date(to.getTime() - NOTIFICATION_LOG_DEFAULT_HOURS * HOUR);
  if (from.getTime() < now.getTime() - NOTIFICATION_LOG_DAYS * 24 * HOUR) {
    throw fieldError('from', `The logs go back ${NOTIFICATION_LOG_DAYS} days`);
  }
  if (from.getTime() >= to.getTime()) throw fieldError('from', 'from must be before to');
  return { from, to };
};

const notificationLog = defineKeysetList({
  list: 'admin.notification_logs',
  sorts: {
    'created_at:desc': { column: notifications.createdAt, kind: 'timestamp', direction: 'desc' },
    'created_at:asc': { column: notifications.createdAt, kind: 'timestamp', direction: 'asc' },
  },
  id: notifications.id,
});

const suppressionList = defineKeysetList({
  list: 'admin.email_suppressions',
  sorts: {
    'created_at:desc': {
      column: emailSuppressions.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: emailSuppressions.id,
});

const trustedList = defineKeysetList({
  list: 'admin.trusted_contact_messages',
  sorts: {
    'created_at:desc': {
      column: trustedContactMessages.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
    'created_at:asc': {
      column: trustedContactMessages.createdAt,
      kind: 'timestamp',
      direction: 'asc',
    },
  },
  id: trustedContactMessages.id,
});

const present = (conditions: (SQL | undefined)[]) =>
  and(...conditions.filter((c): c is SQL => c !== undefined));

export interface DeliveryLogs {
  notifications(query: NotificationLogQuery): Promise<ListPage & { items: unknown[] }>;
  suppressions(query: SuppressionQuery): Promise<ListPage & { items: Suppression[] }>;
  findSuppression(email: string): Promise<Suppression | null>;
  removeSuppression(context: AuditContext, email: string): Promise<Removal>;
  trustedContactMessages(query: TrustedMessageQuery): Promise<ListPage & { items: unknown[] }>;
}

const shown = (row: { email: string; reason: string; createdAt: Date | string }): Suppression => ({
  email_masked: maskEmail(row.email),
  reason: row.reason,
  created_at: iso(row.createdAt)!,
});

export const createDeliveryLogs = ({
  database,
  now = () => new Date(),
}: {
  database: Database;
  now?: () => Date;
}): DeliveryLogs => ({
  async notifications(query) {
    const { from, to } = logWindow(query, now());
    const page = notificationLog.plan(query);
    const rows = await database.db
      .select({
        id: notifications.id,
        createdAt: notifications.createdAt,
        userId: notifications.userId,
        recipientKind: notifications.recipientKind,
        templateCode: notifications.templateCode,
        broadcastId: notifications.broadcastId,
        channel: notifications.channel,
        locale: notifications.locale,
        status: notifications.status,
        scheduledFor: notifications.scheduledFor,
        sentAt: notifications.sentAt,
        provider: notifications.provider,
        attempts: notifications.attempts,
        error: notifications.error,
        paramKeys: sql<string[]>`CASE WHEN jsonb_typeof(${notifications.params}) = 'object'
          THEN ARRAY(SELECT jsonb_object_keys(${notifications.params}) ORDER BY 1)
          ELSE '{}'::text[] END`,
        cursor_key: page.key,
      })
      .from(notifications)
      .where(
        present([
          page.where,
          gte(notifications.createdAt, from),
          lt(notifications.createdAt, to),
          query.template_code ? eq(notifications.templateCode, query.template_code) : undefined,
          query.channel ? sql`${notifications.channel} = ${query.channel}` : undefined,
          query.status ? sql`${notifications.status} = ${query.status}` : undefined,
          query.provider ? eq(notifications.provider, query.provider) : undefined,
          query.user_id ? eq(notifications.userId, query.user_id) : undefined,
        ]),
      )
      .orderBy(...page.orderBy)
      .limit(page.fetch);
    return page.toResponse(rows, (row) => ({
      id: row.id,
      created_at: iso(row.createdAt),
      user_id: row.userId,
      recipient_kind: row.recipientKind,
      template_code: row.templateCode,
      broadcast_id: row.broadcastId,
      channel: row.channel,
      locale: row.locale,
      status: row.status,
      scheduled_for: iso(row.scheduledFor),
      sent_at: iso(row.sentAt),
      provider: row.provider,
      attempts: row.attempts,
      error: row.error,
      param_keys: row.paramKeys,
    }));
  },

  async suppressions(query) {
    const page = suppressionList.plan(query);
    const rows = await database.db
      .select({
        id: emailSuppressions.id,
        email: emailSuppressions.email,
        reason: emailSuppressions.reason,
        createdAt: emailSuppressions.createdAt,
        cursor_key: page.key,
      })
      .from(emailSuppressions)
      .where(
        present([
          page.where,
          query.reason ? sql`${emailSuppressions.reason} = ${query.reason}` : undefined,
        ]),
      )
      .orderBy(...page.orderBy)
      .limit(page.fetch);
    // The id pages the list (inside the cursor) and is never an item's field (GAP-MOD11-26).
    return page.toResponse(rows, shown);
  },

  async findSuppression(email) {
    const [row] = await database.db
      .select({
        email: emailSuppressions.email,
        reason: emailSuppressions.reason,
        createdAt: emailSuppressions.createdAt,
      })
      .from(emailSuppressions)
      .where(eq(emailSuppressions.email, email));
    return row ? shown(row) : null;
  },

  async removeSuppression(context, email) {
    const removal = withAuditedAdminTx(database, context, async (tx, audit): Promise<Removal> => {
      const [row] = await tx
        .select({
          email: emailSuppressions.email,
          reason: emailSuppressions.reason,
          createdAt: emailSuppressions.createdAt,
        })
        .from(emailSuppressions)
        .where(eq(emailSuppressions.email, email))
        .for('update');
      if (!row) throw new Stop({ ok: false, code: 'not_found' });
      // The member's own choice; only the member changes it (GAP-MOD11-24).
      if (row.reason === 'unsubscribe_marketing') {
        throw new Stop({
          ok: false,
          code: 'illegal_state',
          details: { detail: 'The member unsubscribed; only the member can change that.' },
        });
      }
      await tx.delete(emailSuppressions).where(eq(emailSuppressions.email, email));
      const value = shown(row);
      // No target id: the only key is the address, and the hidden id is never shown.
      await audit({
        action: 'email_suppression.remove',
        targetType: 'email_suppressions',
        before: { email_masked: value.email_masked, reason: row.reason },
        after: null,
        plain: ['email_masked', 'reason'],
      });
      return { ok: true, value };
    });
    return removal.catch((error: unknown) => {
      if (error instanceof Stop) return error.refusal;
      throw error;
    });
  },

  async trustedContactMessages(query) {
    const { from, to } = logWindow(query, now());
    const page = trustedList.plan(query);
    const contact = sql`(SELECT tc FROM trusted_contacts tc
                          WHERE tc.id = ${trustedContactMessages.trustedContactId})`;
    const rows = await database.db
      .select({
        id: trustedContactMessages.id,
        createdAt: trustedContactMessages.createdAt,
        userId: sql<string>`(${contact}).user_id`,
        phone: sql<string>`(${contact}).phone::text`,
        // The longest dial code the number starts with: the country is data, not guessed.
        dialCode: sql<string | null>`(SELECT c.dial_code FROM countries c
          WHERE (${contact}).phone::text LIKE c.dial_code || '%'
          ORDER BY length(c.dial_code) DESC LIMIT 1)`,
        kind: trustedContactMessages.kind,
        direction: trustedContactMessages.direction,
        channel: trustedContactMessages.channel,
        status: trustedContactMessages.status,
        provider: trustedContactMessages.provider,
        cursor_key: page.key,
      })
      .from(trustedContactMessages)
      .where(
        present([
          page.where,
          gte(trustedContactMessages.createdAt, from),
          lt(trustedContactMessages.createdAt, to),
          query.kind ? eq(trustedContactMessages.kind, query.kind) : undefined,
          query.direction ? eq(trustedContactMessages.direction, query.direction) : undefined,
          query.status ? sql`${trustedContactMessages.status} = ${query.status}` : undefined,
          query.user_id
            ? sql`${trustedContactMessages.trustedContactId} IN
                    (SELECT id FROM trusted_contacts WHERE user_id = ${query.user_id})`
            : undefined,
        ]),
      )
      .orderBy(...page.orderBy)
      .limit(page.fetch);
    return page.toResponse(rows, (row) => ({
      id: row.id,
      created_at: iso(row.createdAt),
      user_id: row.userId,
      contact_masked: maskPhone(row.phone, row.dialCode),
      kind: row.kind,
      direction: row.direction,
      channel: row.channel,
      status: row.status,
      provider: row.provider,
    }));
  },
});

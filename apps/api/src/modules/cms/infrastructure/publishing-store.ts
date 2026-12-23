import type { CmsExportContentType } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { isoInstant } from './cms-store';

// The admin side of MOD-15-API-07 (P-0856; TRX-630; GAP-MOD15-02, GAP-MOD15-07): a preview link's
// item check, life and audit row, and the `site.publish` runs list. Runs on the admin API's login.

/** The tables without a locale column: any locale previews them. */
const UNLOCALISED: ReadonlySet<CmsExportContentType> = new Set(['careers_jobs', 'press_items']);

/** `cms.preview_link_days` when it is not set or not a whole number of at least 1 (0152). */
export const PREVIEW_LINK_DAYS_DEFAULT = 7;

export interface PreviewLinkInput {
  entityType: CmsExportContentType;
  id: string;
  locale: string;
}

export interface PublishRunRow {
  id: string;
  entity_type: string;
  entity_id: string;
  version: number;
  status: string;
  trigger: string;
  steps: unknown[];
  error: string | null;
  started_by: string | null;
  queued_at: string;
  started_at: string;
  finished_at: string | null;
}

export interface PublishRunQuery {
  limit: number;
  status?: string;
  /** The last row of the previous page: its queue time and id. */
  after?: { queuedAt: string; id: string };
}

export interface PublishingStore {
  /**
   * Checks the item (it exists in that locale, is not archived, and a story's consent stands),
   * reads the link's life and writes the audit row; the expiry in unix seconds, or null for no
   * such item.
   */
  createPreviewLink(
    context: AuditContext,
    input: PreviewLinkInput,
    nowSeconds: number,
  ): Promise<number | null>;
  /**
   * One page of runs, newest queued first, and one row more when there is a next page; each with
   * its queue time at full precision for the cursor (#562: a millisecond cursor skips rows).
   */
  listRuns(query: PublishRunQuery): Promise<(PublishRunRow & { cursorAt: string })[]>;
}

export const postgresPublishingStore = (database: Database): PublishingStore => ({
  async createPreviewLink(context, input, nowSeconds) {
    const localeMatches = UNLOCALISED.has(input.entityType)
      ? sql`true`
      : sql`x.locale::text = ${input.locale}`;
    const consentStands = input.entityType === 'stories' ? sql`x.withdrawn_at IS NULL` : sql`true`;
    // Read before the audited transaction, which must write its row: no item, no link, no row.
    const [found] = (await database.db.execute(sql`
      SELECT x.id::text AS id FROM ${sql.identifier(input.entityType)} x
       WHERE x.id = ${input.id}::uuid AND x.status <> 'archived'
         AND ${localeMatches} AND ${consentStands}
    `)) as unknown as { id: string }[];
    if (!found) return null;
    return withAuditedAdminTx(database, context, async (tx, audit) => {
      const [config] = (await tx.execute(sql`
        SELECT config_int('cms.preview_link_days', ${PREVIEW_LINK_DAYS_DEFAULT}) AS days
      `)) as unknown as { days: number | null }[];
      const days = Number(config?.days);
      const life = Number.isInteger(days) && days >= 1 ? days : PREVIEW_LINK_DAYS_DEFAULT;
      const expiresAt = nowSeconds + life * 86_400;
      await audit({
        action: 'cms.preview_link.create',
        targetType: input.entityType,
        targetId: input.id,
        after: { locale: input.locale, expires_at: new Date(expiresAt * 1000).toISOString() },
        plain: ['locale', 'expires_at'],
      });
      return expiresAt;
    });
  },

  async listRuns(query) {
    const status = query.status ? sql`AND r.status = ${query.status}` : sql``;
    const after = query.after
      ? sql`AND (r.queued_at, r.id) < (${query.after.queuedAt}::timestamptz, ${query.after.id}::uuid)`
      : sql``;
    const rows = (await database.db.execute(sql`
      SELECT r.id::text AS id, r.entity_type, r.entity_id, r.version, r.status, r.trigger, r.steps,
             r.error, r.started_by::text AS started_by, r.queued_at, r.started_at, r.finished_at,
             r.queued_at::text AS cursor_at
        FROM cms_publish_runs r
       WHERE true ${status} ${after}
       ORDER BY r.queued_at DESC, r.id DESC
       LIMIT ${query.limit + 1}
    `)) as unknown as (Omit<PublishRunRow, 'queued_at' | 'started_at' | 'finished_at'> & {
      cursor_at: string;
      queued_at: unknown;
      started_at: unknown;
      finished_at: unknown;
    })[];
    return rows.map(({ cursor_at, ...r }) => ({
      ...r,
      cursorAt: cursor_at,
      version: Number(r.version),
      queued_at: isoInstant(r.queued_at),
      started_at: isoInstant(r.started_at),
      finished_at: r.finished_at === null ? null : isoInstant(r.finished_at),
    }));
  },
});

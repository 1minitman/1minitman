import type { CmsExportContentType } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The website's content reads (MOD-15-API-07, P-0856; TRX-630) through the member and public API
// login, which has no right on the CMS tables (0155): only the two definers of migration 0253,
// which return live snapshots (the export) or one item's working copy (a preview), public fields
// only. The routes check the build token or the preview token before they call these.

export interface ExportItem {
  entity_type: string;
  entity_id: string;
  revision: number | null;
  data: Record<string, unknown>;
}

export interface PreviewItem {
  entity_type: CmsExportContentType;
  status: string;
  data: Record<string, unknown>;
}

export interface PublicContentStore {
  /** Every live item of `locale`, in the definer's stable order. */
  exportFor(locale: string): Promise<ExportItem[]>;
  /** One item's working copy; null for an archived, withdrawn, other-locale or unknown item. */
  preview(
    entityType: CmsExportContentType,
    id: string,
    locale: string,
  ): Promise<PreviewItem | null>;
}

export const postgresPublicContentStore = (database: Database): PublicContentStore => ({
  async exportFor(locale) {
    const rows = (await database.db.execute(sql`
      SELECT entity_type, entity_id, revision, data FROM content_live_export(${locale})
    `)) as unknown as ExportItem[];
    return rows.map((r) => ({
      entity_type: r.entity_type,
      entity_id: r.entity_id,
      revision: r.revision === null ? null : Number(r.revision),
      data: r.data,
    }));
  },
  async preview(entityType, id, locale) {
    const [row] = (await database.db.execute(sql`
      SELECT content_preview(${entityType}, ${id}::uuid, ${locale}) AS p
    `)) as unknown as { p: PreviewItem | null }[];
    return row?.p ?? null;
  },
});

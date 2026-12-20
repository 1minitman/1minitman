import { AdminWaitlistFiltersSchema } from '@1minitman/contracts';
import { WAITLIST_IDENTIFIER_COLUMN, waitlistEntriesWhere, type Database } from '@1minitman/db';
import type { FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { csvField, guardCell } from './audit-file';

// The A29 waitlist export (MOD-15-API-08b, P-0645; TRX-428; [ADM A29]; api-coordinator 16 Dec
// 2026), built after a second admin approved it. An address is opened only for an entry that
// opted in to marketing and is confirmed, invited or notified: the waitlist collects no consent
// for any other use. Every other entry is a row without an address, so the counts reconcile.

export const WAITLIST_MODULE = 'A29';
export const WAITLIST_KIND = 'waitlist';
export const WAITLIST_EXPORT_BATCH = 500;
const WITH_ADDRESS = new Set(['confirmed', 'invited', 'notified']);

export const WAITLIST_EXPORT_COLUMNS = [
  'entry_id',
  'email',
  'marketing_opt_in',
  'status',
  'city',
  'country',
  'campaign_code',
  'src',
  'created_at',
  'confirmed_at',
  'invited_at',
  'notified_at',
] as const;

export type WaitlistExportRow = {
  id: string;
  identifier_enc: Uint8Array | null;
  marketing_opt_in: boolean;
  status: string;
  city: string | null;
  country: string;
  campaign_code: string | null;
  src: string | null;
  created_at: string;
  confirmed_at: string | null;
  invited_at: string | null;
  notified_at: string | null;
};

/** The claim's filters as the API stored them, or null for a corrupt row (refused). */
export const waitlistFiltersOf = (filters: Record<string, unknown>) =>
  AdminWaitlistFiltersSchema.strict().safeParse(filters).data ?? null;

/** Whether the row's address may be opened (coordinator's rule). */
export const addressAllowed = (row: Pick<WaitlistExportRow, 'marketing_opt_in' | 'status'>) =>
  row.marketing_opt_in && WITH_ADDRESS.has(row.status);

const iso = (value: string | null) => (value === null ? '' : new Date(value).toISOString());

/** The file: a header, then one line per entry in id order; its text and row count. */
export const writeWaitlistCsv = async (
  database: Database,
  cipher: FieldCipher,
  filters: NonNullable<ReturnType<typeof waitlistFiltersOf>>,
  write: (chunk: string) => Promise<void> | void,
  batch = WAITLIST_EXPORT_BATCH,
): Promise<number> => {
  await write(`${WAITLIST_EXPORT_COLUMNS.join(',')}\r\n`);
  let after: string | null = null;
  let count = 0;
  for (;;) {
    const rows: WaitlistExportRow[] = [
      ...(await database.db.execute<WaitlistExportRow>(sql`
        SELECT e.id::text AS id, e.identifier_enc, e.marketing_opt_in, e.status,
               coalesce(c.name, e.city_text) AS city, e.country::text AS country,
               e.campaign_code, e.src, e.created_at::text AS created_at,
               e.confirmed_at::text AS confirmed_at, e.invited_at::text AS invited_at,
               e.notified_at::text AS notified_at
          FROM waitlist_entries e LEFT JOIN cities c ON c.id = e.city_id
         WHERE ${waitlistEntriesWhere(filters)}
           ${after === null ? sql`` : sql`AND e.id > ${after}::uuid`}
         ORDER BY e.id LIMIT ${batch}`)),
    ];
    if (rows.length === 0) return count;
    for (const row of rows) {
      const email =
        addressAllowed(row) && row.identifier_enc
          ? new TextDecoder().decode(
              await cipher.decrypt(WAITLIST_IDENTIFIER_COLUMN, row.id, row.identifier_enc),
            )
          : '';
      const cells = [
        row.id,
        email,
        String(row.marketing_opt_in),
        row.status,
        row.city ?? '',
        row.country,
        row.campaign_code ?? '',
        row.src ?? '',
        iso(row.created_at),
        iso(row.confirmed_at),
        iso(row.invited_at),
        iso(row.notified_at),
      ];
      await write(`${cells.map((cell) => csvField(guardCell(cell))).join(',')}\r\n`);
      count += 1;
    }
    after = rows.at(-1)!.id;
  }
};

export const waitlistExportKey = (exportId: string) => `waitlist/${exportId}.csv`;

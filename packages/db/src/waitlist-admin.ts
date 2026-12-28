import { sql, type SQL } from 'drizzle-orm';

// The A29 waitlist filters as SQL over `waitlist_entries e` (MOD-15-API-08b, P-0645): the list
// on the admin API and the export the worker builds select the same entries.

export interface WaitlistEntryFilters {
  city_id?: number | undefined;
  country?: string | undefined;
  status?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  /** P-1178: `true` only entries that left the list, `false` only those still on it. */
  unsubscribed?: 'true' | 'false' | undefined;
}

export const waitlistEntriesWhere = (filters: WaitlistEntryFilters): SQL => {
  const parts: SQL[] = [sql`true`];
  if (filters.city_id !== undefined) parts.push(sql`e.city_id = ${filters.city_id}`);
  if (filters.country !== undefined) parts.push(sql`e.country = ${filters.country}`);
  if (filters.status !== undefined) parts.push(sql`e.status = ${filters.status}`);
  if (filters.from !== undefined) parts.push(sql`e.created_at >= ${filters.from}::timestamptz`);
  if (filters.to !== undefined) parts.push(sql`e.created_at < ${filters.to}::timestamptz`);
  if (filters.unsubscribed === 'true') parts.push(sql`e.unsubscribed_at IS NOT NULL`);
  if (filters.unsubscribed === 'false') parts.push(sql`e.unsubscribed_at IS NULL`);
  return sql.join(parts, sql` AND `);
};

/** The columns of the field cipher the waitlist uses (P-0620's store seals with these). */
export const WAITLIST_IDENTIFIER_COLUMN = 'waitlist_entries.identifier_enc';

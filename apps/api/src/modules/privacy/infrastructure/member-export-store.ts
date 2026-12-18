import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { MemberDataExport, MemberExportStore } from '../application/ports';
import { downloadRefusal } from '../domain/exports';

// The member data export on PostgreSQL as `app_api` (MOD-16-API-03; plan rule 11; TRX-411).
// `data_export_requests` is under row-level security (migration 0080): the member reads their own
// rows and files one in its first state, naming only the columns roles.sql grants (`user_id`);
// every query also names the member's own id. The download stamp goes through
// `record_export_download()` (migration 0197), as the member holds no UPDATE on the table. The
// storage key is read for the link only and never leaves the store in a row.

type Row = Record<string, unknown>;

const rows = async (tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as Row[];

const isoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

/** The public columns of a row; `requested_on` as `YYYY-MM-DD` text. Never `storage_key`. */
export const MEMBER_EXPORT_COLUMNS = sql`id::text AS id, status::text AS status,
  requested_on::text AS requested_on, requested_at, ready_at, link_expires_at, downloaded_at`;

export const toMemberExport = (row: Row): MemberDataExport => ({
  id: row.id as string,
  status: row.status as MemberDataExport['status'],
  requested_on: row.requested_on as string,
  requested_at: isoOrNull(row.requested_at)!,
  ready_at: isoOrNull(row.ready_at),
  link_expires_at: isoOrNull(row.link_expires_at),
  downloaded_at: isoOrNull(row.downloaded_at),
});

/** The member's latest export: newest request first, the id breaking ties. */
const latestQuery = (memberId: string, withKey: boolean): SQL => sql`
  SELECT ${MEMBER_EXPORT_COLUMNS}${withKey ? sql`, storage_key` : sql``}
    FROM data_export_requests
   WHERE user_id = ${memberId}::uuid
   ORDER BY requested_at DESC, id DESC
   LIMIT 1`;

export const postgresMemberExportStore = (database: Database): MemberExportStore => ({
  request: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      // Rule 11: once a day. The conflict is the same-day UNIQUE (user_id, requested_on); it
      // writes nothing and the member is told when the next day starts (`requested_on` is
      // CURRENT_DATE in the database's time zone, so the next day is read there too).
      const [made] = await rows(
        tx,
        sql`INSERT INTO data_export_requests (user_id) VALUES (${memberId}::uuid)
            ON CONFLICT (user_id, requested_on) DO NOTHING
            RETURNING ${MEMBER_EXPORT_COLUMNS}`,
      );
      if (made) return { created: toMemberExport(made) };
      const [next] = await rows(tx, sql`SELECT (CURRENT_DATE + 1)::timestamptz AS next_at`);
      return { nextAllowedAt: new Date(next!.next_at as string | Date) };
    }),

  latest: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await rows(tx, latestQuery(memberId, false));
      return row ? toMemberExport(row) : null;
    }),

  downloadLatest: (memberId, decide) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await rows(tx, latestQuery(memberId, true));
      if (!row) return null;
      const value = decide({
        row: toMemberExport(row),
        storageKey: (row.storage_key as string | null) ?? null,
      });
      try {
        await tx.execute(
          sql`SELECT record_export_download(${memberId}::uuid, ${row.id as string}::uuid)`,
        );
      } catch (error) {
        const code = downloadRefusal(error);
        if (code) throw new ProblemError(code);
        throw error;
      }
      return value;
    }),
});

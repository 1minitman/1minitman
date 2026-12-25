import type { AdminInstallsImportResult } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import {
  installsKey,
  MAX_INSTALLS_CSV_ERRORS,
  parseInstallsCsv,
  type InstallsCsvError,
  type InstallsCsvRow,
} from '../domain/installs-csv';

// A34 installs import (MOD-18-API-07, P-0980, TRX-755; GAP-MOD18-04; coordinator, 24 Dec 2026):
// one admin transaction with its audit row. Every row is checked first, the file's own rules and
// then against what is stored, and nothing is written unless all pass. Rows are `source = manual`.
// A row the store reported (`store_report`, `api`) is never overwritten: store figures win, and
// the line is refused. A manual row already there takes the new figure.

export const INSTALLS_IMPORT_ACTION = 'analytics.installs.import';
export const INSTALLS_MAX_ROWS_KEY = 'analytics.installs_import_max_rows';
/** The seed (migration 0279), used when the key is missing or not a whole number in range. */
export const DEFAULT_INSTALLS_MAX_ROWS = 5000;

/** `analytics.installs_import_max_rows`, or the seed when unset or out of its range. */
export const installsMaxRowsOf = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50_000
    ? value
    : DEFAULT_INSTALLS_MAX_ROWS;

type Row = Record<string, unknown>;
const rows = async (tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as Row[];

const invalid = (errors: InstallsCsvError[]) =>
  new ProblemError('validation', { errors: errors.slice(0, MAX_INSTALLS_CSV_ERRORS) });

export interface InstallsImportRequest {
  fileName: string;
  csv: string;
}

export const createInstallsImport = (database: Database) => ({
  importCsv: (context: AuditContext, request: InstallsImportRequest) =>
    withAuditedAdminTx(database, context, async (tx, audit): Promise<AdminInstallsImportResult> => {
      if (context.actorKind !== 'admin') throw new Error('an installs import needs an admin');
      // One import at a time: a second waits, then sees the first's rows (two new rows of the
      // same key would otherwise meet at the primary key).
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('analytics.installs.import'))`);
      const [config] = await rows(
        tx,
        sql`SELECT value FROM remote_config WHERE key = ${INSTALLS_MAX_ROWS_KEY}`,
      );
      const parsed = parseInstallsCsv(request.csv, installsMaxRowsOf(config?.value));
      if (!parsed.ok) throw invalid(parsed.errors);

      // The countries the catalogue knows.
      const named = [...new Set(parsed.rows.map((r) => r.country))];
      const known = new Set(
        (
          await rows(
            tx,
            sql`SELECT iso2::text AS iso2 FROM countries
                 WHERE iso2::text = ANY(${`{${named.join(',')}}`}::text[])`,
          )
        ).map((r) => r.iso2 as string),
      );
      // The stored rows of these keys, locked, so a concurrent import waits.
      const stored = new Map<string, { installs: number; source: string }>();
      for (const row of await rows(
        tx,
        sql`SELECT day::text AS day, platform::text AS platform, country::text AS country,
                   campaign, installs, source
              FROM store_installs_daily
             WHERE (day, platform::text, country::text, campaign) IN (${sql.join(
               parsed.rows.map(
                 (r) => sql`(${r.day}::date, ${r.platform}, ${r.country}, ${r.campaign})`,
               ),
               sql`, `,
             )})
             FOR UPDATE`,
      )) {
        stored.set(installsKey(row as unknown as InstallsCsvRow), {
          installs: Number(row.installs),
          source: row.source as string,
        });
      }
      const conflicts: InstallsCsvError[] = [];
      const toInsert: InstallsCsvRow[] = [];
      const toUpdate: InstallsCsvRow[] = [];
      let unchanged = 0;
      for (const row of parsed.rows) {
        if (!known.has(row.country)) {
          conflicts.push({
            path: `csv.line.${row.line}.country`,
            code: 'not_allowed',
            message: 'Not a country in the catalogue',
          });
          continue;
        }
        const before = stored.get(installsKey(row));
        if (!before) {
          toInsert.push(row);
        } else if (before.source !== 'manual') {
          conflicts.push({
            path: `csv.line.${row.line}.row`,
            code: 'not_allowed',
            message: 'The store already reported this day, platform, country and campaign',
          });
        } else if (before.installs === row.installs) {
          unchanged += 1;
        } else {
          toUpdate.push(row);
        }
      }
      if (conflicts.length > 0) throw invalid(conflicts);

      for (const row of toInsert) {
        await tx.execute(sql`
          INSERT INTO store_installs_daily (day, platform, country, installs, source, campaign)
          VALUES (${row.day}::date, ${row.platform}::platform_t, ${row.country}, ${row.installs},
                  'manual', ${row.campaign})`);
      }
      for (const row of toUpdate) {
        await tx.execute(sql`
          UPDATE store_installs_daily
             SET installs = ${row.installs}, imported_at = now()
           WHERE day = ${row.day}::date AND platform = ${row.platform}::platform_t
             AND country = ${row.country} AND campaign = ${row.campaign} AND source = 'manual'`);
      }
      const counts = {
        rows: parsed.rows.length,
        inserted: toInsert.length,
        updated: toUpdate.length,
        unchanged,
      };
      // The file's name and the counts only.
      await audit({
        action: INSTALLS_IMPORT_ACTION,
        targetType: 'store_installs_daily',
        targetId: 'manual',
        before: null,
        after: { file_name: request.fileName, ...counts },
        plain: ['rows', 'inserted', 'updated', 'unchanged'],
      });
      return counts;
    }),
});

export type InstallsImport = ReturnType<typeof createInstallsImport>;

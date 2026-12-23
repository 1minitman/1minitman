import { type Database, type Tx } from '@1minitman/db';
import { payouts } from '@1minitman/db/schema';
import { and, sql, type SQL } from 'drizzle-orm';
import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { MAX_CSV_ERRORS, parsePayoutsCsv, type PayoutCsvRow } from '../domain/payouts-csv';

// A23 payouts (P-0876; TRX-651; TRX-077; GAP-MOD10-04): the list and the canonical CSV import.
// An import is one admin transaction with its audit row: every row is checked first (the file's
// own rules, then against what is stored), and nothing is written unless all pass. A payout
// already imported (same provider and `provider_payout_id`) may change only its status, arrival
// date and fees; a changed amount, currency or period is a different payout and is refused.

export const PAYOUTS_IMPORT_ACTION = 'billing.payouts.import';
export const PAYOUTS_MAX_ROWS_KEY = 'billing.payouts_import_max_rows';
/** The seed (migration 0257), used when the key is missing or not a whole number in range. */
export const DEFAULT_PAYOUTS_MAX_ROWS = 5000;

type Row = Record<string, unknown>;
const rows = async (tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as Row[];

const payoutList = defineKeysetList({
  list: 'admin.billing.payouts',
  sorts: {
    'imported_at:desc': { column: payouts.importedAt, kind: 'timestamp', direction: 'desc' },
  },
  id: payouts.id,
});

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const COLUMNS = sql`payouts.id::text AS id, payouts.provider::text AS provider,
  payouts.provider_payout_id, payouts.amount_usd_cents::bigint AS amount_usd_cents,
  payouts.fees_usd_cents::bigint AS fees_usd_cents, payouts.currency,
  payouts.amount_minor, payouts.period_from::text AS period_from,
  payouts.period_to::text AS period_to, payouts.arrival_date::text AS arrival_date,
  payouts.status, payouts.source_file, ${iso(sql`payouts.imported_at`)} AS imported_at`;

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));

const payoutOf = (row: Row) => ({
  id: row.id as string,
  provider: row.provider as 'flutterwave' | 'app_store' | 'google_play',
  provider_payout_id: row.provider_payout_id as string,
  amount_usd_cents: Number(row.amount_usd_cents),
  fees_usd_cents: num(row.fees_usd_cents),
  currency: row.currency as string,
  amount_minor: num(row.amount_minor),
  period_from: row.period_from as string,
  period_to: row.period_to as string,
  arrival_date: (row.arrival_date as string | null) ?? null,
  status: row.status as 'pending' | 'in_transit' | 'paid' | 'failed' | 'cancelled',
  source_file: (row.source_file as string | null) ?? null,
  imported_at: row.imported_at as string,
});

/** `billing.payouts_import_max_rows`, or the seed when unset or out of its range. */
export const maxRowsOf = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50_000
    ? value
    : DEFAULT_PAYOUTS_MAX_ROWS;

export interface PayoutsQuery {
  limit: number;
  cursor?: string;
  sort: string;
  provider?: string;
  from?: string;
  to?: string;
}

export interface PayoutImportRequest {
  provider: 'flutterwave' | 'app_store' | 'google_play';
  fileName: string;
  csv: string;
}

const invalid = (errors: { path: string; code: FieldCode; message: string }[]) =>
  new ProblemError('validation', { errors: errors.slice(0, MAX_CSV_ERRORS) });

/** What changes for a payout already stored, or a refusal when it is a different payout. */
const compare = (stored: Row, row: PayoutCsvRow) => {
  const at = (column: string) => `csv.line.${row.line}.${column}`;
  const conflicts: { path: string; code: FieldCode; message: string }[] = [];
  const same = (column: string, a: unknown, b: unknown) => {
    if (a !== b) {
      conflicts.push({
        path: at(column),
        code: 'not_allowed',
        message: `Differs from the payout already imported; only status, arrival_date and fees may change`,
      });
    }
  };
  same('amount_usd_cents', Number(stored.amount_usd_cents), row.amountUsdCents);
  same('currency', stored.currency, row.currency);
  same('amount_minor', num(stored.amount_minor), row.amountMinor);
  same('period_from', stored.period_from, row.periodFrom);
  same('period_to', stored.period_to, row.periodTo);
  const changed =
    stored.status !== row.status ||
    ((stored.arrival_date as string | null) ?? null) !== row.arrivalDate ||
    num(stored.fees_usd_cents) !== row.feesUsdCents;
  return { conflicts, changed };
};

export const createPayouts = (database: Database) => ({
  /** `GET /billing/payouts` (A23). */
  list: async (query: PayoutsQuery) => {
    const page = payoutList.plan(query);
    const tx = database.db as unknown as Tx;
    const where = [
      query.provider ? sql`payouts.provider = ${query.provider}::payment_provider_t` : undefined,
      query.from ? sql`payouts.period_to >= ${query.from}::date` : undefined,
      query.to ? sql`payouts.period_from <= ${query.to}::date` : undefined,
    ];
    const found = await rows(
      tx,
      sql`SELECT ${COLUMNS}, ${page.key} AS cursor_key FROM payouts
           WHERE ${and(...where, page.where) ?? sql`true`}
           ORDER BY ${sql.join(page.orderBy, sql`, `)}
           LIMIT ${page.fetch}`,
    );
    return page.toResponse(found as (Row & { cursor_key: string; id: string })[], payoutOf);
  },

  /** `POST /billing/payouts/import` (TRX-077): all rows or none, with one audit row. */
  importCsv: (context: AuditContext, request: PayoutImportRequest) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      if (context.actorKind !== 'admin') throw new Error('a payout import needs an admin');
      const [config] = await rows(
        tx,
        sql`SELECT value FROM remote_config WHERE key = ${PAYOUTS_MAX_ROWS_KEY}`,
      );
      const parsed = parsePayoutsCsv(request.csv, maxRowsOf(config?.value));
      if (!parsed.ok) throw invalid(parsed.errors);

      // The stored payouts of these ids, locked, so a concurrent import waits.
      const ids = parsed.rows.map((r) => r.providerPayoutId);
      const stored = new Map<string, Row>();
      for (const row of await rows(
        tx,
        sql`SELECT provider_payout_id, amount_usd_cents::bigint AS amount_usd_cents,
                   fees_usd_cents::bigint AS fees_usd_cents, currency, amount_minor,
                   period_from::text AS period_from, period_to::text AS period_to,
                   arrival_date::text AS arrival_date, status
              FROM payouts
             WHERE provider = ${request.provider}::payment_provider_t
               AND provider_payout_id IN (${sql.join(
                 ids.map((id) => sql`${id}`),
                 sql`, `,
               )})
             FOR UPDATE`,
      )) {
        stored.set(row.provider_payout_id as string, row);
      }
      const conflicts: { path: string; code: FieldCode; message: string }[] = [];
      const toInsert: PayoutCsvRow[] = [];
      const toUpdate: PayoutCsvRow[] = [];
      let unchanged = 0;
      for (const row of parsed.rows) {
        const before = stored.get(row.providerPayoutId);
        if (!before) {
          toInsert.push(row);
          continue;
        }
        const result = compare(before, row);
        conflicts.push(...result.conflicts);
        if (result.conflicts.length > 0) continue;
        if (result.changed) toUpdate.push(row);
        else unchanged += 1;
      }
      if (conflicts.length > 0) throw invalid(conflicts);

      for (const row of toInsert) {
        await tx.execute(sql`
          INSERT INTO payouts (provider, provider_payout_id, amount_usd_cents, fees_usd_cents,
                               currency, amount_minor, period_from, period_to, arrival_date,
                               status, source_file, imported_by)
          VALUES (${request.provider}::payment_provider_t, ${row.providerPayoutId},
                  ${row.amountUsdCents}, ${row.feesUsdCents}, ${row.currency}, ${row.amountMinor},
                  ${row.periodFrom}::date, ${row.periodTo}::date, ${row.arrivalDate}::date,
                  ${row.status}, ${request.fileName}, ${context.adminId}::uuid)`);
      }
      for (const row of toUpdate) {
        await tx.execute(sql`
          UPDATE payouts
             SET status = ${row.status}, arrival_date = ${row.arrivalDate}::date,
                 fees_usd_cents = ${row.feesUsdCents}, source_file = ${request.fileName},
                 imported_by = ${context.adminId}::uuid, imported_at = now()
           WHERE provider = ${request.provider}::payment_provider_t
             AND provider_payout_id = ${row.providerPayoutId}`);
      }
      const counts = {
        rows: parsed.rows.length,
        inserted: toInsert.length,
        updated: toUpdate.length,
        unchanged,
      };
      // The provider, the file's name and the counts: no amount and no payout id (coordinator).
      await audit({
        action: PAYOUTS_IMPORT_ACTION,
        targetType: 'payouts',
        targetId: request.provider,
        before: null,
        after: { provider: request.provider, file_name: request.fileName, ...counts },
        plain: ['provider', 'rows', 'inserted', 'updated', 'unchanged'],
      });
      return { provider: request.provider, ...counts };
    }),
});

export type Payouts = ReturnType<typeof createPayouts>;

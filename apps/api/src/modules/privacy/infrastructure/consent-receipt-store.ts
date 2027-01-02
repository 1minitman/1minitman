import type { Database } from '@1minitman/db';
import { consentReceipts } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';

// Consent receipts on PostgreSQL (MOD-16-API-06, P-0706; TRX-484; rule 24). The member API login
// writes them (insert only: 0001's trigger refuses updates and deletes, and roles.sql revokes
// both), the admin login reads them. Nothing here reads or stores a request's address or agent.

type Row = Record<string, unknown>;

export interface ConsentReceiptInput {
  receiptId: string;
  choices: { analytics: boolean; marketing: boolean };
  policyVersion: string;
  /** Already folded with `Sec-GPC: 1` by the route. */
  gpc: boolean;
  locale: string;
}

export type ConsentReceiptOutcome = 'recorded' | 'already_recorded' | 'unknown_version';

export interface ConsentReceiptStore {
  record(input: ConsentReceiptInput): Promise<ConsentReceiptOutcome>;
}

/**
 * Rule 24: with GPC, marketing is off whatever was sent; the receipt records what was honoured
 * (coordinator, Q2). Analytics is the visitor's own choice either way.
 */
export const honouredChoices = (
  choices: ConsentReceiptInput['choices'],
  gpc: boolean,
): ConsentReceiptInput['choices'] => ({
  analytics: choices.analytics,
  marketing: gpc ? false : choices.marketing,
});

export const createConsentReceiptStore = (database: Database): ConsentReceiptStore => ({
  async record(input) {
    // Q4: a version a published cookie policy has had, the current one or an earlier one a
    // cached banner may still show; never a scheduled or a draft one.
    const [known] = (await database.db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM legal_documents
         WHERE kind = 'cookies' AND version = ${input.policyVersion}
           AND status IN ('published', 'archived')
           AND published_at IS NOT NULL AND published_at <= now()) AS ok`)) as unknown as {
      ok: boolean;
    }[];
    if (!known?.ok) return 'unknown_version';
    const choices = honouredChoices(input.choices, input.gpc);
    // Q3: the first write wins; a repeat stores nothing and answers the same, so an id cannot be
    // probed.
    const inserted = (await database.db.execute(sql`
      INSERT INTO consent_receipts (receipt_id, choices, policy_version, gpc, locale)
      VALUES (${input.receiptId}::uuid, ${JSON.stringify(choices)}::jsonb, ${input.policyVersion},
              ${input.gpc}, ${input.locale}::app_locale)
      ON CONFLICT (receipt_id) DO NOTHING
      RETURNING receipt_id`)) as unknown as Row[];
    return inserted.length > 0 ? 'recorded' : 'already_recorded';
  },
});

/** The A36 receipts list: newest first, the receipt id breaking ties. */
export const consentReceiptList = defineKeysetList({
  list: 'admin.consent_receipts',
  sorts: {
    'created_at:desc': { column: consentReceipts.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: consentReceipts.receiptId,
});

export interface ConsentReceiptQuery {
  limit: number;
  cursor?: string;
  /** P-1494 (TRX-1269): the exact receipt id a visitor quotes; lower case, as stored. */
  receiptId?: string;
  policyVersion?: string;
  gpc?: boolean;
  locale?: string;
  from?: string;
  to?: string;
}

export interface AdminConsentReceiptReads {
  list(query: ConsentReceiptQuery): Promise<unknown>;
}

export const createAdminConsentReceiptReads = (database: Database): AdminConsentReceiptReads => ({
  async list(query) {
    const page = consentReceiptList.plan({
      limit: query.limit,
      sort: 'created_at:desc',
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    const filters: SQL[] = [];
    if (query.receiptId !== undefined) {
      filters.push(sql`consent_receipts.receipt_id = ${query.receiptId}::uuid`);
    }
    if (query.policyVersion !== undefined) {
      filters.push(sql`consent_receipts.policy_version = ${query.policyVersion}`);
    }
    if (query.gpc !== undefined) filters.push(sql`consent_receipts.gpc = ${query.gpc}`);
    if (query.locale !== undefined) {
      filters.push(sql`consent_receipts.locale = ${query.locale}::app_locale`);
    }
    if (query.from !== undefined) {
      filters.push(sql`consent_receipts.created_at >= ${query.from}::timestamptz`);
    }
    if (query.to !== undefined) {
      filters.push(sql`consent_receipts.created_at < ${query.to}::timestamptz`);
    }
    if (page.where) filters.push(page.where);
    const where = filters.length > 0 ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``;
    const found = (await database.db.execute(sql`
      SELECT consent_receipts.receipt_id::text AS id, consent_receipts.choices,
             consent_receipts.policy_version, consent_receipts.gpc,
             consent_receipts.locale::text AS locale, consent_receipts.created_at,
             ${page.key} AS cursor_key
        FROM consent_receipts ${where}
       ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`)) as unknown as (Row & {
      id: string;
      cursor_key: string;
    })[];
    return page.toResponse(found, (row) => ({
      receipt_id: row.id,
      choices: row.choices as { analytics: boolean; marketing: boolean },
      policy_version: row.policy_version as string,
      gpc: row.gpc as boolean,
      locale: row.locale as 'en' | 'pcm' | 'fr',
      created_at: new Date(row.created_at as string | Date).toISOString(),
    }));
  },
});

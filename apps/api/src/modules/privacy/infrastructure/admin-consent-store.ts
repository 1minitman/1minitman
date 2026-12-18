import type { Database } from '@1minitman/db';
import { consentRecords } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import { maskIp, maskUserAgent } from '../../member-administration';
import type {
  AdminConsentAggregate,
  AdminConsentHistoryItem,
  AdminConsentReads,
} from '../application/ports';
import { currentQuery, erasuresOf, openErasuresQuery, toCurrent } from './member-consent-store';

// A36 Consents on PostgreSQL as the admin API login (MOD-16-API-02; plan §4.1 admin table,
// `GET /privacy/consents`; [ADM A36]). Reads `consent_records`, `v_current_consents`,
// `legal_documents` and the open `erase_sensitive` requests' due dates: consent state only. It
// never reads `profile_answers`, so no genotype or faith answer can reach an answer (coordinator,
// 15 Dec 2026). A read writes no audit row (plan §4.1: no audit for this read).

type Row = Record<string, unknown>;

const rows = async (database: Database, query: SQL) =>
  (await database.db.execute(query)) as unknown as Row[];

/** The A36 history list: newest first, the id breaking ties. */
export const adminConsentList = defineKeysetList({
  list: 'admin.privacy.consents',
  sorts: {
    'created_at:desc': {
      column: consentRecords.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: consentRecords.id,
});

/**
 * Members by their current consent (`v_current_consents`), per kind, version and action. Rows
 * pseudonymised by an onboarding purge (`user_id` NULL, migration 0022) are no member's current
 * state and are left out.
 */
export const aggregatesQuery = (kind?: string): SQL => sql`
  SELECT kind::text AS kind, version, action::text AS action, count(*)::int AS members
    FROM v_current_consents
   WHERE user_id IS NOT NULL ${kind ? sql`AND kind = ${kind}::consent_kind_t` : sql``}
   GROUP BY kind, version, action
   ORDER BY kind, version, action`;

export const createAdminConsentReads = (database: Database): AdminConsentReads => ({
  async read({ userId, kind, limit, cursor }) {
    const aggregates = (await rows(database, aggregatesQuery(kind))).map(
      (row): AdminConsentAggregate => ({
        kind: row.kind as AdminConsentAggregate['kind'],
        version: row.version as string,
        action: row.action as AdminConsentAggregate['action'],
        members: Number(row.members),
      }),
    );
    if (!userId) return { ok: true, value: { aggregates, member: null } };

    // An erased member's ledger is kept (account + 6 years, rule 18), so only an unknown id is 404.
    const [known] = await rows(
      database,
      sql`SELECT 1 AS one FROM users WHERE id = ${userId}::uuid`,
    );
    if (!known) return { ok: false, code: 'not_found' };

    const erasures = erasuresOf(await rows(database, openErasuresQuery(userId)));
    const current = toCurrent(await rows(database, currentQuery(userId, kind)), erasures);
    const page = adminConsentList.plan({
      limit,
      sort: 'created_at:desc',
      ...(cursor ? { cursor } : {}),
    });
    const found = await rows(
      database,
      sql`SELECT consent_records.id::text AS id, consent_records.kind::text AS kind,
                 consent_records.action::text AS action, consent_records.version,
                 CASE WHEN ld.id IS NULL THEN NULL
                      ELSE json_build_object('kind', ld.kind, 'version', ld.version,
                                             'locale', ld.locale) END AS document,
                 consent_records.screen_code, host(consent_records.ip) AS ip,
                 consent_records.user_agent, consent_records.created_at,
                 ${page.key} AS cursor_key
            FROM consent_records
            LEFT JOIN legal_documents ld ON ld.id = consent_records.document_id
           WHERE consent_records.user_id = ${userId}::uuid
             ${kind ? sql`AND consent_records.kind = ${kind}::consent_kind_t` : sql``}
             ${page.where ? sql`AND ${page.where}` : sql``}
           ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
    );
    const history = page.toResponse(
      found as (Row & { cursor_key: string; id: string })[],
      (row): AdminConsentHistoryItem => ({
        id: row.id,
        kind: row.kind as AdminConsentHistoryItem['kind'],
        action: row.action as AdminConsentHistoryItem['action'],
        version: row.version as string,
        document: (row.document as AdminConsentHistoryItem['document']) ?? null,
        screen_code: row.screen_code as string,
        ip: maskIp(row.ip as string | null),
        user_agent: maskUserAgent(row.user_agent as string | null),
        created_at: new Date(row.created_at as string | Date).toISOString(),
      }),
    );
    return { ok: true, value: { aggregates, member: { user_id: userId, current, history } } };
  },
});

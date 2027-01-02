import type { SensitiveConsentKind } from '@1minitman/contracts';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { consentRecords } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { inetOrNull } from '../../../platform/http/inet';
import { defineKeysetList } from '../../../platform/pagination';
import type {
  ConsentHistoryItem,
  CurrentConsent,
  KeptStatus,
  MemberConsentStore,
  MemberConsentTx,
} from '../application/ports';
import {
  ERASE_SENSITIVE_REQUEST,
  ERASE_SENSITIVE_SLA_KEY,
  isSensitiveKind,
  MARKETING_CONSENT_KIND,
  SENSITIVE_CONSENT_KINDS,
  SENSITIVE_SCREEN_CODE,
  type ConsentAction,
} from '../domain/consents';

// The member side on PostgreSQL as `app_api` (MOD-16-API-02). `consent_records` and
// `v_current_consents` are reached under row-level security (own rows only, migrations 0001 and
// 0080). `privacy_requests` too (migration 0184, GAP-MOD16-29): the member reads their own requests
// and opens only an `erase_sensitive` one from the app, naming only the columns `roles.sql` grants;
// every query also names the member's own id. Nothing here reads `profile_answers`.

type Row = Record<string, unknown>;

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

const rows = async (tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

const DOCUMENT = sql`CASE WHEN ld.id IS NULL THEN NULL
  ELSE json_build_object('kind', ld.kind, 'version', ld.version, 'locale', ld.locale) END`;

/** The history list: newest first, the id breaking ties. Its own list name in the cursor. */
export const memberConsentList = defineKeysetList({
  list: 'member.consents',
  sorts: {
    'created_at:desc': {
      column: consentRecords.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: consentRecords.id,
});

/** The open `erase_sensitive` requests of one member: the earliest due date per kind. */
export const openErasuresQuery = (memberId: string): SQL => sql`
  SELECT field, min(due_at) AS due_at FROM privacy_requests
   WHERE user_id = ${memberId}::uuid AND kind = ${ERASE_SENSITIVE_REQUEST}::privacy_request_t
     AND status IN ('open', 'in_progress')
     AND field = ANY(${`{${SENSITIVE_CONSENT_KINDS.join(',')}}`}::text[])
   GROUP BY field`;

export const erasuresOf = (found: Row[]): Partial<Record<SensitiveConsentKind, Date>> => {
  const out: Partial<Record<SensitiveConsentKind, Date>> = {};
  for (const row of found) {
    const field = row.field as string;
    if (isSensitiveKind(field)) out[field] = new Date(row.due_at as string | Date);
  }
  return out;
};

/** The current state per kind (`v_current_consents`), with the erasure date of a sensitive kind. */
export const currentQuery = (memberId: string, kind?: string): SQL => sql`
  SELECT c.kind::text AS kind, c.action::text AS action, c.version, ${DOCUMENT} AS document,
         c.created_at
    FROM v_current_consents c LEFT JOIN legal_documents ld ON ld.id = c.document_id
   WHERE c.user_id = ${memberId}::uuid
     ${kind ? sql`AND c.kind = ${kind}::consent_kind_t` : sql``}
   ORDER BY c.kind`;

export const toCurrent = (
  found: Row[],
  erasures: Partial<Record<SensitiveConsentKind, Date>>,
): CurrentConsent[] =>
  found.map((row) => {
    const kind = row.kind as CurrentConsent['kind'];
    return {
      kind,
      action: row.action as CurrentConsent['action'],
      version: row.version as string,
      document: (row.document as CurrentConsent['document']) ?? null,
      created_at: iso(row.created_at),
      erase_by: isSensitiveKind(kind) ? (erasures[kind]?.toISOString() ?? null) : null,
    };
  });

const consentTx = (tx: Tx, memberId: string): MemberConsentTx => ({
  async lockAccount() {
    const [row] = await rows(
      tx,
      sql`SELECT locale::text AS locale, status::text AS status FROM users
           WHERE id = ${memberId}::uuid AND deleted_at IS NULL FOR UPDATE`,
    );
    return row ? { locale: row.locale as string, status: row.status as KeptStatus } : null;
  },

  async currentMarketing() {
    const [row] = await rows(
      tx,
      sql`SELECT action::text AS action FROM v_current_consents
           WHERE user_id = ${memberId}::uuid AND kind = ${MARKETING_CONSENT_KIND}::consent_kind_t`,
    );
    return row ? (row.action as ConsentAction) : undefined;
  },

  async currentSensitive() {
    const found = await rows(
      tx,
      sql`SELECT kind::text AS kind, action::text AS action FROM v_current_consents
           WHERE user_id = ${memberId}::uuid
             AND kind = ANY(${`{${SENSITIVE_CONSENT_KINDS.join(',')}}`}::consent_kind_t[])`,
    );
    const out: Partial<Record<SensitiveConsentKind, ConsentAction>> = {};
    for (const row of found) {
      const kind = row.kind as string;
      if (isSensitiveKind(kind)) out[kind] = row.action as ConsentAction;
    }
    return out;
  },

  async insertConsent({ kind, action, version, ip, userAgent }) {
    // Append-only (rule 9): an INSERT, never an UPDATE or DELETE (REVOKE and trigger forbid both).
    await tx.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, ip, user_agent)
      VALUES (${memberId}::uuid, ${kind}::consent_kind_t, ${action}::consent_action_t, ${version},
              ${SENSITIVE_SCREEN_CODE}, ${inetOrNull(ip)}::inet, ${userAgent})`);
  },

  async openErasures() {
    return erasuresOf(await rows(tx, openErasuresQuery(memberId)));
  },

  async openErasure(kind, days) {
    // Rule 10: kind `erase_sensitive`, `source` `app`; rule 21: `due_at` from the SLA key and a
    // PR-n reference from the column default. The field names the consent kind withdrawn.
    const [row] = await rows(
      tx,
      sql`INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
          VALUES (${memberId}::uuid, ${ERASE_SENSITIVE_REQUEST}::privacy_request_t, ${kind},
                  now() + make_interval(days => ${days}), 'app')
          RETURNING due_at`,
    );
    return new Date(row!.due_at as string | Date);
  },
});

export const postgresMemberConsentStore = (database: Database): MemberConsentStore => ({
  async locale(memberId) {
    const [row] = await rows(
      database.db,
      sql`SELECT locale::text AS locale FROM users
           WHERE id = ${memberId}::uuid AND deleted_at IS NULL`,
    );
    return row ? (row.locale as string) : null;
  },

  async eraseSlaDays() {
    const [row] = await rows(
      database.db,
      sql`SELECT value FROM remote_config WHERE key = ${ERASE_SENSITIVE_SLA_KEY}`,
    );
    return row?.value;
  },

  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(consentTx(tx, memberId))),

  read: (memberId, query) =>
    withMemberTx(database, memberId, async (tx) => {
      const erasures = erasuresOf(await rows(tx, openErasuresQuery(memberId)));
      const current = toCurrent(await rows(tx, currentQuery(memberId)), erasures);
      const page = memberConsentList.plan({ ...query, sort: 'created_at:desc' });
      const found = await rows(
        tx,
        sql`SELECT consent_records.id::text AS id, consent_records.kind::text AS kind,
                   consent_records.action::text AS action, consent_records.version,
                   ${DOCUMENT} AS document, consent_records.screen_code,
                   consent_records.created_at, ${page.key} AS cursor_key
              FROM consent_records
              LEFT JOIN legal_documents ld ON ld.id = consent_records.document_id
             WHERE consent_records.user_id = ${memberId}::uuid
               ${page.where ? sql`AND ${page.where}` : sql``}
             ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
      );
      const history = page.toResponse(
        found as (Row & { cursor_key: string; id: string })[],
        (row): ConsentHistoryItem => ({
          id: row.id,
          kind: row.kind as ConsentHistoryItem['kind'],
          action: row.action as ConsentHistoryItem['action'],
          version: row.version as string,
          document: (row.document as ConsentHistoryItem['document']) ?? null,
          screen_code: row.screen_code as string,
          created_at: iso(row.created_at),
        }),
      );
      return { current, ...history };
    }),
});

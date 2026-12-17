import type { ProblemCode } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { legalDocuments } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { defineKeysetList, type ListQuery } from '../../../platform/pagination';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { consentKindOf, diffVersions, type DiffSide } from '../domain/legal';
import type {
  LegalAcceptance,
  LegalCreate,
  LegalPage,
  LegalPatch,
  LegalRepository,
  LegalRow,
  Result,
} from '../application/ports';

// A30 legal documents on PostgreSQL (MOD-16-API-01; MOD-16 plan §4.1, rules 1, 2 and 9; TRX-360).
// Reads and draft writes run as the admin API login; each write is one audited transaction on the
// row it holds locked. Publishing is the approval executor's (legal-publish-executor.ts).

type Row = Record<string, unknown>;

/** `legal_documents` holds no personal data (PII: none [SQL]): every audited field is plain. */
export const LEGAL_PLAIN = [
  'kind',
  'locale',
  'version',
  'title',
  'short_version_md',
  'body_md',
  'is_material_change',
  'status',
  'effective_at',
  'reaccept_from',
  'change_summary',
  'counsel_review_ref',
  'fallback_to_en',
  'native_reviewed_by',
  'native_reviewed_at',
] as const;

const TOKEN = sql`((extract(epoch from updated_at) * 1000000)::bigint)::text`;

// Unqualified: every query reads `legal_documents` alone, and the keyset parts name its columns.
const COLUMNS = sql`id::text AS id, kind::text AS kind, locale::text AS locale, version, title,
  short_version_md, body_md, is_material_change, status::text AS status, published_at,
  effective_at, reaccept_from, approved_by::text AS approved_by, approved_at,
  published_by::text AS published_by, change_summary, counsel_review_ref, fallback_to_en,
  native_reviewed_by::text AS native_reviewed_by, native_reviewed_at,
  updated_by::text AS updated_by, created_at, updated_at, ${TOKEN} AS etag`;

const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

export const toLegalRow = (row: Row): LegalRow => ({
  id: row.id as string,
  kind: row.kind as LegalRow['kind'],
  locale: row.locale as LegalRow['locale'],
  version: row.version as string,
  title: row.title as string,
  short_version_md: row.short_version_md as string,
  body_md: row.body_md as string,
  is_material_change: row.is_material_change as boolean,
  status: row.status as LegalRow['status'],
  published_at: iso(row.published_at),
  effective_at: iso(row.effective_at),
  reaccept_from: iso(row.reaccept_from),
  approved_by: (row.approved_by as string | null) ?? null,
  approved_at: iso(row.approved_at),
  published_by: (row.published_by as string | null) ?? null,
  change_summary: (row.change_summary as string | null) ?? null,
  counsel_review_ref: (row.counsel_review_ref as string | null) ?? null,
  fallback_to_en: row.fallback_to_en as boolean,
  native_reviewed_by: (row.native_reviewed_by as string | null) ?? null,
  native_reviewed_at: iso(row.native_reviewed_at),
  updated_by: (row.updated_by as string | null) ?? null,
  created_at: iso(row.created_at)!,
  updated_at: iso(row.updated_at)!,
  etag: row.etag as string,
});

const rows = async (tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

/** `GET /legal`: newest first; the id breaks ties. */
export const legalList = defineKeysetList({
  list: 'admin.legal',
  sorts: {
    'created_at:desc': {
      column: legalDocuments.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: legalDocuments.id,
});

/** Ends a write transaction with a refusal; nothing is written or audited. */
class Stop extends Error {
  constructor(
    readonly refusal: { ok: false; code: ProblemCode; details?: Record<string, unknown> },
  ) {
    super(refusal.code);
  }
}
const stop = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Stop({ ok: false, code, ...(details ? { details } : {}) });
};

const isUniqueViolation = (error: unknown): boolean => {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as never) {
    if (e.code === '23505') return true;
  }
  return false;
};

const audited = <T>(
  database: Database,
  context: AuditContext,
  fn: Parameters<typeof withAuditedAdminTx<T>>[2],
): Promise<Result<T>> =>
  withAuditedAdminTx(database, context, fn)
    .then((value): Result<T> => ({ ok: true, value }))
    .catch((error: unknown): Result<T> => {
      if (error instanceof Stop) return error.refusal;
      // Two creates (or a version change) onto one kind, version and locale at once.
      if (isUniqueViolation(error)) {
        return {
          ok: false,
          code: 'duplicate',
          details: { detail: 'This kind already has this version in this locale.' },
        };
      }
      throw error;
    });

const SETTABLE = [
  'version',
  'title',
  'short_version_md',
  'body_md',
  'is_material_change',
  'effective_at',
  'reaccept_from',
  'change_summary',
  'counsel_review_ref',
  'fallback_to_en',
] as const;
type Settable = (typeof SETTABLE)[number];
const TIMESTAMPS: readonly Settable[] = ['effective_at', 'reaccept_from'];

const assignment = (field: Settable, value: unknown): SQL => {
  const column = sql.identifier(field);
  if (value === null) return sql`${column} = NULL`;
  if (TIMESTAMPS.includes(field)) return sql`${column} = ${value as string}::timestamptz`;
  return sql`${column} = ${value as string | boolean}`;
};

const NATIVE_FIELDS = ['native_reviewed_by', 'native_reviewed_at'] as const;

const auditValues = (row: LegalRow, fields: readonly string[]): Row =>
  Object.fromEntries(fields.map((field) => [field, row[field as keyof LegalRow]]));

const diffSide = (row: LegalRow): DiffSide => ({
  title: row.title,
  short_version_md: row.short_version_md,
  body_md: row.body_md,
  version: row.version,
  is_material_change: row.is_material_change,
  effective_at: row.effective_at,
  reaccept_from: row.reaccept_from,
  change_summary: row.change_summary,
  counsel_review_ref: row.counsel_review_ref,
  fallback_to_en: row.fallback_to_en,
});

export const createLegalRepository = (database: Database): LegalRepository => {
  const byId = async (tx: Tx | Database['db'], id: string, forUpdate = false) => {
    const [row] = await rows(
      tx,
      sql`SELECT ${COLUMNS} FROM legal_documents WHERE id = ${id}::uuid
          ${forUpdate ? sql`FOR UPDATE` : sql``}`,
    );
    return row ? toLegalRow(row) : null;
  };

  return {
    async list(query: ListQuery & { kind?: string; locale?: string }): Promise<LegalPage> {
      const page = legalList.plan(query);
      const filters: SQL[] = [sql`true`];
      if (query.kind) filters.push(sql`kind = ${query.kind}::legal_doc_kind_t`);
      if (query.locale) filters.push(sql`locale = ${query.locale}::app_locale`);
      if (page.where) filters.push(page.where);
      const found = await rows(
        database.db,
        sql`SELECT ${COLUMNS}, ${page.key} AS cursor_key FROM legal_documents
             WHERE ${sql.join(filters, sql` AND `)}
             ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
      );
      return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toLegalRow);
    },

    create: (context, values: LegalCreate) =>
      audited(database, context, async (tx, audit) => {
        const adminId = context.actorKind === 'admin' ? context.adminId : null;
        const [made] = await rows(
          tx,
          sql`INSERT INTO legal_documents (kind, locale, version, title, short_version_md, body_md,
                is_material_change, effective_at, reaccept_from, change_summary, counsel_review_ref,
                fallback_to_en, updated_by)
              VALUES (${values.kind}::legal_doc_kind_t, ${values.locale}::app_locale,
                ${values.version}, ${values.title}, ${values.short_version_md}, ${values.body_md},
                ${values.is_material_change ?? false}, ${values.effective_at ?? null}::timestamptz,
                ${values.reaccept_from ?? null}::timestamptz, ${values.change_summary ?? null},
                ${values.counsel_review_ref ?? null}, ${values.fallback_to_en ?? false},
                ${adminId}::uuid)
              RETURNING id::text AS id`,
        );
        const row = await byId(tx, made!.id as string);
        await audit({
          action: 'legal.version.create',
          targetType: 'legal_documents',
          targetId: row!.id,
          before: null,
          after: auditValues(row!, LEGAL_PLAIN),
          plain: LEGAL_PLAIN,
        });
        return row!;
      }),

    update: (context, id, expected, changes: LegalPatch) =>
      audited(database, context, async (tx, audit) => {
        const row = await byId(tx, id, true);
        if (!row) return stop('not_found');
        if (row.status === 'published') {
          return stop('already_published', {
            detail: 'A published version never changes; create a new version.',
          });
        }
        if (row.status !== 'draft') {
          return stop('illegal_state', { detail: `A ${row.status} row cannot be edited.` });
        }
        if (row.etag !== expected) {
          return stop('precondition_failed', { detail: 'The version changed since it was read.' });
        }
        const fields = SETTABLE.filter((field) => changes[field] !== undefined);
        const adminId = context.actorKind === 'admin' ? context.adminId : null;
        await tx.execute(sql`
          UPDATE legal_documents
             SET ${sql.join(
               [
                 ...fields.map((field) => assignment(field, changes[field])),
                 sql`updated_by = ${adminId}::uuid`,
                 // An edit voids the native review: the text it approved changed (rule 6;
                 // MOD-16-API-01b, as help articles, GAP-MOD14-46).
                 sql`native_reviewed_by = NULL`,
                 sql`native_reviewed_at = NULL`,
               ],
               sql`, `,
             )}
           WHERE id = ${id}::uuid`);
        const after = await byId(tx, id);
        const logged = row.native_reviewed_at === null ? fields : [...fields, ...NATIVE_FIELDS];
        await audit({
          action: 'legal.version.update',
          targetType: 'legal_documents',
          targetId: id,
          before: auditValues(row, logged),
          after: auditValues(after!, logged),
          plain: LEGAL_PLAIN,
        });
        return after!;
      }),

    nativeReview: (context, id) =>
      audited(database, context, async (tx, audit) => {
        const row = await byId(tx, id, true);
        if (!row) return stop('not_found');
        if (row.status === 'published') {
          return stop('already_published', {
            detail: 'A published version never changes; create a new version.',
          });
        }
        if (row.status !== 'draft') {
          return stop('illegal_state', { detail: `A ${row.status} row cannot be reviewed.` });
        }
        if (row.locale === 'en') {
          return stop('illegal_state', { detail: 'An English version has no native review.' });
        }
        const adminId = context.actorKind === 'admin' ? context.adminId : null;
        // Not `updated_by`: a review is not an edit, so the reviewer may still approve (the
        // two-person rule is about the text's last editor).
        await tx.execute(sql`
          UPDATE legal_documents
             SET native_reviewed_by = ${adminId}::uuid, native_reviewed_at = now()
           WHERE id = ${id}::uuid`);
        const after = await byId(tx, id);
        await audit({
          action: 'legal.version.native_review',
          targetType: 'legal_documents',
          targetId: id,
          before: auditValues(row, NATIVE_FIELDS),
          after: auditValues(after!, NATIVE_FIELDS),
          plain: LEGAL_PLAIN,
        });
        return after!;
      }),

    async diff(id, against) {
      const current = await byId(database.db, id);
      if (!current) return { ok: false, code: 'not_found' };
      let other: LegalRow | null;
      if (against) {
        other = await byId(database.db, against);
        if (!other) return { ok: false, code: 'not_found' };
        if (other.kind !== current.kind) {
          return {
            ok: false,
            code: 'validation',
            details: {
              errors: [
                {
                  path: 'against',
                  code: 'invalid_format',
                  message: 'Not the same kind of document',
                },
              ],
            },
          };
        }
      } else {
        const [previous] = await rows(
          database.db,
          sql`SELECT ${COLUMNS} FROM legal_documents
               WHERE kind = ${current.kind}::legal_doc_kind_t
                 AND locale = ${current.locale}::app_locale
                 AND status = 'published' AND id <> ${id}::uuid
               ORDER BY published_at DESC, id DESC LIMIT 1`,
        );
        other = previous ? toLegalRow(previous) : null;
      }
      return {
        ok: true,
        value: {
          id,
          against: other?.id ?? null,
          ...diffVersions(other ? diffSide(other) : null, diffSide(current)),
        },
      };
    },

    async acceptance(id): Promise<Result<LegalAcceptance>> {
      const doc = await byId(database.db, id);
      if (!doc) return { ok: false, code: 'not_found' };
      const consentKind = consentKindOf(doc.kind);
      if (!consentKind) {
        return {
          ok: false,
          code: 'illegal_state',
          details: { detail: 'Members do not accept this kind of document (GAP-MOD16-17).' },
        };
      }
      if (doc.status !== 'published') {
        return {
          ok: false,
          code: 'illegal_state',
          details: { detail: 'Only a published version has acceptance.' },
        };
      }
      // Each active member's current consent of the kind (latest row), as v_current_consents
      // has it, with that row's user agent; read as the admin API (no member context).
      const members = sql`
        WITH cur AS (
          SELECT DISTINCT ON (c.user_id) c.user_id, c.action::text AS action, c.version,
                 c.user_agent
            FROM consent_records c
           WHERE c.kind = ${consentKind}::consent_kind_t
           ORDER BY c.user_id, c.created_at DESC, c.id DESC)
        SELECT u.country::text AS country,
               coalesce(cur.action = 'granted' AND cur.version = ${doc.version}, false) AS accepted,
               cur.user_agent
          FROM users u LEFT JOIN cur ON cur.user_id = u.id
         WHERE u.status = 'active'`;
      const byCountry = await rows(
        database.db,
        sql`SELECT m.country, count(*)::int AS must_accept,
                   (count(*) FILTER (WHERE m.accepted))::int AS accepted
              FROM (${members}) m GROUP BY m.country ORDER BY m.country NULLS LAST`,
      );
      const byPlatform = await rows(
        database.db,
        sql`SELECT CASE
                     WHEN m.user_agent IS NULL THEN 'unknown'
                     WHEN m.user_agent ILIKE '%android%' THEN 'android'
                     WHEN m.user_agent ILIKE '%iphone%' OR m.user_agent ILIKE '%ipad%'
                       OR m.user_agent ILIKE '%ios%' OR m.user_agent ILIKE '%darwin%' THEN 'ios'
                     WHEN m.user_agent ILIKE '%mozilla%' THEN 'web'
                     ELSE 'other'
                   END AS platform, count(*)::int AS accepted
              FROM (${members}) m WHERE m.accepted GROUP BY 1 ORDER BY 1`,
      );
      const daily = await rows(
        database.db,
        sql`SELECT ((c.created_at AT TIME ZONE 'UTC')::date)::text AS date,
                   count(DISTINCT c.user_id)::int AS accepted
              FROM consent_records c JOIN users u ON u.id = c.user_id AND u.status = 'active'
             WHERE c.kind = ${consentKind}::consent_kind_t AND c.action = 'granted'
               AND c.version = ${doc.version}
             GROUP BY 1 ORDER BY 1`,
      );
      const countries = byCountry.map((r) => ({
        country: (r.country as string | null) ?? null,
        must_accept: Number(r.must_accept),
        accepted: Number(r.accepted),
        not_yet: Number(r.must_accept) - Number(r.accepted),
      }));
      const must = countries.reduce((sum, r) => sum + r.must_accept, 0);
      const accepted = countries.reduce((sum, r) => sum + r.accepted, 0);
      return {
        ok: true,
        value: {
          id: doc.id,
          kind: doc.kind,
          version: doc.version,
          must_accept: must,
          accepted,
          not_yet: must - accepted,
          by_country: countries,
          by_platform: byPlatform.map((r) => ({
            platform: r.platform as LegalAcceptance['by_platform'][number]['platform'],
            accepted: Number(r.accepted),
          })),
          daily: daily.map((r) => ({ date: r.date as string, accepted: Number(r.accepted) })),
        },
      };
    },
  };
};

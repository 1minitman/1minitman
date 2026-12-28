import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import {
  DEFAULT_UPLOAD_URL_SECONDS,
  verifyUpload,
  type ObjectStorage,
} from '../../../platform/storage';
import { withAuditedAdminTx, type AuditContext, type AuditFn } from '../../admin-access';
import { hasSignature, matchesSignature, urlTtlSeconds } from '../../member-profile';
import type { RemoteConfigReader } from '../../platform-config';
import { contentIssue, fieldErrorsOf, type ContentIssue } from '../domain/content';
import {
  cmsKindLimits,
  cmsMediaKey,
  mediaIssues,
  REFUSED_MEDIA_KINDS,
  type MediaRule6,
} from '../domain/media';
import { cursorInstant, isoInstant, type Row } from './cms-store';

/*
 * The A28 media library (MOD-15-API-05, P-0769; TRX-544; plan rules 6 and 15; coordinator rulings
 * of 22 Dec 2026), as the admin API. An upload declares the item's licence and consent, so rule 6
 * holds from the first row (the table's CHECKs, and the same checks here with the field each is
 * about); the file goes to quarantine by a signed PUT, under a key the API makes (`cms/{id}/{name}`,
 * rule 15). Complete checks it as member media and privacy evidence are checked (present with the
 * declared size and type, the declared SHA-256, the file's signature) and makes the item `ready`;
 * a mismatch deletes the upload and leaves it `rejected`. Renditions, sanitising and the move out
 * of quarantine are `cms.media.process`'s (MOD-15-WRK-01). An edit names the version it read.
 * Audit rows carry ids, kinds, types, sizes and the licence fields, never a key, a hash or a link.
 */

export const MEDIA_UPLOAD_ACTION = 'cms.media.upload';
export const MEDIA_COMPLETE_ACTION = 'cms.media.complete';
export const MEDIA_UPDATE_ACTION = 'cms.media.update';
const TARGET = 'media_library';

/** The fields an editor may change (`PATCH`), besides `archived`. */
export const MEDIA_EDIT_FIELDS = [
  'alt_text_key',
  'decorative',
  'caption_key',
  'credit',
  'source_url',
  'licence',
  'licence_url',
  'licence_ref',
  'consent_ref',
  'model_release_ref',
  'is_real_member_or_model',
  'focal_point',
  'dark_variant_id',
  'internal_only',
  'expires_at',
] as const;

/** Audited in clear: none of these is personal (consent references are register ids). */
const PLAIN = [
  'kind',
  'mime_type',
  'bytes',
  'status',
  'archived',
  ...MEDIA_EDIT_FIELDS.filter((f) => f !== 'focal_point'),
] as const;

export interface MediaUploadInput extends Partial<Omit<MediaRule6, 'kind' | 'licence'>> {
  kind: string;
  licence: string;
  mime_type: string;
  bytes: number;
  sha256: string;
  file_name: string;
  caption_key?: string | null;
  credit?: string | null;
  source_url?: string | null;
  expires_at?: string | null;
}

export interface MediaUsage {
  table: string;
  id: string;
  field: string;
}

export interface MediaQuery {
  limit: number;
  after?: { createdAt: string; id: string } | undefined;
  kind?: string;
  licence?: string;
  status?: string;
  archived?: boolean;
  expiringBefore?: string;
}

export interface CmsMediaService {
  upload(context: AuditContext, input: MediaUploadInput): Promise<Row>;
  complete(context: AuditContext, id: string): Promise<Row>;
  /**
   * P-0857 (TRX-631): puts a ready item that `cms.media.process` has not processed back in its
   * queue (attempts, error and back-off cleared). 409 for an item not ready or already processed.
   */
  reprocess(context: AuditContext, id: string): Promise<Row>;
  list(query: MediaQuery): Promise<{ items: Row[]; nextCursor: string | null }>;
  read(id: string): Promise<Row & { usage: MediaUsage[] }>;
  patch(context: AuditContext, id: string, token: string, fields: Row): Promise<Row>;
}

export interface CmsMediaDeps {
  database: Database;
  config: Pick<RemoteConfigReader, 'get'>;
  /** Absent (no storage settings): an upload or a complete answers 503 after its checks. */
  storage?: ObjectStorage;
  logger: Logger;
}

/** The columns of an item as `itemOf` reads them (`m` is media_library). */
export const ITEM = sql`m.id::text AS id, m.kind, m.mime_type, m.bytes, m.width, m.height,
  m.alt_text_key, m.decorative, m.caption_key, m.credit, m.source_url, m.licence, m.licence_url,
  m.licence_ref, m.consent_ref, m.model_release_ref, m.is_real_member_or_model,
  m.focal_point[0] AS focal_x, m.focal_point[1] AS focal_y, m.dark_variant_id::text AS dark_variant_id,
  m.renditions, m.internal_only, m.expires_at, m.archived_at, m.status, m.version,
  m.processed_at, m.processing_attempts, m.last_error,
  m.uploaded_by::text AS uploaded_by, m.created_at, m.updated_at`;

const instantOrNull = (value: unknown) =>
  value === null || value === undefined ? null : isoInstant(value);

/** One item as the contract shows it: never its key or its hash. */
export const itemOf = (row: Row, usageCount: number): Row => ({
  id: row.id,
  kind: row.kind,
  mime_type: row.mime_type,
  bytes: Number(row.bytes),
  width: row.width === null ? null : Number(row.width),
  height: row.height === null ? null : Number(row.height),
  alt_text_key: row.alt_text_key ?? null,
  decorative: row.decorative === true,
  caption_key: row.caption_key ?? null,
  credit: row.credit ?? null,
  source_url: row.source_url ?? null,
  licence: row.licence,
  licence_url: row.licence_url ?? null,
  licence_ref: row.licence_ref ?? null,
  consent_ref: row.consent_ref ?? null,
  model_release_ref: row.model_release_ref ?? null,
  is_real_member_or_model: row.is_real_member_or_model === true,
  focal_point:
    row.focal_x === null || row.focal_x === undefined
      ? null
      : { x: Number(row.focal_x), y: Number(row.focal_y) },
  dark_variant_id: row.dark_variant_id ?? null,
  renditions: Array.isArray(row.renditions) ? row.renditions : [],
  internal_only: row.internal_only === true,
  expires_at: instantOrNull(row.expires_at),
  archived_at: instantOrNull(row.archived_at),
  status: row.status,
  processed_at: instantOrNull(row.processed_at),
  processing_attempts: Number(row.processing_attempts ?? 0),
  last_error: row.last_error ?? null,
  version: Number(row.version),
  etag: String(row.version),
  uploaded_by: row.uploaded_by ?? null,
  created_at: isoInstant(row.created_at),
  updated_at: isoInstant(row.updated_at),
  usage_count: usageCount,
});

const ids = (list: readonly string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;

/**
 * Every content field that names one of `mediaIds`: the media foreign keys, the media id arrays of
 * investor documents and press items, another item's dark variant, and any of the ids inside a
 * block's or an inline section's content (as `publishFacts` collects them). `contact_submissions`'
 * attachments are website uploads, not library items.
 */
export const mediaUsage = async (
  tx: Tx | Database['db'],
  mediaIds: readonly string[],
): Promise<(MediaUsage & { media_id: string })[]> => {
  if (mediaIds.length === 0) return [];
  const set = ids(mediaIds);
  const column = (table: string, field: string) => sql`
    SELECT ${sql.identifier(field)}::text AS media_id, ${table} AS "table", id::text AS id,
           ${field} AS field
      FROM ${sql.identifier(table)} WHERE ${sql.identifier(field)} = ANY(${set})`;
  const array = (table: string) => sql`
    SELECT a::text AS media_id, ${table} AS "table", t.id::text AS id, 'attachment_ids' AS field
      FROM ${sql.identifier(table)} t, unnest(t.attachment_ids) a WHERE a = ANY(${set})`;
  const content = (table: string, field: string) => sql`
    SELECT x.id::text AS media_id, ${table} AS "table", t.id::text AS id, ${field} AS field
      FROM ${sql.identifier(table)} t JOIN unnest(${set}) x(id)
        ON t.${sql.identifier(field)}::text LIKE '%"' || x.id::text || '"%'`;
  const parts: SQL[] = [
    column('site_pages', 'og_image_id'),
    column('stories', 'image_id'),
    column('investor_documents', 'file_id'),
    column('press_items', 'file_id'),
    column('press_items', 'logo_id'),
    column('journal_authors', 'photo_id'),
    column('journal_articles', 'hero_image_id'),
    column('media_library', 'dark_variant_id'),
    array('investor_documents'),
    array('press_items'),
    content('site_blocks', 'content'),
    content('site_page_sections', 'inline_content'),
  ];
  return (await tx.execute(sql`
    ${sql.join(parts, sql` UNION ALL `)} ORDER BY 1, 2, 3, 4`)) as unknown as (MediaUsage & {
    media_id: string;
  })[];
};

const mismatch = (cause: 'missing' | 'size_mismatch' | 'type_mismatch' | 'hash_mismatch') =>
  new ProblemError('upload_mismatch', { cause });

const invalid = (issues: ContentIssue[]) =>
  new ProblemError('validation', { errors: fieldErrorsOf(issues) });

/** The first SQLSTATE and message in an error's `cause` chain. */
const pgError = (error: unknown) => {
  let found = error as { code?: unknown; message?: string; cause?: unknown } | undefined;
  while (found && typeof found.code !== 'string') found = found.cause as typeof found;
  return { code: found?.code as string | undefined, message: found?.message ?? '' };
};

/**
 * A refusal by the table (a CHECK the API's own checks did not foresee, or a dark variant that is
 * not an item) as a 422; anything else rethrown.
 */
const asValidation = (error: unknown): never => {
  const { code } = pgError(error);
  if (code === '23514') {
    throw invalid([contentIssue('body', 'invalid', 'The item breaks a media library rule')]);
  }
  if (code === '23503') {
    throw invalid([contentIssue('dark_variant_id', 'invalid', 'No such media item')]);
  }
  throw error;
};

export const createCmsMediaService = (deps: CmsMediaDeps): CmsMediaService => {
  const { database } = deps;
  const storage = (): ObjectStorage => {
    if (!deps.storage) {
      throw new ProblemError(
        'dependency_unavailable',
        {
          detail: 'Media uploads are off: object storage is not set.',
        },
        { expected: true },
      );
    }
    return deps.storage;
  };

  /** One kind's limits; 503 while `cms.media.*` is unset, 415 for a kind with no entry. */
  const limits = async (kind: string) => {
    const [types, sizes, ttl] = await Promise.all([
      deps.config.get('cms.media.mime_types'),
      deps.config.get('cms.media.max_bytes'),
      deps.config.get('media.upload.url_ttl_seconds'),
    ]);
    if (types === null || types === undefined || sizes === null || sizes === undefined) {
      throw new ProblemError(
        'dependency_unavailable',
        {
          detail: 'media library upload limits are not set',
        },
        { expected: true },
      );
    }
    const own = cmsKindLimits(types, sizes, kind);
    if (!own) {
      throw new ProblemError('unsupported_media_type', {
        detail: `${kind} uploads are not accepted`,
      });
    }
    return { ...own, ttlSeconds: urlTtlSeconds(ttl, DEFAULT_UPLOAD_URL_SECONDS) };
  };

  const rowOf = async (tx: Tx | Database['db'], id: string, lock = false) => {
    const [row] = (await tx.execute(sql`
      SELECT ${ITEM}, m.storage_key, m.sha256 FROM media_library m WHERE m.id = ${id}::uuid
      ${lock ? sql`FOR UPDATE` : sql``}`)) as unknown as Row[];
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  const usageCounts = async (tx: Tx | Database['db'], mediaIds: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const use of await mediaUsage(tx, mediaIds)) {
      counts.set(use.media_id, (counts.get(use.media_id) ?? 0) + 1);
    }
    return counts;
  };

  const discard = async (key: string) => {
    try {
      await storage().delete({ bucket: 'quarantine', key });
    } catch (error) {
      deps.logger.warn('could not delete a mismatched media upload; it stays in quarantine', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Marks the item's outcome in one audited write; the row as it then stands. */
  const settle = (context: AuditContext, id: string, status: 'ready' | 'rejected') =>
    withAuditedAdminTx(database, context, async (tx, audit: AuditFn) => {
      const [row] = (await tx.execute(sql`
        UPDATE media_library SET status = ${status}, version = version + 1, updated_at = now()
         WHERE id = ${id}::uuid AND status = 'uploading'
         RETURNING id`)) as unknown as Row[];
      if (row) {
        await audit({
          action: MEDIA_COMPLETE_ACTION,
          targetType: TARGET,
          targetId: id,
          before: { status: 'uploading' },
          after: { status },
          plain: PLAIN,
        });
      }
      return rowOf(tx, id);
    });

  return {
    async upload(context, input) {
      const kind = input.kind;
      // GAP-MOD15-27: never stored, so never served, until the media job checks the kind.
      if (REFUSED_MEDIA_KINDS.has(kind)) {
        throw new ProblemError('unsupported_media_type', {
          detail: `${kind} uploads are refused until cms.media.process checks them (GAP-MOD15-27)`,
        });
      }
      const mimeType = input.mime_type.trim().toLowerCase();
      const own = await limits(kind);
      // A type with no known signature fails closed (as member media, GAP-MOD04-43).
      if (!own.mimeTypes.includes(mimeType) || !hasSignature(mimeType)) {
        throw new ProblemError('unsupported_media_type', {
          detail: `${mimeType} is not accepted for ${kind}`,
        });
      }
      if (input.bytes > own.maxBytes) {
        throw new ProblemError('payload_too_large', { limit: own.maxBytes });
      }
      const item: MediaRule6 = {
        kind,
        alt_text_key: input.alt_text_key ?? null,
        decorative: input.decorative === true,
        licence: input.licence,
        licence_url: input.licence_url ?? null,
        licence_ref: input.licence_ref ?? null,
        consent_ref: input.consent_ref ?? null,
        model_release_ref: input.model_release_ref ?? null,
        is_real_member_or_model: input.is_real_member_or_model === true,
      };
      const issues = mediaIssues(item);
      if (issues.length > 0) throw invalid(issues);
      const store = storage();
      const row = await withAuditedAdminTx(database, context, async (tx, audit) => {
        const [made] = (await tx.execute(sql`SELECT uuid_v7()::text AS id`)) as unknown as {
          id: string;
        }[];
        const id = made!.id;
        try {
          await tx.execute(sql`
            INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, sha256, status,
                                       alt_text_key, decorative, caption_key, credit, source_url,
                                       licence, licence_url, licence_ref, consent_ref,
                                       model_release_ref, is_real_member_or_model, expires_at,
                                       uploaded_by)
            VALUES (${id}::uuid, ${cmsMediaKey(id, input.file_name)}, ${kind}, ${mimeType},
                    ${input.bytes}, ${input.sha256}, 'uploading', ${item.alt_text_key},
                    ${item.decorative}, ${input.caption_key ?? null}, ${input.credit ?? null},
                    ${input.source_url ?? null}, ${item.licence}, ${item.licence_url},
                    ${item.licence_ref}, ${item.consent_ref}, ${item.model_release_ref},
                    ${item.is_real_member_or_model}, ${input.expires_at ?? null}::timestamptz,
                    ${context.actorKind === 'admin' ? sql`${context.adminId}::uuid` : sql`NULL`})`);
        } catch (error) {
          asValidation(error);
        }
        await audit({
          action: MEDIA_UPLOAD_ACTION,
          targetType: TARGET,
          targetId: id,
          before: null,
          after: {
            kind,
            mime_type: mimeType,
            bytes: input.bytes,
            licence: item.licence,
            licence_ref: item.licence_ref,
            consent_ref: item.consent_ref,
            model_release_ref: item.model_release_ref,
            is_real_member_or_model: item.is_real_member_or_model,
          },
          plain: PLAIN,
        });
        return rowOf(tx, id);
      });
      const upload = store.presignUpload(
        { key: String(row.storage_key), contentType: mimeType, bytes: input.bytes },
        { expiresInSeconds: own.ttlSeconds },
      );
      return {
        media_id: row.id,
        url: upload.url,
        headers: { ...upload.headers, 'Content-Length': String(input.bytes) },
        expires_at: upload.expiresAt.toISOString(),
      };
    },

    async complete(context, id) {
      const row = await rowOf(database.db, id);
      // A repeat answers the item as it stands.
      if (row.status !== 'uploading') {
        return itemOf(row, (await usageCounts(database.db, [id])).get(id) ?? 0);
      }
      const store = storage();
      const own = await limits(String(row.kind));
      const key = String(row.storage_key);
      const declaration = { key, contentType: String(row.mime_type), bytes: Number(row.bytes) };
      const reject = async (cause: Parameters<typeof mismatch>[0]) => {
        if (cause !== 'missing') {
          await discard(key);
          await settle(context, id, 'rejected');
        }
        throw mismatch(cause);
      };
      const check = await verifyUpload(store, declaration);
      if (!check.ok) return reject(check.reason);
      const digest = await store.digest(
        { bucket: 'quarantine', key },
        { maxBytes: Math.max(own.maxBytes, declaration.bytes) },
      );
      if (digest.outcome === 'missing') return reject('missing');
      if (digest.outcome === 'too_large' || digest.bytes !== declaration.bytes) {
        return reject('size_mismatch');
      }
      if (digest.sha256 !== row.sha256) return reject('hash_mismatch');
      if (!matchesSignature(declaration.contentType, digest.head)) return reject('type_mismatch');
      const ready = await settle(context, id, 'ready');
      return itemOf(ready, (await usageCounts(database.db, [id])).get(id) ?? 0);
    },

    async reprocess(context, id) {
      const row = await withAuditedAdminTx(database, context, async (tx, audit) => {
        const [current] = (await tx.execute(sql`
          SELECT status, processed_at, processing_attempts, last_error FROM media_library
           WHERE id = ${id}::uuid FOR UPDATE`)) as unknown as Row[];
        if (!current) throw new ProblemError('not_found');
        if (current.status !== 'ready' || current.processed_at !== null) {
          throw new ProblemError('illegal_state', {
            detail: 'Only a ready item not yet processed can be queued again.',
          });
        }
        await tx.execute(sql`
          UPDATE media_library
             SET processing_attempts = 0, last_error = NULL, next_attempt_at = NULL
           WHERE id = ${id}::uuid`);
        await audit({
          action: 'cms.media.reprocess',
          targetType: 'media_library',
          targetId: id,
          before: {
            processing_attempts: Number(current.processing_attempts),
            last_error: current.last_error ?? null,
          },
          after: { processing_attempts: 0, last_error: null },
          plain: ['processing_attempts', 'last_error'],
        });
        return rowOf(tx, id);
      });
      return itemOf(row, (await usageCounts(database.db, [id])).get(id) ?? 0);
    },

    async list(query) {
      const filters: SQL[] = [sql`true`];
      if (query.kind) filters.push(sql`m.kind = ${query.kind}`);
      if (query.licence) filters.push(sql`m.licence = ${query.licence}`);
      if (query.status) filters.push(sql`m.status = ${query.status}`);
      if (query.archived === true) filters.push(sql`m.archived_at IS NOT NULL`);
      if (query.archived === false) filters.push(sql`m.archived_at IS NULL`);
      if (query.expiringBefore) {
        filters.push(sql`m.expires_at < ${query.expiringBefore}::timestamptz`);
      }
      if (query.after) {
        filters.push(
          sql`(m.created_at, m.id) < (${query.after.createdAt}::timestamptz, ${query.after.id}::uuid)`,
        );
      }
      const rows = (await database.db.execute(sql`
        SELECT ${ITEM} FROM media_library m WHERE ${sql.join(filters, sql` AND `)}
         ORDER BY m.created_at DESC, m.id DESC LIMIT ${query.limit + 1}`)) as unknown as Row[];
      const page = rows.slice(0, query.limit);
      const counts = await usageCounts(
        database.db,
        page.map((r) => String(r.id)),
      );
      const last = page[page.length - 1];
      return {
        items: page.map((r) => itemOf(r, counts.get(String(r.id)) ?? 0)),
        nextCursor:
          rows.length > query.limit && last
            ? Buffer.from(
                JSON.stringify({
                  l: 'media',
                  v: [cursorInstant(last.created_at), String(last.id)],
                }),
              ).toString('base64url')
            : null,
      };
    },

    async read(id) {
      const row = await rowOf(database.db, id);
      const usage = (await mediaUsage(database.db, [id])).map(({ table, id: rowId, field }) => ({
        table,
        id: rowId,
        field,
      }));
      return { ...itemOf(row, usage.length), usage };
    },

    async patch(context, id, token, fields) {
      const keys = Object.keys(fields);
      if (keys.length === 0) {
        throw invalid([contentIssue('body', 'empty', 'Nothing to change')]);
      }
      return withAuditedAdminTx(database, context, async (tx, audit) => {
        const before = await rowOf(tx, id, true);
        if (String(before.version) !== token) {
          throw new ProblemError('precondition_failed', {
            detail: 'The resource changed since it was read.',
          });
        }
        const next = { ...before, ...fields } as Row;
        const issues = mediaIssues({
          kind: String(next.kind),
          alt_text_key: (next.alt_text_key as string | null) ?? null,
          decorative: next.decorative === true,
          licence: String(next.licence),
          licence_url: (next.licence_url as string | null) ?? null,
          licence_ref: (next.licence_ref as string | null) ?? null,
          consent_ref: (next.consent_ref as string | null) ?? null,
          model_release_ref: (next.model_release_ref as string | null) ?? null,
          is_real_member_or_model: next.is_real_member_or_model === true,
        });
        if (fields.dark_variant_id === id) {
          issues.push(contentIssue('dark_variant_id', 'invalid', 'Not the item itself'));
        }
        // P-1054 (TRX-830, M10 stage 1): a photo of a story whose consent was withdrawn stays
        // archived; the couple's withdrawal is not undone from the library. P-1187: a photo
        // promoted for the story counts too, even once dropped from its photo_ids.
        if (fields.archived === false && before.archived_at !== null) {
          const [withdrawn] = (await tx.execute(sql`
            SELECT 1 FROM stories s
             WHERE (s.image_id = ${id}::uuid OR ${id}::uuid = ANY (s.photo_ids)
                    OR s.id = (SELECT source_story_id FROM media_library WHERE id = ${id}::uuid))
               AND (s.consent_status = 'withdrawn' OR s.withdrawn_at IS NOT NULL
                    OR EXISTS (SELECT 1 FROM story_consents c
                                WHERE c.story_id = s.id AND c.withdrawn_at IS NOT NULL))
             LIMIT 1`)) as unknown as unknown[];
          if (withdrawn) {
            issues.push(
              contentIssue(
                'archived',
                'consent_withdrawn',
                'A story whose consent was withdrawn uses this photo, so it stays archived',
              ),
            );
          }
        }
        if (issues.length > 0) throw invalid(issues);
        const set: SQL[] = keys.map((f) => {
          const value = fields[f];
          if (f === 'archived') {
            return value === true
              ? sql`archived_at = coalesce(archived_at, now())`
              : sql`archived_at = NULL`;
          }
          if (f === 'focal_point') {
            const point = value as { x: number; y: number } | null;
            return point
              ? sql`focal_point = point(${point.x}, ${point.y})`
              : sql`focal_point = NULL`;
          }
          if (f === 'expires_at') return sql`expires_at = ${value as string | null}::timestamptz`;
          if (f === 'dark_variant_id') {
            return sql`dark_variant_id = ${value as string | null}::uuid`;
          }
          return sql`${sql.identifier(f)} = ${value as string | boolean | null}`;
        });
        try {
          await tx.execute(sql`
            UPDATE media_library
               SET ${sql.join(set, sql`, `)}, version = version + 1, updated_at = now()
             WHERE id = ${id}::uuid`);
        } catch (error) {
          asValidation(error);
        }
        const after = await rowOf(tx, id);
        const shown = (row: Row, f: string) =>
          f === 'archived'
            ? row.archived_at !== null
            : f === 'focal_point'
              ? row.focal_x === null
                ? null
                : `(${String(row.focal_x)},${String(row.focal_y)})`
              : (row[f] ?? null);
        await audit({
          action: MEDIA_UPDATE_ACTION,
          targetType: TARGET,
          targetId: id,
          before: Object.fromEntries(keys.map((f) => [f, shown(before, f)])),
          after: Object.fromEntries(keys.map((f) => [f, shown(after, f)])),
          plain: [...PLAIN, 'focal_point'],
        });
        return itemOf(after, (await usageCounts(tx, [id])).get(id) ?? 0);
      });
    },
  };
};

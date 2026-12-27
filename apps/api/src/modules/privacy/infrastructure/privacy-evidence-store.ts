import { linkHeaders } from '../../../platform/storage/link-headers';
import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import {
  clampDownloadSeconds,
  DEFAULT_UPLOAD_URL_SECONDS,
  verifyUpload,
  type ObjectStorage,
} from '../../../platform/storage';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import {
  ADMIN_URL_MAX_SECONDS,
  hasSignature,
  limitsOfKind,
  matchesSignature,
  parseUploadLimits,
  pdfEvidenceRefused,
  urlTtlSeconds,
} from '../../member-profile';
import type { RemoteConfigReader } from '../../platform-config';

// Privacy request evidence on PostgreSQL and object storage (P-0759; TRX-536; GAP-MOD16-58; MOD-16
// rule 28; coordinator rulings of 21 Dec 2026). The file is owned by the request (0222), never by
// a member. Uploads go to the quarantine bucket by a signed PUT, within the `evidence` limits of
// `media.upload.*` (as member evidence, P-0503); complete checks them as the member complete does
// (present with the declared size and type, the streamed SHA-256, the file's signature) and marks
// the row `processing`, which `privacy_evidence.process` picks up (the API cannot reach pg-boss,
// so the committed row is the job). A file is opened only through an audited 5-minute link to the
// clean copy in `originals`. Audit rows carry ids, types and sizes, never a key, a hash or a link.

export const EVIDENCE_UPLOAD_ACTION = 'privacy.evidence.upload';
export const EVIDENCE_VIEW_ACTION = 'privacy.evidence.view';
const TARGET = 'privacy_requests';
const PLAIN = ['evidence_id', 'mime_type', 'bytes', 'status'] as const;
const OPEN = new Set(['open', 'in_progress']);

type Row = Record<string, unknown>;
const rows = async (tx: Tx | Database['db'], query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as Row[];

export interface PrivacyEvidenceItem {
  id: string;
  mime_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' | 'application/pdf';
  bytes: number;
  status: 'quarantine' | 'processing' | 'active' | 'rejected' | 'deleted';
  listed: boolean;
  created_at: string;
  deleted_at: string | null;
}

export interface PrivacyEvidenceUpload {
  evidence_id: string;
  url: string;
  headers: Record<string, string>;
  expires_at: string;
}

export interface PrivacyEvidenceService {
  upload(
    context: AuditContext,
    requestId: string,
    input: { mimeType: string; bytes: number; sha256: string },
  ): Promise<PrivacyEvidenceUpload>;
  complete(requestId: string, evidenceId: string): Promise<PrivacyEvidenceItem>;
  list(requestId: string): Promise<PrivacyEvidenceItem[]>;
  view(
    context: AuditContext,
    requestId: string,
    evidenceId: string,
  ): Promise<{ url: string; expires_at: string }>;
}

export interface PrivacyEvidenceDeps {
  database: Database;
  config: Pick<RemoteConfigReader, 'get'>;
  /** Absent (no storage settings): every route answers 503 after its checks. */
  storage?: ObjectStorage;
  appEnv: string;
  logger: Logger;
}

const iso = (value: unknown) => new Date(value as string | Date).toISOString();

const itemOf = (row: Row): PrivacyEvidenceItem => ({
  id: row.id as string,
  mime_type: row.mime_type as PrivacyEvidenceItem['mime_type'],
  bytes: Number(row.bytes),
  status: row.status as PrivacyEvidenceItem['status'],
  listed: row.listed === true,
  created_at: iso(row.created_at),
  deleted_at: row.deleted_at ? iso(row.deleted_at) : null,
});

const ITEM = sql`e.id::text AS id, e.mime_type, e.bytes, e.status, e.created_at, e.deleted_at,
                 e.id = ANY (r.evidence_media_ids) AS listed`;

const mismatch = (cause: 'missing' | 'size_mismatch' | 'type_mismatch' | 'hash_mismatch') =>
  new ProblemError('upload_mismatch', { cause });

export const createPrivacyEvidenceService = (deps: PrivacyEvidenceDeps): PrivacyEvidenceService => {
  const { database } = deps;
  const storage = (): ObjectStorage => {
    if (!deps.storage) {
      throw new ProblemError(
        'dependency_unavailable',
        {
          detail: 'Evidence files are off: object storage is not set.',
        },
        { expected: true },
      );
    }
    return deps.storage;
  };

  /** The `evidence` limits of `media.upload.*`; 503 while an owner has not set them (P-0503). */
  const limits = async () => {
    const [types, sizes, ttl] = await Promise.all([
      deps.config.get('media.upload.mime_types'),
      deps.config.get('media.upload.max_bytes'),
      deps.config.get('media.upload.url_ttl_seconds'),
    ]);
    const parsed = parseUploadLimits(types, sizes);
    const own = parsed ? limitsOfKind(parsed, 'evidence') : null;
    if (!own) {
      throw new ProblemError(
        'dependency_unavailable',
        {
          detail: 'evidence upload limits are not set',
        },
        { expected: true },
      );
    }
    return { ...own, ttlSeconds: urlTtlSeconds(ttl, DEFAULT_UPLOAD_URL_SECONDS) };
  };

  const requestOf = async (tx: Tx | Database['db'], requestId: string, lock = false) => {
    const [row] = await rows(
      tx,
      sql`SELECT id::text AS id, status FROM privacy_requests WHERE id = ${requestId}::uuid
          ${lock ? sql`FOR UPDATE` : sql``}`,
    );
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  const evidenceOf = async (tx: Tx | Database['db'], requestId: string, evidenceId: string) => {
    const [row] = await rows(
      tx,
      sql`SELECT ${ITEM}, e.storage_key, e.sha256
            FROM privacy_evidence e JOIN privacy_requests r ON r.id = e.request_id
           WHERE e.id = ${evidenceId}::uuid AND e.request_id = ${requestId}::uuid`,
    );
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  const discard = async (key: string) => {
    try {
      await storage().delete({ bucket: 'quarantine', key });
    } catch (error) {
      deps.logger.warn('could not delete a mismatched evidence upload; it stays in quarantine', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    async upload(context, requestId, input) {
      const mimeType = input.mimeType.trim().toLowerCase();
      const own = await limits();
      if (!own.mimeTypes.includes(mimeType) || !hasSignature(mimeType)) {
        throw new ProblemError('validation', {
          errors: [
            { path: 'mime_type', code: 'not_allowed', message: 'This type is not accepted' },
          ],
        });
      }
      // GAP-MOD04-43: no PDF reaches a person until a sanitiser cleans it, as for member evidence.
      if (pdfEvidenceRefused(deps.appEnv, 'evidence', mimeType)) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'mime_type',
              code: 'not_allowed',
              message: 'PDF evidence is not accepted yet; send a photo of the document',
            },
          ],
        });
      }
      if (input.bytes > own.maxBytes) {
        throw new ProblemError('payload_too_large', { limit: own.maxBytes });
      }
      const store = storage();
      const id = await withAuditedAdminTx(database, context, async (tx, audit) => {
        const request = await requestOf(tx, requestId, true);
        if (!OPEN.has(request.status as string)) {
          throw new ProblemError('illegal_state', { detail: 'This request is closed.' });
        }
        const [row] = await rows(
          tx,
          sql`INSERT INTO privacy_evidence (id, request_id, storage_key, mime_type, bytes, sha256,
                                            uploaded_by)
              SELECT v.id, ${requestId}::uuid, 'privacy/' || ${requestId} || '/' || v.id,
                     ${mimeType}, ${input.bytes}, ${input.sha256},
                     ${context.actorKind === 'admin' ? sql`${context.adminId}::uuid` : sql`NULL`}
                FROM (SELECT uuid_v7() AS id) v
              RETURNING id::text AS id`,
        );
        const evidenceId = row!.id as string;
        await audit({
          action: EVIDENCE_UPLOAD_ACTION,
          targetType: TARGET,
          targetId: requestId,
          before: null,
          after: { evidence_id: evidenceId, mime_type: mimeType, bytes: input.bytes },
          plain: PLAIN,
        });
        return evidenceId;
      });
      const upload = store.presignUpload(
        { key: `privacy/${requestId}/${id}`, contentType: mimeType, bytes: input.bytes },
        { expiresInSeconds: own.ttlSeconds },
      );
      return {
        evidence_id: id,
        url: upload.url,
        headers: { ...upload.headers, 'Content-Length': String(input.bytes) },
        expires_at: upload.expiresAt.toISOString(),
      };
    },

    async complete(requestId, evidenceId) {
      const row = await evidenceOf(database.db, requestId, evidenceId);
      if (row.status !== 'quarantine') return itemOf(row);
      const store = storage();
      const own = await limits();
      const key = row.storage_key as string;
      const declaration = { key, contentType: row.mime_type as string, bytes: Number(row.bytes) };
      const check = await verifyUpload(store, declaration);
      if (!check.ok) {
        if (check.reason !== 'missing') await discard(key);
        throw mismatch(check.reason);
      }
      const digest = await store.digest(
        { bucket: 'quarantine', key },
        { maxBytes: Math.max(own.maxBytes, declaration.bytes) },
      );
      if (digest.outcome === 'missing') throw mismatch('missing');
      if (digest.outcome === 'too_large' || digest.bytes !== declaration.bytes) {
        await discard(key);
        throw mismatch('size_mismatch');
      }
      if (digest.sha256 !== row.sha256) {
        await discard(key);
        throw mismatch('hash_mismatch');
      }
      if (!matchesSignature(declaration.contentType, digest.head)) {
        await discard(key);
        throw mismatch('type_mismatch');
      }
      // The committed `processing` row is the job (`privacy_evidence.process`); a second complete
      // finds the row moved on and answers its state.
      await database.db.execute(sql`
        UPDATE privacy_evidence SET status = 'processing'
         WHERE id = ${evidenceId}::uuid AND status = 'quarantine'`);
      return itemOf(await evidenceOf(database.db, requestId, evidenceId));
    },

    async list(requestId) {
      await requestOf(database.db, requestId);
      const found = await rows(
        database.db,
        sql`SELECT ${ITEM}
              FROM privacy_evidence e JOIN privacy_requests r ON r.id = e.request_id
             WHERE e.request_id = ${requestId}::uuid
             ORDER BY e.created_at, e.id`,
      );
      return found.map(itemOf);
    },

    async view(context, requestId, evidenceId) {
      // P-0995: the link lives `storage.download_url_seconds` (migration 0281), else 5 minutes.
      const seconds = clampDownloadSeconds(
        (await deps.config.get('storage.download_url_seconds')) ?? ADMIN_URL_MAX_SECONDS,
      );
      return withAuditedAdminTx(database, context, async (tx, audit) => {
        const row = await evidenceOf(tx, requestId, evidenceId);
        if (row.status === 'deleted' || row.status === 'rejected') {
          throw new ProblemError('illegal_state', {
            detail:
              row.status === 'deleted'
                ? 'This file was purged under the retention rule.'
                : 'This file could not be processed.',
          });
        }
        if (row.status !== 'active') {
          throw new ProblemError('media_not_ready', {
            detail: 'The file has not been processed yet; only a processed file is opened.',
          });
        }
        const link = storage().presignDownload(
          { bucket: 'originals', key: row.storage_key as string },
          // P-1055 (TRX-831): the link answers with the type the file was accepted as.
          { expiresInSeconds: seconds, ...linkHeaders(row.mime_type as string) },
        );
        await audit({
          action: EVIDENCE_VIEW_ACTION,
          targetType: TARGET,
          targetId: requestId,
          before: null,
          after: { evidence_id: evidenceId },
          plain: PLAIN,
        });
        return { url: link.url, expires_at: link.expiresAt.toISOString() };
      });
    },
  };
};

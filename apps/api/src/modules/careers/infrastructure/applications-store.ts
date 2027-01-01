import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { ProblemError } from '../../../platform/errors';
import { DEFAULT_DOWNLOAD_URL_SECONDS, type ObjectStorage } from '../../../platform/storage/port';

// The admin's job applications (MOD-15-API-09 part a, P-0859; TRX-633; [ADM A29]; MOD-15 rule 20)
// on the admin API's login. `job_applications` has no version column: an application's `ETag` is a
// digest of what an edit may change (status and notes), so an edit made since the read is a 412.
// A CV opens only by a signed, short-lived download of a clean upload, served as an attachment,
// and only while the stored object is still the file the scan passed (P-1053).

export interface ApplicationRow {
  id: string;
  job_id: string;
  reference: string;
  full_name: string;
  email_masked: string;
  current_location: string | null;
  right_to_work: string | null;
  status: string;
  consent_at: string;
  consent_future_roles: boolean;
  retention_until: string | null;
  created_at: string;
  cv_scan_status: string | null;
  internal_notes: string | null;
  version: string;
}

export interface ApplicationsStore {
  /** Null when the job does not exist; else one page newest first and the next cursor. */
  list(
    jobId: string,
    query: { limit: number; status?: string; after?: { createdAt: string; id: string } },
  ): Promise<{ items: ApplicationRow[]; next: { createdAt: string; id: string } | null } | null>;
  patch(
    context: AuditContext,
    id: string,
    token: string,
    change: { status?: string; internal_notes?: string | null },
  ): Promise<ApplicationRow>;
  /** The signed download of a clean CV; problems for anything else. */
  openCv(context: AuditContext, id: string): Promise<{ url: string; expiresAt: Date }>;
}

const ROW = sql`a.id::text AS id, a.job_id::text AS job_id, a.reference, a.full_name,
  left(a.email::text, 1) || '***' || substr(a.email::text, strpos(a.email::text, '@')) AS email_masked,
  a.current_location, a.right_to_work, a.status, to_char(a.consent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS consent_at,
  a.consent_future_roles,
  to_char(a.retention_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS retention_until,
  to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  u.scan_status AS cv_scan_status, a.internal_notes,
  left(md5(a.status || '|' || coalesce(a.internal_notes, '')), 16) AS version,
  a.created_at::text AS cursor_at`;

type Raw = ApplicationRow & { cursor_at: string };
const clean = ({ cursor_at: _cursor, ...row }: Raw): ApplicationRow => row;

const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

/**
 * Whether the web upload at `key` in quarantine is still the file its scan recorded (P-1053,
 * TRX-829): a HEAD on its size, then a streamed SHA-256 (the storage digest `complete` uses) against
 * the recorded hash. A missing object, or a clean mark with no size or hash, does not match.
 */
export const matchesScan = async (
  storage: Pick<ObjectStorage, 'head' | 'digest'>,
  key: string,
  recorded: { bytes: number | string | null; sha256: string | null },
): Promise<boolean> => {
  const bytes = Number(recorded.bytes);
  if (recorded.sha256 === null || !Number.isSafeInteger(bytes) || bytes <= 0) return false;
  const ref = { bucket: 'quarantine' as const, key };
  const stored = await storage.head(ref);
  if (!stored || stored.bytes !== bytes) return false;
  const digest = await storage.digest(ref, { maxBytes: bytes });
  return digest.outcome === 'hashed' && digest.bytes === bytes && digest.sha256 === recorded.sha256;
};

interface CvRow {
  reference: string;
  storage_key: string | null;
  mime_type: string | null;
  scan_status: string | null;
  bytes: number | null;
  sha256: string | null;
}

/** The application's CV: its reference, where it is stored, and what its scan recorded. */
const cvRow = async (db: Pick<Tx, 'execute'>, id: string): Promise<CvRow> => {
  const [row] = (await db.execute(sql`
    SELECT a.reference, u.storage_key, u.mime_type, u.scan_status, u.bytes,
           encode(u.sha256, 'hex') AS sha256
      FROM job_applications a LEFT JOIN web_uploads u ON u.id = a.cv_upload_id
     WHERE a.id = ${id}::uuid`)) as unknown as CvRow[];
  if (!row) throw new ProblemError('not_found');
  return row;
};

/** A CV that may be opened: stored, and clean by its scan; else 409 media_not_ready. */
const cvReady = (row: CvRow): CvRow & { storage_key: string } => {
  if (!row.storage_key || row.scan_status !== 'clean') {
    throw new ProblemError('media_not_ready', {
      detail:
        row.scan_status === 'pending'
          ? 'The CV has not been scanned; until the real scanner runs it stays closed (GAP-MOD14-37).'
          : 'The CV did not pass its scan.',
    });
  }
  return row as CvRow & { storage_key: string };
};

export const postgresApplicationsStore = (
  database: Database,
  storage: ObjectStorage | null,
  /**
   * Reads `storage.download_url_seconds`, the life of a CV download link (P-0995; it was a fixed
   * 120 s with no source, coordinator, 25 Dec 2026); the port's 300 s without it.
   */
  linkSeconds?: () => Promise<number>,
): ApplicationsStore => {
  const readOne = async (tx: Database['db'], id: string, lock = false) => {
    const [row] = (await tx.execute(sql`
      SELECT ${ROW} FROM job_applications a LEFT JOIN web_uploads u ON u.id = a.cv_upload_id
       WHERE a.id = ${id}::uuid ${lock ? sql`FOR UPDATE OF a` : sql``}`)) as unknown as Raw[];
    return row ? clean(row) : null;
  };

  return {
    async list(jobId, query) {
      const [job] = (await database.db.execute(sql`
        SELECT 1 AS found FROM careers_jobs WHERE id = ${jobId}::uuid`)) as unknown as unknown[];
      if (!job) return null;
      const status = query.status ? sql`AND a.status = ${query.status}` : sql``;
      const after = query.after
        ? sql`AND (a.created_at, a.id) < (${query.after.createdAt}::timestamptz, ${query.after.id}::uuid)`
        : sql``;
      const rows = (await database.db.execute(sql`
        SELECT ${ROW} FROM job_applications a LEFT JOIN web_uploads u ON u.id = a.cv_upload_id
         WHERE a.job_id = ${jobId}::uuid ${status} ${after}
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ${query.limit + 1}`)) as unknown as Raw[];
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        items: page.map(clean),
        next: rows.length > query.limit && last ? { createdAt: last.cursor_at, id: last.id } : null,
      };
    },

    patch: (context, id, token, change) =>
      withAuditedAdminTx(database, context, async (tx, audit) => {
        const before = await readOne(tx as unknown as Database['db'], id, true);
        if (!before) throw new ProblemError('not_found');
        if (before.version !== token) {
          throw new ProblemError('precondition_failed', {
            detail: 'The resource changed since it was read.',
          });
        }
        await tx.execute(sql`
          UPDATE job_applications
             SET status = coalesce(${change.status ?? null}, status),
                 internal_notes = CASE WHEN ${change.internal_notes !== undefined}
                                       THEN ${change.internal_notes ?? null} ELSE internal_notes END
           WHERE id = ${id}::uuid`);
        const after = (await readOne(tx as unknown as Database['db'], id))!;
        await audit({
          action: 'cms.application.update',
          targetType: 'job_applications',
          targetId: id,
          before: { status: before.status, internal_notes: before.internal_notes },
          after: { status: after.status, internal_notes: after.internal_notes },
          plain: ['status'],
        });
        return after;
      }),

    async openCv(context, id) {
      if (!storage) throw new ProblemError('dependency_unavailable');
      const seconds = linkSeconds ? await linkSeconds() : DEFAULT_DOWNLOAD_URL_SECONDS;
      // P-1394 (TRX-1169; coordinator, 1 Jan 2027): the stored object is read from R2 (HEAD, then a
      // GET it hashes) with no transaction open. P-1053: it must still be the file the scan passed,
      // its size and SHA-256 as recorded with the clean mark, or nothing is signed.
      const checked = cvReady(await cvRow(database.db, id));
      if (!(await matchesScan(storage, checked.storage_key, checked))) {
        throw new ProblemError('media_not_ready', {
          detail: 'The stored CV is not the file that was scanned; it stays closed.',
        });
      }
      return withAuditedAdminTx(database, context, async (tx, audit) => {
        // The row again, in the transaction that audits the opening: what was hashed is what is
        // signed, or the CV stays closed.
        const row = cvReady(await cvRow(tx, id));
        if (
          row.storage_key !== checked.storage_key ||
          row.sha256 !== checked.sha256 ||
          Number(row.bytes) !== Number(checked.bytes)
        ) {
          throw new ProblemError('media_not_ready', {
            detail: 'The stored CV is not the file that was scanned; it stays closed.',
          });
        }
        await audit({
          action: 'cms.application.cv_open',
          targetType: 'job_applications',
          targetId: id,
          revealed: ['cv'],
        });
        const extension = EXTENSIONS[row.mime_type ?? ''] ?? 'bin';
        const download = storage.presignDownload(
          { bucket: 'quarantine', key: row.storage_key },
          {
            expiresInSeconds: seconds,
            responseContentType: row.mime_type ?? 'application/octet-stream',
            responseContentDisposition: `attachment; filename="${row.reference}.${extension}"`,
          },
        );
        return { url: download.url, expiresAt: download.expiresAt };
      });
    },
  };
};

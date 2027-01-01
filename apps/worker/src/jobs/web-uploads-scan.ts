import { allowIdleSql, type Database } from '@1minitman/db';
import { createHash } from 'node:crypto';
import { stripJpegMetadata } from '../media/placeholders';
import { defineJob, DEFAULT_JOB_EXPIRY_MS } from '../platform/job';
import { documentProblem } from '../media/document-check';
import { matchesDeclaredType } from '../web-uploads/magic-bytes';
import type { UploadScanner } from '../web-uploads/scanner';
import {
  openWebUploadStore,
  uuidList,
  type WebUploadObjectStore,
  type WebUploadStorage,
} from '../web-uploads/storage';

// `web_uploads.scan` (MOD-14-WRK-01, P-0567; TRX-352; plan rule 20, [WEB §3.12], GAP-MOD14-15;
// coordinator, 15 Dec 2026): every 5 minutes, not destructive, may be run now. Pending website
// uploads, oldest first, each claimed in its own transaction (FOR UPDATE SKIP LOCKED):
//   * no object yet: left pending (the file never arrived; `web_uploads.purge` clears the row);
//   * first bytes not those of the declared type: `rejected_type`, in every environment;
//   * else the scanner port decides: `unavailable` leaves the row pending for the next sweep,
//     `infected` marks it (the purge deletes it at once), `clean` marks it clean. A clean JPEG
//     loses its metadata outside production (the placeholder strip; the owner-reserved image PR
//     re-encodes, DEC-036). A clean upload attached to a contact submission is listed in that
//     submission's `attachment_ids` in the same transaction, once (GAP-MOD14-33).
// Logs counts only: no id, key or file name.

/** Uploads listed per query; each is claimed in its own transaction. */
export const SCAN_BATCH = 50;

export type ScanResult =
  'clean' | 'infected' | 'rejected_type' | 'unavailable' | 'missing' | 'taken';

export interface ScanOutcome {
  clean: number;
  infected: number;
  rejectedType: number;
  /** Left pending: the scanner could not decide. */
  unavailable: number;
  /** Left pending: no object in the bucket. */
  missing: number;
}

export interface ScanOptions {
  scanner: UploadScanner;
  appEnv: string;
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these uploads and no others (the suites share a database). */
  onlyIds?: readonly string[];
}

interface PendingRow {
  storage_key: string;
  mime_type: string;
  attached_to_type: string | null;
  attached_to_id: string | null;
}

/** One upload, in its own transaction. Answers what became of it. */
export const scanUpload = (
  database: Database,
  store: WebUploadObjectStore,
  id: string,
  { scanner, appEnv, signal }: Pick<ScanOptions, 'scanner' | 'appEnv' | 'signal'>,
): Promise<ScanResult> =>
  database.sql.begin(async (tx): Promise<ScanResult> => {
    // P-1397 (TRX-1172): the worker login's idle limit (120 s) would end a stalled R2 call.
    await allowIdleSql(
      tx,
      DEFAULT_JOB_EXPIRY_MS,
      'R2 read, scan and write inside the transaction, no per-call timeout yet (P-1406 moves them out)',
    );
    const [row] = await tx<PendingRow[]>`
      SELECT storage_key, mime_type, attached_to_type, attached_to_id::text AS attached_to_id
        FROM web_uploads
       WHERE id = ${id}::uuid AND scan_status = 'pending'
       FOR UPDATE SKIP LOCKED`;
    if (!row) return 'taken';
    const options = signal ? { signal } : {};
    const bytes = await store.get(row.storage_key, options);
    if (!bytes) return 'missing';
    // P-1055 (TRX-831): a PDF or DOCX that carries anything that runs, acts, fetches or embeds
    // (or that the check cannot read through) is refused as not a clean file of its type.
    if (
      !matchesDeclaredType(bytes, row.mime_type) ||
      documentProblem(row.mime_type, bytes) !== null
    ) {
      await tx`UPDATE web_uploads SET scan_status = 'rejected_type', scanned_at = now()
                WHERE id = ${id}::uuid`;
      return 'rejected_type';
    }
    const verdict = await scanner.scan({ bytes, mimeType: row.mime_type });
    if (verdict === 'unavailable') return 'unavailable';
    if (verdict === 'infected') {
      await tx`UPDATE web_uploads SET scan_status = 'infected', scanned_at = now()
                WHERE id = ${id}::uuid`;
      return 'infected';
    }
    // Rule 20: an image is usable only with its metadata gone. Production has no re-encoder yet
    // (`sharp`, DEC-036), so an image there stays pending even when the scanner says clean: a real
    // scanner landing first must not open a photo with its GPS data (review of #558; GAP-MOD14-37).
    if (appEnv === 'production' && row.mime_type.startsWith('image/')) return 'unavailable';
    const strip = row.mime_type === 'image/jpeg';
    // The stored object is what staff will open: its size and SHA-256 are recorded with the clean
    // mark, after any rewrite (GAP-MOD14-40; coordinator, 15 Dec 2026).
    const stored = strip ? stripJpegMetadata(bytes) : bytes;
    // P-1055 (TRX-831): a JPEG whose segments cannot be read is refused, never kept unstripped.
    if (!stored) {
      await tx`UPDATE web_uploads SET scan_status = 'rejected_type', scanned_at = now()
                WHERE id = ${id}::uuid`;
      return 'rejected_type';
    }
    if (strip) await store.put(row.storage_key, stored, row.mime_type, options);
    const sha256 = createHash('sha256').update(stored).digest();
    await tx`UPDATE web_uploads
                SET scan_status = 'clean', scanned_at = now(),
                    exif_stripped = exif_stripped OR ${strip}::boolean,
                    bytes = ${stored.byteLength}::int, sha256 = ${sha256}
              WHERE id = ${id}::uuid`;
    if (row.attached_to_type === 'contact_submissions') {
      await tx`UPDATE contact_submissions SET attachment_ids = array_append(attachment_ids, ${id}::uuid)
                WHERE id = ${row.attached_to_id}::uuid AND NOT (${id}::uuid = ANY (attachment_ids))`;
    }
    return 'clean';
  });

/** Sweeps every pending upload once; a run never takes the same upload twice. */
export const scanPendingUploads = async (
  database: Database,
  store: WebUploadObjectStore,
  options: ScanOptions,
): Promise<ScanOutcome> => {
  const { batchSize = SCAN_BATCH, signal } = options;
  const outcome: ScanOutcome = {
    clean: 0,
    infected: 0,
    rejectedType: 0,
    unavailable: 0,
    missing: 0,
  };
  const scope = uuidList(options.onlyIds);
  const seen: string[] = [];
  for (;;) {
    if (signal?.aborted) break;
    const due = await database.sql<{ id: string }[]>`
      SELECT id::text AS id FROM web_uploads
       WHERE scan_status = 'pending'
         AND NOT (id = ANY (${uuidList(seen)}::uuid[]))
         AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
       ORDER BY created_at, id
       LIMIT ${batchSize}`;
    for (const { id } of due) {
      if (signal?.aborted) break;
      seen.push(id);
      const result = await scanUpload(database, store, id, options);
      if (result === 'rejected_type') outcome.rejectedType += 1;
      else if (result !== 'taken') outcome[result] += 1;
    }
    if (due.length < batchSize) break;
  }
  return outcome;
};

export interface WebUploadsScanDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => WebUploadStorage;
  scanner: UploadScanner;
  appEnv: string;
  /** Tests only: as `ScanOptions.onlyIds`. */
  onlyIds?: readonly string[];
}

export const createWebUploadsScan = (deps: WebUploadsScanDeps) =>
  defineJob({
    name: 'web_uploads.scan',
    async handle(_payload, { database, logger, signal }) {
      const store = openWebUploadStore('web_uploads.scan', deps.storage(), deps.appEnv, logger);
      if (!store) return;
      const outcome = await scanPendingUploads(database, store, {
        scanner: deps.scanner,
        appEnv: deps.appEnv,
        ...(signal ? { signal } : {}),
        ...(deps.onlyIds ? { onlyIds: deps.onlyIds } : {}),
      });
      logger.info('web uploads scanned', {
        clean: outcome.clean,
        infected: outcome.infected,
        rejected_type: outcome.rejectedType,
        unavailable: outcome.unavailable,
        missing: outcome.missing,
      });
    },
  });

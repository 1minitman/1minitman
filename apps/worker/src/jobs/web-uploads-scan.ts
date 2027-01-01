import { readVendorTimeoutSql, type Database } from '@1minitman/db';
import { createHash } from 'node:crypto';
import { bounded } from './evidence-purge';
import {
  deleteListedWith,
  listObjectDeletionsSql,
  r2DeleteTimeoutMs,
} from '../media/object-deletions';
import { stripJpegMetadata } from '../media/placeholders';
import { defineJob } from '../platform/job';
import { quarantineObjects, storeRemover } from '../web-uploads/deletions';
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
// uploads, oldest first. P-1406 (TRX-1181): each is read, checked, scanned and (a JPEG) rewritten
// with no transaction open, every storage call bounded (`vendors.r2.digest_timeout_ms`, a whole
// object each way); its result is then written in one short transaction that locks the row (FOR
// UPDATE SKIP LOCKED) and writes only while it is still pending under the same key. Taken
// meanwhile, it answers `taken`; purged meanwhile after a rewrite, the rewritten object is listed in
// media_object_deletions (`web_uploads_purge`, the purge's delete undone) and deleted again:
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
  /** Tests only: the bound on one whole-object read or write; otherwise the digest key. */
  transferTimeoutMs?: number;
  /** Tests only: the bound on one storage delete; otherwise `vendors.r2.timeout_ms`. */
  deleteTimeoutMs?: number;
  /** Tests only: runs after the storage calls and before the result's transaction. */
  beforeWrite?: () => Promise<void>;
}

type Bounds = { transferMs: number; deleteMs: number };

interface PendingRow {
  storage_key: string;
  mime_type: string;
  attached_to_type: string | null;
  attached_to_id: string | null;
}

/** What the storage calls decided, before it is written. */
type Decision =
  | { result: 'rejected_type' | 'infected'; rewritten: false }
  | { result: 'clean'; rewritten: boolean; strip: boolean; bytes: number; sha256: Buffer };

/**
 * The result's transaction: locks the row, still pending under the same key, and writes `decision`.
 * Answers `taken` when the row changed meanwhile, with `purged` when it is gone altogether.
 */
const writeDecision = (
  database: Database,
  id: string,
  row: PendingRow,
  decision: Decision,
): Promise<{ result: ScanResult; purged: boolean }> =>
  database.sql.begin(async (tx) => {
    const [still] = await tx<{ id: string }[]>`
      SELECT id::text AS id FROM web_uploads
       WHERE id = ${id}::uuid AND scan_status = 'pending' AND storage_key = ${row.storage_key}
       FOR UPDATE SKIP LOCKED`;
    if (!still) {
      const [exists] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM web_uploads WHERE storage_key = ${row.storage_key}`;
      const purged = (exists?.n ?? 0) === 0;
      // A rewrite put the object back after a purge deleted it: listed, deleted again below.
      if (purged && decision.rewritten) {
        await listObjectDeletionsSql(tx, 'web_uploads_purge', quarantineObjects([row.storage_key]));
      }
      return { result: 'taken' as const, purged };
    }
    if (decision.result !== 'clean') {
      await tx`UPDATE web_uploads SET scan_status = ${decision.result}, scanned_at = now()
                WHERE id = ${id}::uuid`;
      return { result: decision.result, purged: false };
    }
    await tx`UPDATE web_uploads
                SET scan_status = 'clean', scanned_at = now(),
                    exif_stripped = exif_stripped OR ${decision.strip}::boolean,
                    bytes = ${decision.bytes}::int, sha256 = ${decision.sha256}
              WHERE id = ${id}::uuid`;
    if (row.attached_to_type === 'contact_submissions') {
      await tx`UPDATE contact_submissions SET attachment_ids = array_append(attachment_ids, ${id}::uuid)
                WHERE id = ${row.attached_to_id}::uuid AND NOT (${id}::uuid = ANY (attachment_ids))`;
    }
    return { result: 'clean' as const, purged: false };
  });

/** The bounds a run uses: the digest key for whole-object transfers, the R2 key for deletes. */
const boundsOf = async (
  database: Database,
  options: Pick<ScanOptions, 'transferTimeoutMs' | 'deleteTimeoutMs'>,
): Promise<Bounds> => ({
  transferMs:
    options.transferTimeoutMs ??
    (await readVendorTimeoutSql(database.sql, 'vendors.r2.digest_timeout_ms')),
  deleteMs: await r2DeleteTimeoutMs(database, options.deleteTimeoutMs),
});

/** One upload, with no transaction open while storage or the scanner is called. */
export const scanUpload = async (
  database: Database,
  store: WebUploadObjectStore,
  id: string,
  options: Pick<ScanOptions, 'scanner' | 'appEnv' | 'signal' | 'beforeWrite'> & {
    bounds?: Bounds;
  } & Pick<ScanOptions, 'transferTimeoutMs' | 'deleteTimeoutMs'>,
): Promise<ScanResult> => {
  const { scanner, appEnv, signal } = options;
  const limits = options.bounds ?? (await boundsOf(database, options));
  const [row] = await database.sql<PendingRow[]>`
    SELECT storage_key, mime_type, attached_to_type, attached_to_id::text AS attached_to_id
      FROM web_uploads
     WHERE id = ${id}::uuid AND scan_status = 'pending'`;
  if (!row) return 'taken';
  const bytes = await bounded(
    (bound) => store.get(row.storage_key, { signal: bound }),
    limits.transferMs,
    signal,
  );
  if (!bytes) return 'missing';
  const decide = async (): Promise<Decision | 'unavailable'> => {
    // P-1055 (TRX-831): a PDF or DOCX that carries anything that runs, acts, fetches or embeds
    // (or that the check cannot read through) is refused as not a clean file of its type.
    if (
      !matchesDeclaredType(bytes, row.mime_type) ||
      documentProblem(row.mime_type, bytes) !== null
    ) {
      return { result: 'rejected_type', rewritten: false };
    }
    const verdict = await scanner.scan({ bytes, mimeType: row.mime_type });
    if (verdict === 'unavailable') return 'unavailable';
    if (verdict === 'infected') return { result: 'infected', rewritten: false };
    // Rule 20: an image is usable only with its metadata gone. Production has no re-encoder yet
    // (`sharp`, DEC-036), so an image there stays pending even when the scanner says clean: a real
    // scanner landing first must not open a photo with its GPS data (review of #558; GAP-MOD14-37).
    if (appEnv === 'production' && row.mime_type.startsWith('image/')) return 'unavailable';
    const strip = row.mime_type === 'image/jpeg';
    // The stored object is what staff will open: its size and SHA-256 are recorded with the clean
    // mark, after any rewrite (GAP-MOD14-40; coordinator, 15 Dec 2026).
    const stored = strip ? stripJpegMetadata(bytes) : bytes;
    // P-1055 (TRX-831): a JPEG whose segments cannot be read is refused, never kept unstripped.
    if (!stored) return { result: 'rejected_type', rewritten: false };
    if (strip) {
      await bounded(
        (bound) => store.put(row.storage_key, stored, row.mime_type, { signal: bound }),
        limits.transferMs,
        signal,
      );
    }
    const sha256 = createHash('sha256').update(stored).digest();
    return { result: 'clean', rewritten: strip, strip, bytes: stored.byteLength, sha256 };
  };
  const decision = await decide();
  if (decision === 'unavailable') return 'unavailable';
  await options.beforeWrite?.();
  const written = await writeDecision(database, id, row, decision);
  if (written.purged && decision.rewritten) {
    await deleteListedWith(
      database,
      storeRemover(store),
      quarantineObjects([row.storage_key]),
      limits.deleteMs,
      signal,
    );
  }
  return written.result;
};

/** Sweeps every pending upload once; a run never takes the same upload twice. */
export const scanPendingUploads = async (
  database: Database,
  store: WebUploadObjectStore,
  options: ScanOptions,
): Promise<ScanOutcome> => {
  const { batchSize = SCAN_BATCH, signal } = options;
  const limits = await boundsOf(database, options);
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
      const result = await scanUpload(database, store, id, { ...options, bounds: limits });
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

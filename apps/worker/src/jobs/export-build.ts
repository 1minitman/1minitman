import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withWorkerTx, type Database } from '@1minitman/db';
import { deleteObject, getObjectBytes, putObject, type ObjectTarget } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import type { ExportStorage } from '../exports/settings';
import type { MediaStorage } from '../media/settings';
import {
  Pseudonyms,
  readMatches,
  readMessages,
  readPayments,
  readPhotos,
  readProfile,
  readme,
} from '../member-exports/manifest';
import { ArchiveTooLarge, bytesOf, writeArchive, type ArchiveEntry } from '../member-exports/zip';
import { defineJob } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';

/** How long a claim holds a member export (as TRX-118): an older `building` row is claimed again. */
export const MEMBER_EXPORT_LEASE_MS = 30 * 60_000;
/** pg-boss expiry, kept under the lease so a timed-out run never overlaps its own reclaim. */
export const MEMBER_EXPORT_EXPIRE_SECONDS = 25 * 60;
/** The link life key (0001, bounded 1..7 by 0197): the file is reachable this many days. */
export const LINK_DAYS_KEY = 'export.link_valid_days';

/** The archive's key in the `exports` bucket; the admin exports use other prefixes. */
export const memberExportKey = (exportId: string) => `data-exports/${exportId}.zip`;

export interface ExportBuildDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => ExportStorage;
  media: () => MediaStorage;
  now?: () => Date;
  /**
   * Tests only: runs after the archive is stored and before the claim is ended, the window in
   * which an erasure can delete the row (P-0708). Never set in production wiring.
   */
  beforeFinish?: () => Promise<void>;
  /**
   * Tests only (P-1460): claims among these rows alone, so a test never takes a row another suite
   * left due on a shared database. Set only by test code, never from settings; absent, every row.
   */
  onlyIds?: readonly string[];
}

interface Claim {
  id: string;
  userId: string;
  claimedAt: Date;
}

/**
 * Claims one member export in one short transaction: a `requested` row, or a `building` row whose
 * claim is older than the lease. Claiming clears what a failed earlier build left (the API's retry
 * moves `failed` back to `requested` without clearing them). `held` rows wait for identity
 * (GAP-MOD16-39) and are never claimed.
 */
export const claimMemberExport = async (
  database: Database,
  at: Date,
  onlyIds?: readonly string[],
): Promise<Claim | null> =>
  withWorkerTx(database, async (tx) => {
    const stale = new Date(at.getTime() - MEMBER_EXPORT_LEASE_MS);
    const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
    const [row] = (await tx.execute(sql`
      UPDATE data_export_requests
         SET status = 'building', claimed_at = ${at.toISOString()}::timestamptz, storage_key = NULL, bytes = NULL,
             ready_at = NULL, link_expires_at = NULL, error = NULL
       WHERE id = (SELECT id FROM data_export_requests
                    WHERE (status = 'requested'
                       OR (status = 'building' AND (claimed_at IS NULL OR claimed_at < ${stale.toISOString()}::timestamptz)))
                      AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
                    ORDER BY requested_at, id
                    LIMIT 1
                      FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, user_id::text AS user_id, claimed_at`)) as unknown as {
      id: string;
      user_id: string;
      claimed_at: Date | string;
    }[];
    return row ? { id: row.id, userId: row.user_id, claimedAt: new Date(row.claimed_at) } : null;
  });

/** Ends the claim, only while it is still ours. Answers whether it was. */
const finish = (
  database: Database,
  claim: Claim,
  values: { storageKey: string; bytes: number; readyAt: Date; linkExpiresAt: Date },
) =>
  withWorkerTx(database, async (tx) => {
    const ended = (await tx.execute(sql`
      UPDATE data_export_requests
         SET status = 'ready', storage_key = ${values.storageKey}, bytes = ${values.bytes},
             ready_at = ${values.readyAt.toISOString()}::timestamptz,
             link_expires_at = ${values.linkExpiresAt.toISOString()}::timestamptz, error = NULL
       WHERE id = ${claim.id}::uuid AND status = 'building' AND claimed_at = ${claim.claimedAt.toISOString()}::timestamptz
      RETURNING id`)) as unknown as unknown[];
    return ended.length === 1;
  });

const fail = async (database: Database, claim: Claim, error: string, logger: Logger) => {
  const ended = await withWorkerTx(
    database,
    async (tx) =>
      (
        (await tx.execute(sql`
        UPDATE data_export_requests SET status = 'failed', error = ${error}
         WHERE id = ${claim.id}::uuid AND status = 'building' AND claimed_at = ${claim.claimedAt.toISOString()}::timestamptz
        RETURNING id`)) as unknown as unknown[]
      ).length === 1,
  );
  if (ended) logger.warn('member export failed', { export_id: claim.id, error });
  return ended;
};

const linkDays = async (database: Database): Promise<number> => {
  const [row] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${LINK_DAYS_KEY}`;
  const days = row?.value;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 7) {
    throw new Error(`${LINK_DAYS_KEY} must be a whole number of days from 1 to 7`);
  }
  return days;
};

const json = (value: unknown) => bytesOf(`${JSON.stringify(value, null, 2)}\n`);

/** The archive's entries, read file by file; photos are fetched one at a time as they are written. */
async function* entriesOf(
  database: Database,
  memberId: string,
  variants: ObjectTarget,
  at: Date,
  signal: AbortSignal | undefined,
): AsyncGenerator<ArchiveEntry> {
  const people = new Pseudonyms();
  yield { name: 'profile.json', chunks: json(await readProfile(database, memberId)) };
  const photos = await readPhotos(database, memberId);
  yield { name: 'photos.json', chunks: json(photos.map((photo) => photo.meta)) };
  for (const photo of photos) {
    yield {
      name: String(photo.meta.file),
      chunks: async function* () {
        const bytes = photo.variantKey
          ? await getObjectBytes(variants, photo.variantKey, signal ? { signal } : {})
          : null;
        // A photo the archive lists but storage no longer holds fails the export, so nothing
        // listed is ever silently missing; the admin retry builds it again.
        if (!bytes) throw new Error('photo_missing');
        yield bytes;
      },
    };
  }
  yield { name: 'matches.json', chunks: json(await readMatches(database, memberId, people)) };
  yield { name: 'messages.json', chunks: json(await readMessages(database, memberId, people)) };
  yield { name: 'payments.json', chunks: json(await readPayments(database, memberId)) };
  yield { name: 'README.txt', chunks: bytesOf(readme(at, people.count)) };
}

/**
 * `export.build` (MOD-16-WRK-01, P-0691; TRX-468; MOD-16 rules 11 and 12; 1MM-DB-06 §8). Every
 * minute (migration 0207): claims one member export, writes the member's archive to a temporary
 * file (manifest.ts; fflate, entries stored), PUTs it to the `exports` bucket and marks the row
 * `ready` with `link_expires_at` = now + `export.link_valid_days`. No notice is sent (N27 has no
 * truthful copy yet, GAP-MOD16-40): the member sees the status on the privacy screen. A member
 * already erased is never exported (`member_erased`). Over 4 GiB the export fails `too_large`.
 * Counts only in the log; never a member's data, a key or a link.
 */
export const createExportBuild = (deps: ExportBuildDeps) =>
  defineJob({
    name: 'export.build',
    expireInSeconds: MEMBER_EXPORT_EXPIRE_SECONDS,
    async handle(_payload, { database, logger, signal }) {
      const now = deps.now ?? (() => new Date());
      const claim = await claimMemberExport(database, now(), deps.onlyIds);
      if (!claim) return;
      const storage = deps.storage();
      const media = deps.media();
      if (!storage.ok || !media.ok) {
        await fail(database, claim, 'storage_not_configured', logger);
        return;
      }
      const [member] = await database.sql<{ status: string }[]>`
        SELECT status::text AS status FROM users WHERE id = ${claim.userId}::uuid`;
      if (!member || member.status === 'deleted') {
        await fail(database, claim, 'member_erased', logger);
        return;
      }
      // Read before any work: an unusable key leaves the row to be claimed again.
      const days = await linkDays(database);
      const key = memberExportKey(claim.id);
      const dir = await mkdtemp(join(tmpdir(), 'member-export-'));
      try {
        const path = join(dir, 'export.zip');
        const archive = await writeArchive(
          path,
          entriesOf(database, claim.userId, media.targets.variants, now(), signal),
        );
        await putObject(
          storage.target,
          key,
          { file: Bun.file(path), sha256: archive.sha256, contentType: 'application/zip' },
          signal ? { signal } : {},
        );
        await deps.beforeFinish?.();
        const readyAt = now();
        const ended = await finish(database, claim, {
          storageKey: key,
          bytes: archive.bytes,
          readyAt,
          linkExpiresAt: new Date(readyAt.getTime() + days * 86_400_000),
        });
        if (!ended) {
          // The row is gone: the member was erased while the archive was built (P-0708; TRX-486).
          // Nothing else would ever find the object (exports.purge and erasure.run read rows), so
          // it goes now. A row claimed again by another build keeps the object: that build writes
          // the same key.
          const [row] = await database.sql<{ id: string }[]>`
            SELECT id::text AS id FROM data_export_requests WHERE id = ${claim.id}::uuid`;
          if (!row) {
            await deleteObject(storage.target, key, signal ? { signal } : {});
            logger.warn('member export row gone before it finished; archive removed', {
              export_id: claim.id,
            });
            return;
          }
          logger.warn('member export was claimed again before it finished', {
            export_id: claim.id,
          });
          return;
        }
        logger.info('member export ready', {
          export_id: claim.id,
          entries: archive.entries,
          bytes: archive.bytes,
        });
      } catch (error) {
        const label = error instanceof ArchiveTooLarge ? 'too_large' : errorLabel(error);
        // Only when the claim was still ours is a file that may have been stored removed.
        if (await fail(database, claim, label, logger)) {
          try {
            await deleteObject(storage.target, key);
          } catch {
            // The key is fixed per export: a later build of the same row overwrites it.
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  });

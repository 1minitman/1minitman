import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import {
  deleteListedObjects,
  listObjectDeletions,
  r2DeleteTimeoutMs,
  type DeletionTargets,
  type ListedObject,
} from './object-deletions';

// Storage deletes after the commit (P-1393, TRX-1168; migration 0375), on PostgreSQL and S3, as
// app_worker: listing in the caller's transaction, deleting each object bounded by
// `vendors.r2.timeout_ms`, a failure counted and kept, an abort counting nothing. Every row is
// this file's own (keys under its run id) and removed afterwards.

describe.skipIf(!databaseTestsReady || !migrationUrl)('media object deletions', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  const run = crypto.randomUUID();
  const target = (bucket: string, over: { fetch?: typeof fetch; endpoint?: string } = {}) => ({
    endpoint: over.endpoint ?? s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
    ...(over.fetch ? { fetch: over.fetch } : {}),
  });
  const targets: DeletionTargets = {
    quarantine: target('media-quarantine'),
    originals: target('media-originals'),
    variants: target('media-variants'),
    evidence: {
      quarantine: target('media-quarantine'),
      originals: target('evidence'),
      previousOriginals: target('media-originals'),
    },
  };
  let n = 0;
  const key = () => `p1393/${run}/${(n += 1)}`;
  const rows = async () =>
    owner<{ bucket: string; source: string; attempts: number; tried: boolean }[]>`
      SELECT bucket, source, attempts, last_attempt_at IS NOT NULL AS tried
        FROM media_object_deletions WHERE storage_key LIKE ${`p1393/${run}/%`}
       ORDER BY storage_key, bucket`;
  const list = (objects: ListedObject[]) =>
    withWorkerTx(worker, (tx) => listObjectDeletions(tx, 'media_purge', objects));

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await owner`DELETE FROM media_object_deletions WHERE storage_key LIKE ${`p1393/${run}/%`}`;
    await owner.end();
    await worker.close();
    await s3.stop();
  });

  test('listed in the transaction; deleted after, each row going with its object; an evidence file from the evidence bucket and the media originals', async () => {
    const photo = key();
    const evidence = key();
    s3.seed('media-quarantine', photo, Uint8Array.from([1]), 'image/jpeg');
    s3.seed('media-variants', photo, Uint8Array.from([2]), 'image/webp');
    s3.seed('evidence', evidence, Uint8Array.from([3]), 'image/jpeg');
    s3.seed('media-originals', evidence, Uint8Array.from([4]), 'image/jpeg');
    const objects: ListedObject[] = [
      { bucket: 'quarantine', key: photo },
      { bucket: 'variants', key: photo },
      { bucket: 'evidence_originals', key: evidence },
    ];
    await list(objects);
    // Listed again (a second claim): one row per object, its attempts kept.
    await owner`UPDATE media_object_deletions SET attempts = 1
                 WHERE storage_key = ${photo} AND bucket = 'variants'`;
    await list(objects);
    expect([...(await rows())]).toEqual([
      { bucket: 'quarantine', source: 'media_purge', attempts: 0, tried: false },
      { bucket: 'variants', source: 'media_purge', attempts: 1, tried: false },
      { bucket: 'evidence_originals', source: 'media_purge', attempts: 0, tried: false },
    ]);
    const done = await deleteListedObjects(worker, targets, objects, 1_000);
    expect({ deleted: done.deleted, failed: done.failed }).toEqual({ deleted: 3, failed: 0 });
    expect([...(await rows())]).toEqual([]);
    expect(
      [
        `media-quarantine/${photo}`,
        `media-variants/${photo}`,
        `evidence/${evidence}`,
        `media-originals/${evidence}`,
      ].filter((k) => s3.objects.has(k)),
    ).toEqual([]);
  });

  test('a failed delete keeps its row with one attempt and leaves the object; an aborted run counts nothing', async () => {
    const file = key();
    s3.seed('media-quarantine', file, Uint8Array.from([1]), 'image/jpeg');
    const objects: ListedObject[] = [{ bucket: 'quarantine', key: file }];
    await list(objects);
    const down: DeletionTargets = {
      ...targets,
      quarantine: target('media-quarantine', { endpoint: 'http://127.0.0.1:9' }),
    };
    const failed = await deleteListedObjects(worker, down, objects, 1_000);
    expect(failed).toEqual({ deleted: 0, failed: 1, failedObjects: objects });
    expect([...(await rows())]).toEqual([
      { bucket: 'quarantine', source: 'media_purge', attempts: 1, tried: true },
    ]);
    expect(s3.objects.has(`media-quarantine/${file}`)).toBe(true);
    // The job stopping is not the store failing: nothing is tried or counted.
    const stop = new AbortController();
    stop.abort();
    expect(await deleteListedObjects(worker, down, objects, 1_000, stop.signal)).toEqual({
      deleted: 0,
      failed: 0,
      failedObjects: [],
    });
    expect((await rows())[0]!.attempts).toBe(1);
    // Storage back: the object and its row go.
    expect((await deleteListedObjects(worker, targets, objects, 1_000)).deleted).toBe(1);
    expect([...(await rows())]).toEqual([]);
    expect(s3.objects.has(`media-quarantine/${file}`)).toBe(false);
  });

  test('each delete is bounded by vendors.r2.timeout_ms, read when the run starts; a test may give its own', async () => {
    const file = key();
    const objects: ListedObject[] = [{ bucket: 'quarantine', key: file }];
    await list(objects);
    // A store that never answers: only the bound ends the call.
    const hanging: typeof fetch = Object.assign(
      (_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
      { preconnect: () => {} },
    );
    const stuck: DeletionTargets = {
      ...targets,
      quarantine: target('media-quarantine', { fetch: hanging }),
    };
    expect(await r2DeleteTimeoutMs(worker, 250)).toBe(250);
    await withRemoteConfigForTest({ 'vendors.r2.timeout_ms': 1_000 }, async () => {
      const timeoutMs = await r2DeleteTimeoutMs(worker);
      expect(timeoutMs).toBe(1_000);
      const started = performance.now();
      const result = await deleteListedObjects(worker, stuck, objects, timeoutMs);
      const elapsed = performance.now() - started;
      expect(result.failed).toBe(1);
      // Ended by the key's 1 s, not the 5 s fallback.
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(4_000);
    });
    expect((await rows())[0]!.attempts).toBe(1);
  });
});

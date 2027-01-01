import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { MediaStorage, MediaTargets } from '../media/settings';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { AGE_CHECK_ID_DAYS_KEY, parseAgeCheckIdDays } from './age-check-id-days';
import { ageCheckIdRetentionPart, purgeAgeCheckIds, type AgeCheckIdTargets } from './age-check-ids';
import { purgeCmsMedia } from './cms-media';
import { releaseEvidenceAssets } from './evidence-release';

// The age-check ID part of retention.purge on PostgreSQL and S3, as app_worker (P-1053; TRX-829;
// 1MM-DB-06 §4: the ID is kept 12 months after the decision). Fixtures are written by the owner
// login; every run is limited to this file's own requests (`onlyRequestIds`; the suites share a
// database); the key is set only through withRemoteConfigForTest; members are removed under the
// shared lock.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;

describe.skipIf(!databaseTestsReady || !migrationUrl)('retention.purge age-check-ids part', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const targets: MediaTargets = {
    quarantine: target('media-quarantine'),
    originals: target('media-originals'),
    variants: target('media-variants'),
  };
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  let admin = '';
  let n = 0;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p1053.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    admin = a!.id;
  });

  afterAll(async () => {
    if (users.length > 0) {
      await locked(async () => {
        await owner`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`;
        await owner`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
      });
    }
    if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
    await owner.end();
    await worker.close();
    await s3.stop();
  }, LOCK_WAIT_MS);

  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p1053.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  /** An ID (media kind evidence) in originals, with a stray raw upload in quarantine. */
  const idDocument = async (userId: string) => {
    const id = crypto.randomUUID();
    const key = `u/${userId}/${id}`;
    await owner`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status, face_match)
      VALUES (${id}::uuid, ${userId}::uuid, 'evidence', ${key}, 'image/jpeg', 3, 'active',
              'not_required')`;
    s3.seed('media-originals', key, Uint8Array.from([1, 2, 3]), 'image/jpeg');
    s3.seed('media-quarantine', key, Uint8Array.from([4, 5, 6]), 'image/jpeg');
    return { id, key };
  };

  /** An age check with an ID sent, decided `decidedDaysAgo` days ago (`null`: still open). */
  const ageCheck = async (decidedDaysAgo: number | null) => {
    const userId = await member();
    const doc = await idDocument(userId);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO age_verification_requests (user_id, status, decided_at, media_id, submitted_at,
                                             created_at)
      VALUES (${userId}::uuid, ${decidedDaysAgo === null ? 'open' : 'passed'},
              ${decidedDaysAgo === null ? null : daysAgo(decidedDaysAgo)}::timestamptz,
              ${doc.id}::uuid, ${daysAgo(800)}::timestamptz, ${daysAgo(800)}::timestamptz)
      RETURNING id::text AS id`;
    return { request: row!.id, userId, ...doc };
  };

  const state = async (check: { request: string; id: string; key: string }) => {
    const [request] = await owner<{ media_id: string | null }[]>`
      SELECT media_id::text AS media_id FROM age_verification_requests
       WHERE id = ${check.request}::uuid`;
    const [asset] = await owner<{ status: string; deleted: boolean; purge: boolean }[]>`
      SELECT status::text AS status, deleted_at IS NOT NULL AS deleted,
             purge_after IS NOT NULL AS purge
        FROM media_assets WHERE id = ${check.id}::uuid`;
    return {
      linked: request!.media_id === check.id,
      asset: asset ?? null,
      originals: s3.objects.has(`media-originals/${check.key}`),
      quarantine: s3.objects.has(`media-quarantine/${check.key}`),
    };
  };
  const KEPT = {
    linked: true,
    asset: { status: 'active', deleted: false, purge: false },
    originals: true,
    quarantine: true,
  };
  const GONE = {
    linked: false,
    asset: { status: 'deleted', deleted: true, purge: true },
    originals: false,
    quarantine: false,
  };

  const purge = (scope: string[], days = 365, over: AgeCheckIdTargets = targets) =>
    withRemoteConfigForTest({ [AGE_CHECK_ID_DAYS_KEY]: days }, () =>
      purgeAgeCheckIds(worker, over, {
        onlyRequestIds: scope,
        batchSize: 2,
        deleteTimeoutMs: 1_000,
      }),
    );

  test('P-1053: a decided ID past 365 days is purged (files, asset, media_id); one inside the window and an undecided one are kept', async () => {
    const past = await ageCheck(400);
    const pastToo = await ageCheck(366);
    const inside = await ageCheck(100);
    const edge = await ageCheck(364);
    const open = await ageCheck(null);
    const scope = [past, pastToo, inside, edge, open].map((c) => c.request);
    expect(await purge(scope)).toEqual({ purged: 2, assetsReleased: 2, held: 0, deletesFailed: 0 });
    expect({
      past: await state(past),
      pastToo: await state(pastToo),
      inside: await state(inside),
      edge: await state(edge),
      open: await state(open),
    }).toEqual({ past: GONE, pastToo: GONE, inside: KEPT, edge: KEPT, open: KEPT });
    // A second run finds nothing more.
    expect(await purge(scope)).toEqual({ purged: 0, assetsReleased: 0, held: 0, deletesFailed: 0 });
  });

  test('P-1053: the window is retention.age_check_id_days, read when the part runs', async () => {
    const check = await ageCheck(100);
    expect(await purge([check.request], 365)).toMatchObject({ purged: 0 });
    expect(await state(check)).toEqual(KEPT);
    expect(await purge([check.request], 90)).toMatchObject({ purged: 1 });
    expect(await state(check)).toEqual(GONE);
    expect([parseAgeCheckIdDays('x'), parseAgeCheckIdDays(9999), parseAgeCheckIdDays(0)]).toEqual([
      365, 365, 1,
    ]);
  });

  test('P-1053: a legal hold on the member keeps a due ID, counted as held', async () => {
    const check = await ageCheck(400);
    await owner`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('user', ${check.userId}::uuid, 'Synthetic hold for P-1053', ${admin}::uuid,
              now() + interval '30 days', 'live')`;
    expect(await purge([check.request])).toEqual({
      purged: 0,
      assetsReleased: 0,
      held: 1,
      deletesFailed: 0,
    });
    expect(await state(check)).toEqual(KEPT);
  });

  // P-1393 (TRX-1168; 0375): the ID's files are deleted after the transaction that took it commits;
  // a delete that fails leaves the ID taken and the file listed for the retry.
  test('P-1393: the files are deleted only once the ID is taken and committed', async () => {
    const check = await ageCheck(400);
    const seen: { request: string | null; listed: number }[] = [];
    // Each storage call first looks, from another connection, at what is committed.
    const watching: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const [row] = await owner<{ media_id: string | null }[]>`
          SELECT media_id::text AS media_id FROM age_verification_requests
           WHERE id = ${check.request}::uuid`;
        const listed = await owner`
          SELECT 1 FROM media_object_deletions WHERE storage_key = ${check.key}`;
        seen.push({ request: row!.media_id, listed: listed.length });
        return fetch(input, init);
      },
      { preconnect: () => {} },
    );
    const watched = (bucket: string) => ({ ...target(bucket), fetch: watching });
    const over: AgeCheckIdTargets = {
      quarantine: watched('media-quarantine'),
      originals: watched('media-originals'),
      variants: watched('media-variants'),
    };
    expect(await purge([check.request], 365, over)).toEqual({
      purged: 1,
      assetsReleased: 1,
      held: 0,
      deletesFailed: 0,
    });
    // Quarantine, then originals: each after the commit, while its own row was still listed.
    expect(seen).toEqual([
      { request: null, listed: 2 },
      { request: null, listed: 1 },
    ]);
    expect(await state(check)).toEqual(GONE);
    expect(
      (await owner`SELECT 1 FROM media_object_deletions WHERE storage_key = ${check.key}`).length,
    ).toBe(0);
  });

  test('P-1393: a failed delete leaves the ID taken and its files listed; the retry deletes them', async () => {
    const check = await ageCheck(400);
    const unreachable = { ...target('media-quarantine'), endpoint: 'http://127.0.0.1:9' };
    const down: AgeCheckIdTargets = {
      quarantine: unreachable,
      originals: unreachable,
      variants: unreachable,
    };
    try {
      expect(await purge([check.request], 365, down)).toEqual({
        purged: 1,
        assetsReleased: 1,
        held: 0,
        deletesFailed: 2,
      });
      const listed = await owner<
        { id: string; bucket: string; source: string; attempts: number }[]
      >`
        SELECT id::text AS id, bucket, source, attempts FROM media_object_deletions
         WHERE storage_key = ${check.key} ORDER BY bucket`;
      expect(listed.map(({ bucket, source, attempts }) => ({ bucket, source, attempts }))).toEqual([
        { bucket: 'evidence_originals', source: 'age_check_id_purge', attempts: 1 },
        { bucket: 'evidence_quarantine', source: 'age_check_id_purge', attempts: 1 },
      ]);
      expect(await state(check)).toEqual({ ...GONE, originals: true, quarantine: true });
      // The retry (the cms-media part) deletes both, through the evidence targets.
      const retried = await purgeCmsMedia(worker, targets, {
        onlyMediaIds: [],
        onlyDeletionIds: listed.map((row) => row.id),
        deleteTimeoutMs: 1_000,
      });
      expect([retried.retriedDeleted, retried.retryFailed]).toEqual([2, 0]);
      expect(await state(check)).toEqual(GONE);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key = ${check.key}`;
    }
  });

  test('P-1053: the evidence release keeps an asset for an age check only within its window', async () => {
    const inside = await ageCheck(100);
    const past = await ageCheck(400);
    const open = await ageCheck(null);
    const released = await withRemoteConfigForTest({ [AGE_CHECK_ID_DAYS_KEY]: 365 }, () =>
      withWorkerTx(worker, (tx) => releaseEvidenceAssets(tx, [inside.id, past.id, open.id])),
    );
    expect(released).toBe(1);
    expect({
      inside: (await state(inside)).asset,
      past: (await state(past)).asset,
      open: (await state(open)).asset,
    }).toEqual({ inside: KEPT.asset, past: GONE.asset, open: KEPT.asset });
  });

  test('the part: storage missing is skipped in local and fails elsewhere; with storage it reports counts', async () => {
    const check = await ageCheck(400);
    const missing = (): MediaStorage => ({ ok: false, missing: ['R2_ACCOUNT_ID'] });
    const context = { database: worker, logger: recordingLogger() };
    expect(
      await ageCheckIdRetentionPart({ storage: missing, appEnv: 'local' }).run(context),
    ).toEqual({ skipped: 1 });
    await expect(
      ageCheckIdRetentionPart({ storage: missing, appEnv: 'staging' }).run(context),
    ).rejects.toThrow('R2_ACCOUNT_ID');
    const part = ageCheckIdRetentionPart({
      storage: () => ({ ok: true, targets }),
      appEnv: 'local',
      options: { onlyRequestIds: [check.request] },
    });
    expect(part.rules).toEqual(['age_check_id']);
    expect(
      await withRemoteConfigForTest({ [AGE_CHECK_ID_DAYS_KEY]: 365 }, () => part.run(context)),
    ).toEqual({ purged: 1, assetsReleased: 1, held: 0, deletesFailed: 0 });
    expect(await state(check)).toEqual(GONE);
  });
});

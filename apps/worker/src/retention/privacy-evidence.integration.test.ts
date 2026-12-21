import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { EVIDENCE_PURGE_DAYS_KEY } from '../jobs/evidence-purge';
import type { MediaStorage, MediaTargets } from '../media/settings';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  PRIVACY_EVIDENCE_RETENTION_KEY,
  privacyEvidenceRetentionPart,
  purgePrivacyEvidence,
} from './privacy-evidence';

// The privacy-evidence part of retention.purge on PostgreSQL and S3, as app_worker (P-0759;
// TRX-536; GAP-MOD16-58, GAP-MOD16-60). Fixtures are written by the owner login; every run is
// limited to this file's own requests (`onlyRequestIds`; the suites share a database); the keys are
// set only through withRemoteConfigForTest; members are removed under the shared lock.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;
const HASH = 'a'.repeat(64);

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'retention.purge privacy-evidence part',
  () => {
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
    const requests: string[] = [];
    const users: string[] = [];
    let admin = '';
    let n = 0;
    let withdrawnAllowed = false;

    beforeAll(async () => {
      worker = createDatabase({
        url: workerUrl ?? '',
        surface: 'worker',
        appEnv: 'local',
        max: 2,
      });
      const [a] = await owner<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`p0759.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
        RETURNING id::text AS id`;
      admin = a!.id;
      // 'withdrawn' arrives with 0220: probe the CHECK in a transaction that is rolled back.
      withdrawnAllowed = await owner
        .begin(async (tx) => {
          await tx`
            INSERT INTO privacy_requests (kind, source, due_at, status, completed_at)
            VALUES ('rectify', 'admin', now(), 'withdrawn', now())`;
          throw new Error('rollback');
        })
        .catch((error: unknown) => (error as Error).message === 'rollback');
    });

    afterAll(async () => {
      if (requests.length > 0) {
        await owner`DELETE FROM privacy_evidence WHERE request_id = ANY (${lit(requests)}::uuid[])`;
        await owner`DELETE FROM privacy_requests WHERE id = ANY (${lit(requests)}::uuid[])`;
      }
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
        VALUES (${`p0759.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
        RETURNING id::text AS id`;
      users.push(row!.id);
      return row!.id;
    };

    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

    /** A request in `status`, closed `closedDaysAgo` days ago when given. */
    const request = async (status: string, closedDaysAgo: number | null, userId?: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO privacy_requests (kind, source, due_at, status, completed_at, user_id)
        VALUES ('rectify', 'admin', now() + interval '30 days', ${status},
                ${closedDaysAgo === null ? null : daysAgo(closedDaysAgo)}::timestamptz,
                ${userId ?? null}::uuid)
        RETURNING id::text AS id`;
      requests.push(row!.id);
      return row!.id;
    };

    /** An evidence file `ageDays` old, its clean copy in originals (and a stray raw upload). */
    const file = async (requestId: string, ageDays: number, listed = false) => {
      const id = crypto.randomUUID();
      const key = `privacy/${requestId}/${id}`;
      await owner`
        INSERT INTO privacy_evidence (id, request_id, storage_key, mime_type, bytes, sha256, status,
                                      created_at, processed_at)
        VALUES (${id}::uuid, ${requestId}::uuid, ${key}, 'image/jpeg', 9, ${HASH}, 'active',
                ${daysAgo(ageDays)}::timestamptz, ${daysAgo(ageDays)}::timestamptz)`;
      if (listed) {
        await owner`
          UPDATE privacy_requests SET evidence_media_ids = evidence_media_ids || ${id}::uuid
           WHERE id = ${requestId}::uuid`;
      }
      s3.seed('media-originals', key, Uint8Array.from([1, 2, 3]), 'image/jpeg');
      s3.seed('media-quarantine', key, Uint8Array.from([4, 5, 6]), 'image/jpeg');
      return { id, key };
    };

    /** Closes a request after its files are listed (the list guard wants them active). */
    const close = async (requestId: string, status: string, days: number) => {
      await owner`
        UPDATE privacy_requests SET status = ${status}, completed_at = ${daysAgo(days)}::timestamptz
         WHERE id = ${requestId}::uuid`;
    };

    const state = async (f: { id: string; key: string }) => {
      const [row] = await owner<{ status: string; sha256: string | null; deleted: boolean }[]>`
        SELECT status, sha256, deleted_at IS NOT NULL AS deleted
          FROM privacy_evidence WHERE id = ${f.id}::uuid`;
      return {
        ...row!,
        originals: s3.objects.has(`media-originals/${f.key}`),
        quarantine: s3.objects.has(`media-quarantine/${f.key}`),
      };
    };
    const GONE = {
      status: 'deleted',
      sha256: null,
      deleted: true,
      originals: false,
      quarantine: false,
    };
    const KEPT = {
      status: 'active',
      sha256: HASH,
      deleted: false,
      originals: true,
      quarantine: true,
    };

    const purge = (scope: string[], unattachedDays: number | null = 7, t = targets) =>
      withRemoteConfigForTest(
        { [PRIVACY_EVIDENCE_RETENTION_KEY]: 90, [EVIDENCE_PURGE_DAYS_KEY]: unattachedDays },
        () => purgePrivacyEvidence(worker, t, { onlyRequestIds: scope, batchSize: 2 }),
      );

    test('each due rule deletes the file and keeps the row as deleted with no hash; near misses stay', async () => {
      // closed past the window: every file, listed or not.
      const completed = await request('open', null);
      const listedOld = await file(completed, 200, true);
      const unlistedOld = await file(completed, 200);
      await close(completed, 'completed', 100);
      const rejected = await request('rejected', 91);
      const rejectedFile = await file(rejected, 120);
      // closed inside the window.
      const recent = await request('completed', 10);
      const recentFile = await file(recent, 120);
      // open, listed, old.
      const open = await request('in_progress', null);
      const openListed = await file(open, 200, true);
      // open, unlisted, older than 7 days; and a young one.
      const unattached = await file(open, 8);
      const young = await file(open, 1);
      const scope = [completed, rejected, recent, open];

      const counts = await purge(scope);
      expect(counts).toEqual({ closed: 3, unattached: 1, held: 0 });
      expect({
        listedOld: await state(listedOld),
        unlistedOld: await state(unlistedOld),
        rejectedFile: await state(rejectedFile),
        unattached: await state(unattached),
        recentFile: await state(recentFile),
        openListed: await state(openListed),
        young: await state(young),
      }).toEqual({
        listedOld: GONE,
        unlistedOld: GONE,
        rejectedFile: GONE,
        unattached: GONE,
        recentFile: KEPT,
        openListed: KEPT,
        young: KEPT,
      });
      // The list keeps the purged id (only an added id is checked).
      const [row] = await owner<{ ids: string[] }[]>`
        SELECT evidence_media_ids::text[] AS ids FROM privacy_requests WHERE id = ${completed}::uuid`;
      expect(row!.ids).toEqual([listedOld.id]);
      // Idempotent.
      expect(await purge(scope)).toEqual({ closed: 0, unattached: 0, held: 0 });
    });

    test('media.evidence_unattached_days not set: no unattached file is due', async () => {
      const open = await request('open', null);
      const old = await file(open, 400);
      expect(await purge([open], null)).toEqual({ closed: 0, unattached: 0, held: 0 });
      expect(await state(old)).toEqual(KEPT);
    });

    test('a file still processing is never due: not on a long-closed request, not unattached', async () => {
      const closed = await request('open', null);
      const busyClosed = await file(closed, 400);
      await close(closed, 'completed', 200);
      const open = await request('open', null);
      const busyOpen = await file(open, 400);
      await owner`
        UPDATE privacy_evidence SET status = 'processing', processed_at = NULL
         WHERE id IN (${busyClosed.id}::uuid, ${busyOpen.id}::uuid)`;
      expect(await purge([closed, open])).toEqual({ closed: 0, unattached: 0, held: 0 });
      for (const f of [busyClosed, busyOpen]) {
        expect(await state(f)).toEqual({ ...KEPT, status: 'processing' });
      }
    });

    test('a withdrawn request is closed (when 0220 allows the status)', async () => {
      if (!withdrawnAllowed) return;
      const withdrawn = await request('withdrawn', 100);
      const f = await file(withdrawn, 150);
      expect(await purge([withdrawn])).toEqual({ closed: 1, unattached: 0, held: 0 });
      expect(await state(f)).toEqual(GONE);
    });

    test('a legal hold on the member keeps the file, counted as held', async () => {
      const user = await member();
      const heldRequest = await request('completed', 100, user);
      const f = await file(heldRequest, 150);
      await owner`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${user}::uuid, 'Synthetic hold', ${admin}::uuid, now() + interval '30 days',
                'live')`;
      expect(await purge([heldRequest])).toEqual({ closed: 0, unattached: 0, held: 1 });
      expect(await state(f)).toEqual(KEPT);
    });

    test('a legal hold on the request’s contact submission keeps the file, counted as held (no member)', async () => {
      const heldRequest = await request('completed', 100);
      const [sub] = await owner<{ id: string }[]>`
        INSERT INTO contact_submissions (kind, name, email, message, retention_until)
        VALUES ('support', 'Synthetic', ${`p0759-${crypto.randomUUID()}@example.invalid`}::citext,
                'Synthetic message', now() + interval '30 days')
        RETURNING id::text AS id`;
      const submission = sub!.id;
      try {
        await owner`
          UPDATE privacy_requests SET contact_submission_id = ${submission}::uuid
           WHERE id = ${heldRequest}::uuid`;
        const f = await file(heldRequest, 150);
        await owner`
          INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
          VALUES ('contact_submission', ${submission}::uuid, 'Synthetic hold', ${admin}::uuid,
                  now() + interval '30 days', 'live')`;
        expect(await purge([heldRequest])).toEqual({ closed: 0, unattached: 0, held: 1 });
        expect(await state(f)).toEqual(KEPT);
      } finally {
        await owner`
          UPDATE privacy_requests SET contact_submission_id = NULL WHERE id = ${heldRequest}::uuid`;
        await owner`
          DELETE FROM legal_holds WHERE scope_kind = 'contact_submission'
             AND scope_id = ${submission}::uuid`;
        await owner`DELETE FROM contact_submissions WHERE id = ${submission}::uuid`;
      }
    });

    test('a storage failure keeps the row and its file and fails the part', async () => {
      const failing = await request('completed', 100);
      const f = await file(failing, 150);
      const refuse = {
        ...targets.originals,
        fetch: (async () => new Response('no', { status: 500 })) as unknown as typeof fetch,
      };
      await expect(purge([failing], 7, { ...targets, originals: refuse })).rejects.toThrow();
      // The raw upload went first; the clean copy and the row stay for the next run.
      expect(await state(f)).toEqual({ ...KEPT, quarantine: false });
    });

    test('the part runs with the media storage and reports counts only', async () => {
      const done = await request('completed', 100);
      const f = await file(done, 150);
      const storage = (): MediaStorage => ({ ok: true, targets });
      const counts = await withRemoteConfigForTest(
        { [PRIVACY_EVIDENCE_RETENTION_KEY]: 90, [EVIDENCE_PURGE_DAYS_KEY]: 7 },
        () =>
          privacyEvidenceRetentionPart({
            storage,
            appEnv: 'local',
            options: { onlyRequestIds: [done] },
          }).run({ database: worker, logger: recordingLogger() }),
      );
      expect(counts).toEqual({ closed: 1, unattached: 0, held: 0 });
      expect(await state(f)).toEqual(GONE);
    });
  },
);

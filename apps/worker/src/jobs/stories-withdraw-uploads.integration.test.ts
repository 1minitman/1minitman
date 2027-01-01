import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  attachmentIds,
  auditMark,
  auditSince,
  insertSubmission,
  insertUpload,
  legalHolds,
  listAttachments,
  listedFor,
  madeRows,
  memoryWebUploadStore,
  removeRows,
} from '../web-uploads/test-support';
import { deleteListedWith } from '../media/object-deletions';
import { storeRemover } from '../web-uploads/deletions';
import {
  createStoriesWithdraw,
  purgeWithdrawnStoryUploads,
  STORY_UPLOAD_PURGE_ACTION,
} from './stories-withdraw';

// P-1179 (TRX-953, GAP-MOD15-30; coordinator, 28 Dec 2026) on PostgreSQL as app_worker: the photos
// a story share attached are deleted, object then row, once a partner withdraws or declines, within
// DN-18's 24 h (`stories.withdraw` runs every 15 minutes); kept under a legal hold or while neither
// partner withdrew. The bucket is an in-memory stand-in; every run is scoped to this file's
// submissions. Consent rows and holds are made with the migration login.

const bytes = () => new TextEncoder().encode('synthetic');
const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('stories.withdraw: a withdrawn share’s photos (P-1179)', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const holds = legalHolds(owner);
  const made = madeRows();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await removeRows(worker, made);
    await holds.release();
    await owner.end();
    await worker.close();
  });

  const hash = (text: string) => createHash('sha256').update(text).digest();
  /** A story share's two consent rows; `withdrawn` marks partner 2 as having withdrawn. */
  const share = async (withdrawn: 'none' | 'declined' | 'withdrawn') => {
    const submission = await insertSubmission(worker, made);
    const tag = crypto.randomUUID();
    await owner`
      INSERT INTO story_consents (submission_id, partner_no, first_name, email_hash,
                                  confirmed_at, withdrawn_at)
      VALUES (${submission}::uuid, 1, 'Ada', ${hash(`a${tag}`)}, now(), NULL),
             (${submission}::uuid, 2, 'Obi', ${hash(`b${tag}`)},
              CASE WHEN ${withdrawn} = 'withdrawn' THEN now() - interval '1 minute' END,
              CASE WHEN ${withdrawn} = 'none' THEN NULL ELSE now() END)`;
    return submission;
  };
  const photos = async (objects: Map<string, Uint8Array>, submission: string, count: number) => {
    const list = [];
    for (let i = 0; i < count; i += 1) {
      list.push(
        await insertUpload(worker, made, objects, {
          purpose: 'story_photo',
          status: 'clean',
          bytes: bytes(),
          attachTo: submission,
        }),
      );
    }
    await listAttachments(
      worker,
      submission,
      list.map((photo) => photo.id),
    );
    return list;
  };
  const exists = async (id: string) =>
    (await worker.sql`SELECT 1 FROM web_uploads WHERE id = ${id}::uuid`).length === 1;

  test('a withdrawal or a decline deletes the share’s photos, object then row, with an audit row each; no withdrawal keeps them; run again, nothing', async () => {
    const { store, objects, deletes } = memoryWebUploadStore();
    const withdrawn = await share('withdrawn');
    const declined = await share('declined');
    const kept = await share('none');
    const gone = [
      ...(await photos(objects, withdrawn, 2)),
      ...(await photos(objects, declined, 1)),
    ];
    const stay = await photos(objects, kept, 3);
    const mark = await auditMark(worker, STORY_UPLOAD_PURGE_ACTION);
    const scope = { onlySubmissions: [withdrawn, declined, kept] };
    expect(await purgeWithdrawnStoryUploads(worker, store, scope)).toEqual({
      uploads: 3,
      objectsPending: 0,
    });
    for (const photo of gone) {
      expect(await exists(photo.id)).toBe(false);
      expect(objects.has(photo.key)).toBe(false);
    }
    expect(deletes.sort()).toEqual(gone.map((photo) => photo.key).sort());
    expect(await attachmentIds(worker, withdrawn)).toEqual([]);
    expect(await attachmentIds(worker, declined)).toEqual([]);
    for (const photo of stay) {
      expect(await exists(photo.id)).toBe(true);
      expect(objects.has(photo.key)).toBe(true);
    }
    expect((await attachmentIds(worker, kept))?.sort()).toEqual(stay.map((p) => p.id).sort());
    const audit = await auditSince(worker, STORY_UPLOAD_PURGE_ACTION, mark);
    expect(audit.map((row) => row.target_id).sort()).toEqual(gone.map((p) => p.id).sort());
    for (const row of audit) {
      expect(row).toMatchObject({ actor_kind: 'system', after: { reason: 'story_withdrawn' } });
    }
    // Ids and reasons only: never a key.
    expect(JSON.stringify(audit)).not.toContain('web/story_photo/');
    expect((await purgeWithdrawnStoryUploads(worker, store, scope)).uploads).toBe(0);
    expect([
      ...(await listedFor(
        worker,
        gone.map((p) => p.key),
      )),
    ]).toEqual([]);
  });

  test('a legal hold on the share keeps its photos; released, they go', async () => {
    const { store, objects } = memoryWebUploadStore();
    const held = await share('withdrawn');
    const [photo] = await photos(objects, held, 1);
    await holds.place(held);
    expect(
      (await purgeWithdrawnStoryUploads(worker, store, { onlySubmissions: [held] })).uploads,
    ).toBe(0);
    expect(await exists(photo!.id)).toBe(true);
    await holds.release();
    expect(
      (await purgeWithdrawnStoryUploads(worker, store, { onlySubmissions: [held] })).uploads,
    ).toBe(1);
    expect(await exists(photo!.id)).toBe(false);
  });

  // P-1406 (TRX-1181): the object is deleted after the row's transaction commits; a failed delete
  // leaves it listed in media_object_deletions for the retry, not the row.
  test('P-1406: the object goes only once the row is gone and committed, still listed until it goes', async () => {
    const seen: { row: boolean; listed: number }[] = [];
    let key = '';
    let id = '';
    const watched = memoryWebUploadStore({
      before: async (call, k) => {
        if (call === 'delete' && k === key) {
          seen.push({ row: await exists(id), listed: (await listedFor(worker, [k])).length });
        }
      },
    });
    const withdrawn = await share('withdrawn');
    const [photo] = await photos(watched.objects, withdrawn, 1);
    key = photo!.key;
    id = photo!.id;
    expect(
      await purgeWithdrawnStoryUploads(worker, watched.store, { onlySubmissions: [withdrawn] }),
    ).toEqual({ uploads: 1, objectsPending: 0 });
    expect(seen).toEqual([{ row: false, listed: 1 }]);
    expect(watched.objects.has(key)).toBe(false);
    expect([...(await listedFor(worker, [key]))]).toEqual([]);
  });

  test('P-1406: a failed object delete takes the row and lists the object (stories_withdraw); the retry deletes it', async () => {
    const seed = memoryWebUploadStore();
    const failing = await share('declined');
    const [photo] = await photos(seed.objects, failing, 1);
    const broken = memoryWebUploadStore({ failOn: photo!.key });
    broken.objects.set(photo!.key, seed.objects.get(photo!.key)!);
    expect(
      await purgeWithdrawnStoryUploads(worker, broken.store, {
        onlySubmissions: [failing],
        deleteTimeoutMs: 1_000,
      }),
    ).toEqual({ uploads: 1, objectsPending: 1 });
    expect(await exists(photo!.id)).toBe(false);
    expect(await attachmentIds(worker, failing)).toEqual([]);
    expect(broken.objects.has(photo!.key)).toBe(true);
    const listed = await listedFor(worker, [photo!.key]);
    expect(listed.map(({ bucket, source, attempts }) => ({ bucket, source, attempts }))).toEqual([
      { bucket: 'quarantine', source: 'stories_withdraw', attempts: 1 },
    ]);
    // The retry (storage back): the object and its row go.
    const retried = await deleteListedWith(
      worker,
      storeRemover(seed.store),
      listed.map((row) => ({ bucket: 'quarantine' as const, key: row.key })),
      1_000,
    );
    expect(retried.deleted).toBe(1);
    expect([...(await listedFor(worker, [photo!.key]))]).toEqual([]);
  });

  test('as the job: the photos go after the stories; without storage settings it skips locally and fails elsewhere', async () => {
    const { storage, objects } = memoryWebUploadStore();
    const withdrawn = await share('withdrawn');
    const [photo] = await photos(objects, withdrawn, 1);
    const logger = recordingLogger();
    await createStoriesWithdraw({
      storage,
      appEnv: 'local',
      onlyIds: [],
      onlySubmissions: [withdrawn],
    }).handle({}, { database: worker, logger });
    expect(await exists(photo!.id)).toBe(false);
    const missing = () => ({ ok: false as const, missing: ['R2_BUCKET_QUARANTINE'] });
    const scoped = { onlyIds: [], onlySubmissions: [withdrawn] };
    await createStoriesWithdraw({ storage: missing, appEnv: 'local', ...scoped }).handle(
      {},
      { database: worker, logger },
    );
    await expect(
      createStoriesWithdraw({ storage: missing, appEnv: 'staging', ...scoped }).handle(
        {},
        { database: worker, logger },
      ),
    ).rejects.toThrow('R2_BUCKET_QUARANTINE');
  });
});

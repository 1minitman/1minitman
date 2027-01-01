import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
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
import {
  createWebUploadsPurge,
  purgeWebUploads,
  WEB_UPLOAD_PURGE_ACTION,
} from './web-uploads-purge';

// web_uploads.purge as app_worker (MOD-14-WRK-01, P-0567; TRX-352; plan §9 "Worker": purge removes
// orphans at 24 h, an infected file, the job run twice, a submission on legal hold). The bucket is
// an in-memory stand-in; every run is scoped to this file's uploads (`onlyIds`), since the API
// suites add uploads to the same database. Holds are placed with the migration login.

const bytes = () => new TextEncoder().encode('synthetic');

describe.skipIf(!databaseTestsReady || !migrationUrl)('web_uploads.purge', () => {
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

  const exists = async (id: string) =>
    (await worker.sql`SELECT 1 FROM web_uploads WHERE id = ${id}::uuid`).length === 1;

  test('purge removes orphans after 24 h and never-completed uploads, and keeps fresh and attached ones', async () => {
    const { store, objects, deletes } = memoryWebUploadStore();
    const submission = await insertSubmission(worker, made);
    const orphan = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      hoursAgo: 25,
      status: 'clean',
    });
    const never = await insertUpload(worker, made, objects, { hoursAgo: 25 });
    const fresh = await insertUpload(worker, made, objects, { bytes: bytes(), hoursAgo: 23 });
    const attached = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      hoursAgo: 48,
      status: 'clean',
      attachTo: submission,
    });
    const mark = await auditMark(worker, WEB_UPLOAD_PURGE_ACTION);
    const outcome = await purgeWebUploads(worker, store, {
      onlyIds: [orphan.id, never.id, fresh.id, attached.id],
    });
    // The seeded web_uploads.orphan_hours (24) is read, not the fallback.
    expect(outcome).toEqual({
      hours: 24,
      fallback: false,
      orphans: 2,
      infected: 0,
      rejectedType: 0,
      objectsPending: 0,
    });
    expect([await exists(orphan.id), await exists(never.id)]).toEqual([false, false]);
    expect([await exists(fresh.id), await exists(attached.id)]).toEqual([true, true]);
    expect(deletes.sort()).toEqual([orphan.key, never.key].sort());
    expect(objects.has(orphan.key)).toBe(false);
    expect(objects.has(fresh.key)).toBe(true);
    // P-1024: one audit row per deleted upload, its id and why it went.
    const audit = await auditSince(worker, WEB_UPLOAD_PURGE_ACTION, mark);
    expect(audit.map((row) => row.target_id).sort()).toEqual([orphan.id, never.id].sort());
    for (const row of audit) {
      expect(row).toMatchObject({ actor_kind: 'system' });
      expect(row.after).toEqual({ reason: 'orphan', orphan_hours: 24 });
    }
  });

  test('a clean upload attached to a submission is kept however old it is', async () => {
    const { store, objects, deletes } = memoryWebUploadStore();
    const submission = await insertSubmission(worker, made);
    const attached = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      hoursAgo: 24 * 30,
      status: 'clean',
      attachTo: submission,
    });
    const outcome = await purgeWebUploads(worker, store, { onlyIds: [attached.id] });
    expect(outcome).toMatchObject({ orphans: 0, infected: 0, rejectedType: 0 });
    expect(await exists(attached.id)).toBe(true);
    expect(deletes).toEqual([]);
  });

  test('the orphan age is read from web_uploads.orphan_hours: at 2, a 3-hour orphan goes and a 1-hour one stays', async () => {
    const { store, objects } = memoryWebUploadStore();
    const older = await insertUpload(worker, made, objects, { bytes: bytes(), hoursAgo: 3 });
    const newer = await insertUpload(worker, made, objects, { bytes: bytes(), hoursAgo: 1 });
    // withRemoteConfigForTest sets the key as the owner and puts the real prior value back.
    await withRemoteConfigForTest(
      { 'web_uploads.orphan_hours': 2 },
      async () => {
        const outcome = await purgeWebUploads(worker, store, { onlyIds: [older.id, newer.id] });
        expect(outcome).toMatchObject({ hours: 2, fallback: false, orphans: 1 });
        expect([await exists(older.id), await exists(newer.id)]).toEqual([false, true]);
      },
      migrationUrl,
    );
  });

  test('infected and rejected_type uploads go at once, attached or not, and leave attachment_ids', async () => {
    const { store, objects } = memoryWebUploadStore();
    const submission = await insertSubmission(worker, made);
    const infected = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'infected',
      attachTo: submission,
    });
    const kept = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'clean',
      attachTo: submission,
    });
    await listAttachments(worker, submission, [infected.id, kept.id]);
    const wrongType = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'rejected_type',
    });
    const mark = await auditMark(worker, WEB_UPLOAD_PURGE_ACTION);
    const outcome = await purgeWebUploads(worker, store, {
      onlyIds: [infected.id, kept.id, wrongType.id],
    });
    expect(outcome).toMatchObject({ orphans: 0, infected: 1, rejectedType: 1 });
    // P-1024: each audit row says why its upload went.
    const audit = await auditSince(worker, WEB_UPLOAD_PURGE_ACTION, mark);
    expect(Object.fromEntries(audit.map((row) => [row.target_id, row.after.reason]))).toEqual({
      [infected.id]: 'infected',
      [wrongType.id]: 'rejected_type',
    });
    expect([await exists(infected.id), await exists(wrongType.id), await exists(kept.id)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(await attachmentIds(worker, submission)).toEqual([kept.id]);
  });

  test('an upload of a submission on legal hold is kept until the hold goes', async () => {
    const { store, objects } = memoryWebUploadStore();
    const submission = await insertSubmission(worker, made);
    const evidence = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'infected',
      attachTo: submission,
    });
    await holds.place(submission);
    const held = await purgeWebUploads(worker, store, { onlyIds: [evidence.id] });
    expect(held).toMatchObject({ orphans: 0, infected: 0, rejectedType: 0 });
    expect(await exists(evidence.id)).toBe(true);
    expect(objects.has(evidence.key)).toBe(true);
    await holds.release();
    expect((await purgeWebUploads(worker, store, { onlyIds: [evidence.id] })).infected).toBe(1);
    expect(await exists(evidence.id)).toBe(false);
  });

  test('the job run twice is a no-op the second time, with no audit row when nothing was deleted', async () => {
    const { storage, objects } = memoryWebUploadStore();
    const orphan = await insertUpload(worker, made, objects, { bytes: bytes(), hoursAgo: 30 });
    const job = createWebUploadsPurge({ storage, appEnv: 'staging', onlyIds: [orphan.id] });
    const first = recordingLogger();
    // P-1336: the run's output counts the deleted upload under its registry rule.
    expect(await job.handle({}, { database: worker, logger: first })).toEqual({
      rows_affected: { web_uploads: 1 },
    });
    expect(await exists(orphan.id)).toBe(false);
    expect(first.lines.find((l) => l.message === 'web uploads purged')?.fields).toEqual({
      orphans: 1,
      infected: 0,
      rejected_type: 0,
      objects_pending: 0,
    });
    const mark = await auditMark(worker, WEB_UPLOAD_PURGE_ACTION);
    const second = recordingLogger();
    expect(await job.handle({}, { database: worker, logger: second })).toEqual({
      rows_affected: { web_uploads: 0 },
    });
    expect(second.lines.find((l) => l.message === 'web uploads purged')?.fields).toEqual({
      orphans: 0,
      infected: 0,
      rejected_type: 0,
      objects_pending: 0,
    });
    expect(await auditSince(worker, WEB_UPLOAD_PURGE_ACTION, mark)).toEqual([]);
    // Counts only: no id or key in the log.
    const text = JSON.stringify([...first.lines, ...second.lines]);
    expect(text).not.toContain(orphan.id);
    expect(text).not.toContain(orphan.key);
  });

  test('a run that dies mid-way leaves every deletion it committed audited, and nothing for what it did not delete (P-1024)', async () => {
    const seed = memoryWebUploadStore();
    const first = await insertUpload(worker, made, seed.objects, { bytes: bytes(), hoursAgo: 50 });
    const second = await insertUpload(worker, made, seed.objects, { bytes: bytes(), hoursAgo: 40 });
    // The run stops while the first upload's object is being deleted, as a crash would (P-1406:
    // after its row's transaction committed; its object stays listed for the retry).
    const stop = new AbortController();
    const stopping = memoryWebUploadStore({
      before: async (call, key) => {
        if (call === 'delete' && key === first.key) stop.abort();
      },
    });
    for (const [key, body] of seed.objects) stopping.objects.set(key, body);
    const mark = await auditMark(worker, WEB_UPLOAD_PURGE_ACTION);
    expect(
      await purgeWebUploads(worker, stopping.store, {
        onlyIds: [first.id, second.id],
        signal: stop.signal,
      }),
    ).toMatchObject({ orphans: 1, objectsPending: 0 });
    expect([await exists(first.id), await exists(second.id)]).toEqual([false, true]);
    const audit = await auditSince(worker, WEB_UPLOAD_PURGE_ACTION, mark);
    expect(audit.map((row) => row.target_id)).toEqual([first.id]);
    // Stopped, not failed: listed with no attempt counted.
    expect(
      (await listedFor(worker, [first.key])).map(({ source, attempts }) => ({ source, attempts })),
    ).toEqual([{ source: 'web_uploads_purge', attempts: 0 }]);
    // The next run deletes the second and audits it.
    expect((await purgeWebUploads(worker, seed.store, { onlyIds: [second.id] })).orphans).toBe(1);
    const after = await auditSince(worker, WEB_UPLOAD_PURGE_ACTION, mark);
    expect(after.map((row) => row.target_id)).toEqual([first.id, second.id]);
  });

  // P-1406 (TRX-1181): the object goes after the row's transaction commits; a failed delete lists
  // it (web_uploads_purge) for the retry instead of keeping the row.
  test('P-1406: the object goes only once the row is gone and committed; a failed delete lists it', async () => {
    const seed = memoryWebUploadStore();
    const orphan = await insertUpload(worker, made, seed.objects, { bytes: bytes(), hoursAgo: 30 });
    const seen: { row: boolean; listed: number }[] = [];
    const broken = memoryWebUploadStore({
      failOn: orphan.key,
      before: async (call, key) => {
        if (call !== 'delete' || key !== orphan.key) return;
        seen.push({
          row: await exists(orphan.id),
          listed: (await listedFor(worker, [key])).length,
        });
      },
    });
    broken.objects.set(orphan.key, seed.objects.get(orphan.key)!);
    expect(
      await purgeWebUploads(worker, broken.store, { onlyIds: [orphan.id], deleteTimeoutMs: 1_000 }),
    ).toMatchObject({ orphans: 1, objectsPending: 1 });
    expect(seen).toEqual([{ row: false, listed: 1 }]);
    expect(await exists(orphan.id)).toBe(false);
    expect(broken.objects.has(orphan.key)).toBe(true);
    expect(
      (await listedFor(worker, [orphan.key])).map(({ bucket, source, attempts }) => ({
        bucket,
        source,
        attempts,
      })),
    ).toEqual([{ bucket: 'quarantine', source: 'web_uploads_purge', attempts: 1 }]);
  });
});

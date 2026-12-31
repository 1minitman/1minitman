import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  auditMark,
  auditSince,
  insertSubmission,
  insertUpload,
  legalHolds,
  madeRows,
  memoryWebUploadStore,
  removeRows,
} from '../web-uploads/test-support';
import {
  CONTACT_RETENTION_ACTION,
  createContactRetention,
  purgeContactSubmissions,
} from './contact-retention';

// contact.retention as app_worker (MOD-14-WRK-01, P-0567; TRX-352; plan §9 "Worker": retention date
// in the past and future, a submission on legal hold, the job run twice). The bucket is an
// in-memory stand-in; every run is scoped to this file's submissions (`onlyIds`), since the API
// suites add submissions to the same database. Holds are placed with the migration login.

const bytes = () => new TextEncoder().encode('synthetic');

describe.skipIf(!databaseTestsReady || !migrationUrl)('contact.retention', () => {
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

  const submissionExists = async (id: string) =>
    (await worker.sql`SELECT 1 FROM contact_submissions WHERE id = ${id}::uuid`).length === 1;
  const uploadExists = async (id: string) =>
    (await worker.sql`SELECT 1 FROM web_uploads WHERE id = ${id}::uuid`).length === 1;

  test('retention deletes past dates with their uploads and keeps future ones', async () => {
    const { store, objects, deletes } = memoryWebUploadStore();
    const past = await insertSubmission(worker, made, -1);
    const future = await insertSubmission(worker, made, 1);
    const evidence = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'clean',
      attachTo: past,
    });
    const pending = await insertUpload(worker, made, objects, { attachTo: past });
    const other = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'clean',
      attachTo: future,
    });
    const mark = await auditMark(worker, CONTACT_RETENTION_ACTION);
    const outcome = await purgeContactSubmissions(worker, store, { onlyIds: [past, future] });
    expect(outcome).toEqual({ submissions: 1, uploads: 2 });
    expect([await submissionExists(past), await submissionExists(future)]).toEqual([false, true]);
    expect([await uploadExists(evidence.id), await uploadExists(pending.id)]).toEqual([
      false,
      false,
    ]);
    expect(await uploadExists(other.id)).toBe(true);
    expect(deletes.sort()).toEqual([evidence.key, pending.key].sort());
    expect(objects.has(other.key)).toBe(true);
    const audit = await auditSince(worker, CONTACT_RETENTION_ACTION, mark);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_kind: 'system', target_id: null });
    expect(audit[0]!.after).toEqual({ submissions: 1, uploads: 2 });
  });

  test('a submission on legal hold is kept, with its uploads, until the hold goes', async () => {
    const { store, objects } = memoryWebUploadStore();
    const held = await insertSubmission(worker, made, -10);
    const evidence = await insertUpload(worker, made, objects, {
      bytes: bytes(),
      status: 'clean',
      attachTo: held,
    });
    await holds.place(held);
    expect(await purgeContactSubmissions(worker, store, { onlyIds: [held] })).toEqual({
      submissions: 0,
      uploads: 0,
    });
    expect([await submissionExists(held), await uploadExists(evidence.id)]).toEqual([true, true]);
    await holds.release();
    expect(await purgeContactSubmissions(worker, store, { onlyIds: [held] })).toEqual({
      submissions: 1,
      uploads: 1,
    });
    expect(await submissionExists(held)).toBe(false);
  });

  test('the job run twice is a no-op the second time, with no audit row and counts only in the log', async () => {
    const { storage } = memoryWebUploadStore();
    const past = await insertSubmission(worker, made, -2);
    const job = createContactRetention({ storage, appEnv: 'staging', onlyIds: [past] });
    const first = recordingLogger();
    // P-1336: the run's output counts the deleted submission under its registry rule.
    expect(await job.handle({}, { database: worker, logger: first })).toEqual({
      rows_affected: { applications_contacts: 1 },
    });
    expect(await submissionExists(past)).toBe(false);
    const mark = await auditMark(worker, CONTACT_RETENTION_ACTION);
    const second = recordingLogger();
    expect(await job.handle({}, { database: worker, logger: second })).toEqual({
      rows_affected: { applications_contacts: 0 },
    });
    const message = 'contact submissions past retention deleted';
    expect(first.lines.find((l) => l.message === message)?.fields).toEqual({
      submissions: 1,
      uploads: 0,
    });
    expect(second.lines.find((l) => l.message === message)?.fields).toEqual({
      submissions: 0,
      uploads: 0,
    });
    expect(await auditSince(worker, CONTACT_RETENTION_ACTION, mark)).toEqual([]);
    expect(JSON.stringify([...first.lines, ...second.lines])).not.toContain(past);
  });

  test('a failed object delete rolls the submission back for the next run', async () => {
    const seed = memoryWebUploadStore();
    const past = await insertSubmission(worker, made, -3);
    const evidence = await insertUpload(worker, made, seed.objects, {
      bytes: bytes(),
      status: 'clean',
      attachTo: past,
    });
    const failing = memoryWebUploadStore({ failOn: evidence.key });
    await expect(
      purgeContactSubmissions(worker, failing.store, { onlyIds: [past] }),
    ).rejects.toThrow('503');
    expect([await submissionExists(past), await uploadExists(evidence.id)]).toEqual([true, true]);
    expect(
      (await purgeContactSubmissions(worker, seed.store, { onlyIds: [past] })).submissions,
    ).toBe(1);
  });
});

import { startLocalS3 } from '@1minitman/storage/testing';
import { afterAll, describe, expect, test } from 'bun:test';
import { evidenceObjectsFrom } from '../jobs/evidence-purge';
import { deleteFrozenCopies } from '../retention/frozen-copies';
import { deleteEvidenceObject, evidenceTargetsOf, mediaStorageFromEnv } from './settings';

// P-1258 (TRX-1032; GAP-MOD04-57): with an evidence bucket set, evidence is deleted from it and
// from the media `originals` too, where a copy written before the bucket was set may remain
// (`evidence:copy` copies, never moves); uploads are deleted from the shared `quarantine` only;
// profile media in `originals` is never touched by an evidence delete of another key.

const s3 = startLocalS3();
afterAll(() => s3.stop());

const env = {
  APP_ENV: 'staging' as const,
  R2_ENDPOINT: s3.endpoint,
  R2_ACCESS_KEY_ID: s3.credentials.accessKeyId,
  R2_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  R2_BUCKET_QUARANTINE: 'q',
  R2_BUCKET_ORIGINALS: 'o',
  R2_BUCKET_VARIANTS: 'v',
};
const body = new Uint8Array([1, 2, 3]);
const has = (bucket: string, key: string) => s3.objects.has(`${bucket}/${key}`);
const seed = (key: string, buckets: string[]) => {
  for (const bucket of buckets) s3.seed(bucket, key, body, 'image/jpeg');
};

describe('evidence deletes with an evidence bucket (P-1258)', () => {
  const storage = mediaStorageFromEnv({ ...env, R2_BUCKET_EVIDENCE: 'evidence' });
  if (!storage.ok) throw new Error('expected storage');
  const evidence = evidenceTargetsOf(storage);

  test('originals: the evidence bucket and the media originals; quarantine: only quarantine', async () => {
    const key = `e/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    seed(key, ['q', 'o', 'evidence']);
    await deleteEvidenceObject(evidence, 'originals', key);
    expect([has('evidence', key), has('o', key), has('q', key)]).toEqual([false, false, true]);
    await deleteEvidenceObject(evidence, 'quarantine', key);
    expect(has('q', key)).toBe(false);
    // Already gone everywhere: still succeeds.
    await deleteEvidenceObject(evidence, 'originals', key);
  });

  test('evidence.purge’s object port goes through the same rule', async () => {
    const key = `e/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    const other = `u/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    seed(key, ['q', 'o', 'evidence']);
    seed(other, ['o']);
    const port = evidenceObjectsFrom(storage);
    if (!port.ok) throw new Error('expected a port');
    for (const bucket of ['originals', 'quarantine'] as const)
      await port.objects.delete(bucket, key);
    expect([has('evidence', key), has('o', key), has('q', key)]).toEqual([false, false, false]);
    // Profile media under another key is untouched.
    expect(has('o', other)).toBe(true);
  });

  test('frozen copies are deleted from both', async () => {
    const key = `e/frozen/r/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    seed(key, ['o', 'evidence']);
    await deleteFrozenCopies(evidence, [key, null, key]);
    expect([has('evidence', key), has('o', key)]).toEqual([false, false]);
  });
});

describe('without an evidence bucket, as before', () => {
  test('originals is the media originals bucket, deleted once', async () => {
    const storage = mediaStorageFromEnv(env);
    if (!storage.ok) throw new Error('expected storage');
    const key = `e/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    seed(key, ['o']);
    await deleteEvidenceObject(evidenceTargetsOf(storage), 'originals', key);
    expect(has('o', key)).toBe(false);
  });
});

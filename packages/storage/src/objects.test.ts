import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  deleteObject,
  headObject,
  ObjectStoreError,
  putObject,
  type ObjectTarget,
} from './objects';
import { sha256Hex } from './sigv4';
import { startLocalS3 } from './testing/local-s3';

// Server-side PUT and HEAD against the local stand-in (1MM-STD-01 section 3.1), never R2.
const local = startLocalS3();
afterAll(() => local.stop());
beforeEach(() => local.objects.clear());

const target = (secretAccessKey = local.credentials.secretAccessKey): ObjectTarget => ({
  endpoint: local.endpoint,
  credentials: { accessKeyId: local.credentials.accessKeyId, secretAccessKey, region: 'auto' },
  bucket: 'backups',
});
const bytes = new TextEncoder().encode('dump bytes '.repeat(1000));
const file = new Blob([bytes]);

describe('putObject', () => {
  test('streams a file with its signed hash, and HEAD reads it back', async () => {
    await putObject(target(), 'daily/a.bin', {
      file,
      sha256: sha256Hex(bytes),
      contentType: 'application/octet-stream',
    });
    expect(local.objects.get('backups/daily/a.bin')?.body).toEqual(bytes);
    expect(await headObject(target(), 'daily/a.bin')).toMatchObject({ bytes: bytes.byteLength });
    expect(await headObject(target(), 'daily/missing.bin')).toBeNull();
  });

  test('the store refuses a body whose hash differs from the signed one', async () => {
    const put = putObject(target(), 'daily/b.bin', {
      file,
      sha256: sha256Hex('something else'),
      contentType: 'application/octet-stream',
    });
    await expect(put).rejects.toMatchObject({ operation: 'put', status: 400 });
    expect(local.objects.size).toBe(0);
  });

  test('a wrong secret fails without naming it', async () => {
    const error = await putObject(target('not-the-secret'), 'daily/c.bin', {
      file,
      sha256: sha256Hex(bytes),
      contentType: 'application/octet-stream',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(String((error as Error).message)).not.toContain('not-the-secret');
    await expect(headObject(target('not-the-secret'), 'daily/c.bin')).rejects.toBeInstanceOf(
      ObjectStoreError,
    );
  });

  test('refuses a malformed hash and an invalid key before any request', async () => {
    const body = { file, sha256: 'abc', contentType: 'application/octet-stream' };
    await expect(putObject(target(), 'daily/d.bin', body)).rejects.toThrow(/sha256/);
    await expect(headObject(target(), '../x')).rejects.toThrow('invalid object key');
  });
});

describe('deleteObject', () => {
  test('removes the object; a missing one is not an error; a wrong secret is', async () => {
    local.seed('backups', 'exports/a.csv', bytes, 'text/csv');
    await deleteObject(target(), 'exports/a.csv');
    expect(local.objects.has('backups/exports/a.csv')).toBe(false);
    await deleteObject(target(), 'exports/a.csv');
    local.seed('backups', 'exports/b.csv', bytes, 'text/csv');
    await expect(deleteObject(target('not-the-secret'), 'exports/b.csv')).rejects.toMatchObject({
      operation: 'delete',
    });
    expect(local.objects.has('backups/exports/b.csv')).toBe(true);
    await expect(deleteObject(target(), '../x')).rejects.toThrow('invalid object key');
  });
});

import { describe, expect, test } from 'bun:test';
import {
  deleteObject,
  getObjectText,
  headObject,
  listObjects,
  objectPath,
  ObjectStoreError,
  presignUrl,
  putObject,
  sha256Hex,
  signRequest,
} from './index';

// P-1294 (TRX-1068): the local media store of `pnpm dev:media` (SeaweedFS, docker-compose.yml
// profile `media`) answers this package's calls as R2 does. Skipped unless MEDIA_STORE_ENDPOINT
// names a running store, e.g. after `docker compose --profile media up -d --wait` and the buckets
// of `pnpm dev:media`:
//   MEDIA_STORE_ENDPOINT=http://localhost:8333 bun test src/local-media-store.integration.test.ts
// The key is the throwaway dev identity of infra/dev/seaweedfs-s3.json.

const endpoint = process.env.MEDIA_STORE_ENDPOINT?.trim() ?? '';
const credentials = {
  accessKeyId: 'local-dev-access-key',
  secretAccessKey: 'local-dev-secret-key-not-a-secret',
  region: 'auto',
};
const bucket = 'media-quarantine';
const target = { endpoint, credentials, bucket };
const text = (value: string) => ({
  file: new Blob([value]),
  sha256: sha256Hex(value),
  contentType: 'text/plain',
});

describe.skipIf(!endpoint)('the local media store (P-1294)', () => {
  test('takes region auto signatures, and refuses a wrong secret', async () => {
    const key = `p1294/${crypto.randomUUID()}.txt`;
    await putObject(target, key, text('hello'));
    expect(await getObjectText(target, key)).toBe('hello');
    expect((await headObject(target, key))?.bytes).toBe(5);
    expect((await listObjects(target, { prefix: key })).objects.map((o) => o.key)).toEqual([key]);
    const wrong = { ...target, credentials: { ...credentials, secretAccessKey: 'wrong' } };
    await expect(putObject(wrong, `${key}.x`, text('x'))).rejects.toThrow(ObjectStoreError);
    await deleteObject(target, key);
    expect(await headObject(target, key)).toBeNull();
  });

  test('a create-only presigned PUT succeeds once, then answers 412', async () => {
    const key = `p1294/${crypto.randomUUID()}.jpg`;
    const url = presignUrl(credentials, {
      method: 'PUT',
      endpoint,
      bucket,
      key,
      expiresInSeconds: 300,
      now: new Date(),
      signedHeaders: { 'content-type': 'image/jpeg' },
      createOnly: true,
    });
    const send = () =>
      fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'image/jpeg', 'if-none-match': '*' },
        body: 'first',
      }).then(async (res) => [res.status, await res.text()] as const);
    expect((await send())[0]).toBe(200);
    expect((await send())[0]).toBe(412);
    expect(await getObjectText(target, key)).toBe('first');
    await deleteObject(target, key);
  });

  test('copies server-side, as the API storage port does', async () => {
    const from = `p1294/${crypto.randomUUID()}.txt`;
    const to = `p1294/${crypto.randomUUID()}.txt`;
    await putObject(target, from, text('copied'));
    const url = new URL(objectPath(bucket, to), `${endpoint}/`);
    const headers = signRequest(credentials, {
      method: 'PUT',
      url,
      headers: { 'x-amz-copy-source': objectPath(bucket, from) },
      now: new Date(),
    });
    const res = await fetch(url, { method: 'PUT', headers });
    expect([res.status, (await res.text()).includes('<Error>')]).toEqual([200, false]);
    expect(await getObjectText(target, to)).toBe('copied');
    await deleteObject(target, from);
    await deleteObject(target, to);
  });

  test('does not create a bucket on upload: a wrong name fails, as on R2', async () => {
    const missing = { ...target, bucket: `no-such-bucket-${Date.now()}` };
    await expect(putObject(missing, 'x.txt', text('x'))).rejects.toThrow(ObjectStoreError);
  });
});

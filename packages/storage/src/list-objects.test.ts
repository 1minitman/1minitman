import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { listObjects, ObjectStoreError, xmlText, type ObjectTarget } from './objects';
import { startLocalS3 } from './testing/local-s3';

// ListObjectsV2 against the local stand-in (P-0709, TRX-487; 1MM-STD-01 section 3.1), never R2:
// prefix, paging, decoded keys and dates, and a refused signature.
const local = startLocalS3();
afterAll(() => local.stop());
beforeEach(() => local.objects.clear());

const target = (secretAccessKey = local.credentials.secretAccessKey): ObjectTarget => ({
  endpoint: local.endpoint,
  credentials: { accessKeyId: local.credentials.accessKeyId, secretAccessKey, region: 'auto' },
  bucket: 'exports',
});
const body = new Uint8Array([1]);

describe('listObjects', () => {
  test('lists only the prefix, in key order, with each object’s time', async () => {
    const old = new Date('2026-12-01T00:00:00.000Z');
    local.seed('exports', 'data-exports/b.zip', body, 'application/zip', old);
    local.seed('exports', 'data-exports/a.zip', body, 'application/zip');
    local.seed('exports', 'admin-exports/x.csv', body, 'text/csv');
    local.seed('other', 'data-exports/elsewhere.zip', body, 'application/zip');

    const page = await listObjects(target(), { prefix: 'data-exports/' });
    expect(page.nextToken).toBeNull();
    expect(page.objects.map((o) => o.key)).toEqual(['data-exports/a.zip', 'data-exports/b.zip']);
    expect(page.objects[1]!.lastModified.toISOString()).toBe(old.toISOString());
  });

  test('pages with the continuation token until the last page', async () => {
    for (const n of [1, 2, 3, 4, 5])
      local.seed('exports', `data-exports/${n}.zip`, body, 'application/zip');
    const seen: string[] = [];
    let token: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await listObjects(target(), {
        prefix: 'data-exports/',
        maxKeys: 2,
        ...(token ? { continuationToken: token } : {}),
      });
      pages += 1;
      seen.push(...page.objects.map((o) => o.key));
      if (!page.nextToken) break;
      token = page.nextToken;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual([1, 2, 3, 4, 5].map((n) => `data-exports/${n}.zip`));
  });

  test('keys with XML’s reserved characters come back as written', async () => {
    local.seed('exports', 'data-exports/a&b<c>"d\'.zip', body, 'application/zip');
    const page = await listObjects(target(), { prefix: 'data-exports/' });
    expect(page.objects.map((o) => o.key)).toEqual(['data-exports/a&b<c>"d\'.zip']);
  });

  test('a refused signature is an ObjectStoreError naming the list and the status only', async () => {
    const refused = listObjects(target('not-the-secret'), { prefix: 'data-exports/' });
    await expect(refused).rejects.toBeInstanceOf(ObjectStoreError);
    await expect(refused).rejects.toMatchObject({ operation: 'list', status: 403 });
  });
});

describe('xmlText', () => {
  test('decodes the named entities and numeric references, and leaves anything else as it is', () => {
    expect(xmlText('a&amp;b&lt;c&gt;&quot;&apos;')).toBe('a&b<c>"\'');
    expect(xmlText('&#65;&#x42;')).toBe('AB');
    expect(xmlText('a&unknown;b & c')).toBe('a&unknown;b & c');
  });
});

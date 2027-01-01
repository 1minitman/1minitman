import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { memberObjectKeyPrefixes } from '@1minitman/db';
import { renditionKey } from '../jobs/media-process';

// Pins the worker's writer of member media keys to the shape an erasure counts by (P-1406,
// TRX-1181; packages/db/src/member-object-keys.ts): every rendition `media.process` stores, and so
// every variant key a purge lists in media_object_deletions, is `u/<user>/<media>/<name>`. The
// member API's writer (media_assets.storage_key) is pinned in packages/db's
// member-object-keys.test.ts.

const user = '0190a7c4-0000-7000-8000-000000000001';
const media = '0190a7c4-0000-7000-8000-000000000002';

describe('member object keys: the worker’s renditions', () => {
  test('a rendition key is under the member’s u/ prefix, then the asset', () => {
    for (const name of ['review', 'card.avif', 'blurred.jpg', 'w640.webp']) {
      const key = renditionKey(user, media, name);
      expect(key.startsWith(memberObjectKeyPrefixes(user)[0]!)).toBe(true);
      expect(key).toBe(`u/${user}/${media}/${name}`);
    }
  });

  test('media.process builds every rendition key with renditionKey and no other way', () => {
    // A variant entry's key is always a `const key = renditionKey(…)`; a new way of building one
    // must come here first.
    const source = readFileSync(new URL('../jobs/media-process.ts', import.meta.url), 'utf8');
    const built = source.match(/const key = [^;]+;/g) ?? [];
    expect(built.length).toBeGreaterThanOrEqual(3);
    for (const line of built) expect(line).toMatch(/^const key = renditionKey\(/);
    expect(source.match(/`u\/\$\{/g) ?? []).toHaveLength(1);
  });
});

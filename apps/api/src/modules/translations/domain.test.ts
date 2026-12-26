import { describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleText, importPlan, mergeBundle } from './domain/bundle';
import {
  catalogueETag,
  matchesIfNoneMatch,
  MAX_DROPPED_KEYS,
  nextCatalogue,
  serializeCatalogue,
  sha256Hex,
  snapshotKey,
} from './domain/catalogue';
import { icuProblem, valueProblem } from './domain/messages';
import { createApp } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';
import { decodeStringCursor, encodeStringCursor, unwiredTranslations } from './http/routes';
import {
  assertSnapshotKey,
  createDirectorySnapshotStore,
  createMemorySnapshotStore,
} from './infrastructure/snapshot-store';

// MOD-02-API-08 (TRX-129): the rules without a database.

const value = (input: Partial<Parameters<typeof valueProblem>[0]>) =>
  valueProblem({ key: 'app.x', locale: 'en', value: 'Hi', isIcu: true, maxLength: null, ...input });

describe('a saved value (rules 20 and 22)', () => {
  test('ICU errors name the kind, line and column; plurals need `other`', () => {
    expect(icuProblem('Hi {name}')).toBeNull();
    expect(icuProblem('{n, plural, one {# like} other {# likes}}')).toBeNull();
    expect(icuProblem('Hi {name')).toEqual({
      code: 'icu_syntax',
      message: 'expect argument closing brace at line 1, column 4',
      line: 1,
      column: 4,
    });
    expect(icuProblem('a\n{n, select, x {1}}')).toMatchObject({ line: 2, column: 18 });
    expect(icuProblem('{x, foo}')).toMatchObject({ code: 'icu_syntax' });
  });

  test('the copy delivery cannot parse is refused here first (GAP-MOD11-19, P-0337)', () => {
    // Delivery renders with the same parser and options, so what this accepts it can format.
    for (const value of [
      'Hello {name',
      '{count, plural, one {# day}}',
      '{count, plural, one {# day} other {# days}',
      '{kind, select, a {x}}',
    ]) {
      expect(icuProblem(value)).toMatchObject({ code: 'icu_syntax' });
    }
    expect(icuProblem('{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}')).toBeNull();
  });

  test('tags are text, not markup', () => {
    expect(icuProblem('<b>bold</b> and <unclosed')).toBeNull();
  });

  test('a non-ICU value skips the parser; max_length counts code points', () => {
    expect(value({ value: 'Hi {name', isIcu: false })).toBeNull();
    expect(value({ value: '😀😀😀', maxLength: 3 })).toBeNull();
    expect(value({ value: '😀😀😀😀', maxLength: 3 })).toEqual({
      code: 'too_long',
      message: 'Must be at most 3 characters',
      max: 3,
    });
  });

  test('the brand name and slogan are never translated; English may change them', () => {
    expect(value({ key: 'brand.name', locale: 'fr' })).toMatchObject({ code: 'not_translatable' });
    expect(value({ key: 'brand.slogan', locale: 'pcm' })).toMatchObject({
      code: 'not_translatable',
    });
    expect(value({ key: 'brand.name', locale: 'en' })).toBeNull();
  });

  test('rule 22 comes before syntax, syntax before length', () => {
    expect(value({ key: 'brand.name', locale: 'fr', value: '{' })).toMatchObject({
      code: 'not_translatable',
    });
    expect(value({ value: '{', maxLength: 0 })).toMatchObject({ code: 'icu_syntax' });
  });
});

describe('the next catalogue (TRX-082)', () => {
  test('reviewed rows apply; a published row the snapshot lacks is added, one it has is kept', () => {
    const { strings, changed } = nextCatalogue(
      { a: 'A', b: 'B' },
      [
        { key: 'b', value: 'B2', status: 'reviewed' },
        { key: 'a', value: 'A-edited-then-reset', status: 'published' },
        { key: 'c', value: 'C', status: 'published' },
        { key: 'd', value: 'D', status: 'draft' },
      ],
      new Set(['a', 'b', 'c', 'd']),
    );
    expect(strings).toEqual({ a: 'A', b: 'B2', c: 'C' });
    expect(Object.keys(strings)).toEqual(['a', 'b', 'c']);
    expect(changed).toBe(2);
  });

  test('nothing new is zero changes', () => {
    expect(
      nextCatalogue({ a: 'A' }, [{ key: 'a', value: 'A', status: 'reviewed' }], new Set(['a']))
        .changed,
    ).toBe(0);
  });

  test('a key with no row left is dropped and counted; a key edited back to draft stays (P-1095)', () => {
    const { strings, changed, dropped } = nextCatalogue(
      { kept: 'K', drafted: 'Live', retired: 'R' },
      [{ key: 'kept', value: 'K', status: 'published' }],
      // `drafted` is edited back to draft: it has a row, but not among the publishable ones.
      new Set(['kept', 'drafted']),
    );
    expect(strings).toEqual({ drafted: 'Live', kept: 'K' });
    expect(dropped).toEqual(['retired']);
    expect(changed).toBe(1);
  });

  test('the mass-drop threshold is 50 (P-1095)', () => {
    expect(MAX_DROPPED_KEYS).toBe(50);
  });

  test('the file is stable: sorted keys, compact JSON, its hash and tag', () => {
    const body = serializeCatalogue('fr', 3, { b: '2', a: '1' });
    expect(body).toBe('{"locale":"fr","version":3,"strings":{"a":"1","b":"2"}}');
    const sha = sha256Hex(body);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshotKey('fr', 3, sha)).toBe(`i18n/fr/v3-${sha.slice(0, 16)}.json`);
    expect(catalogueETag('fr', 3, sha)).toBe(`"fr-3-${sha.slice(0, 16)}"`);
  });

  test('If-None-Match: a listed tag, weak or strong, or *', () => {
    const tag = '"fr-3-abc"';
    expect(matchesIfNoneMatch(undefined, tag)).toBe(false);
    expect(matchesIfNoneMatch('"other"', tag)).toBe(false);
    expect(matchesIfNoneMatch(`"other", W/${tag}`, tag)).toBe(true);
    expect(matchesIfNoneMatch(' * ', tag)).toBe(true);
  });
});

describe('the bundle (TRX-036)', () => {
  test('English arrives published, other locales draft; empty translations are skipped', () => {
    expect(importPlan('en', { 'app.a': 'A', 'app.b': '' })).toEqual({
      rows: [
        { key: 'app.a', value: 'A', status: 'published' },
        { key: 'app.b', value: '', status: 'published' },
      ],
      problems: [],
    });
    expect(importPlan('pcm', { 'app.a': 'Na A', 'app.b': '' })).toEqual({
      rows: [{ key: 'app.a', value: 'Na A', status: 'draft' }],
      problems: [],
    });
  });

  test('every bad entry is reported', () => {
    expect(importPlan('fr', [])).toEqual({
      rows: [],
      problems: ['the file is not a JSON object of key to text'],
    });
    const { problems } = importPlan('fr', {
      'bad key!': 'x',
      'app.n': 3,
      'app.icu': '{',
      'brand.name': '1minitman',
    });
    expect(problems).toEqual([
      'bad key!: not a translation key',
      'app.n: the value is not text',
      'app.icu: expect argument closing brace at line 1, column 1',
      'brand.name: The brand name and slogan are never translated',
    ]);
  });

  test('the export keeps the bundle order, takes catalogue text and appends new keys sorted', () => {
    const { bundle, changed } = mergeBundle(
      { z: 'Z', a: 'old', only: 'kept' },
      { a: 'new', z: 'Z', c: 'C', b: 'B' },
    );
    expect(Object.entries(bundle)).toEqual([
      ['z', 'Z'],
      ['a', 'new'],
      ['only', 'kept'],
      ['b', 'B'],
      ['c', 'C'],
    ]);
    expect(changed).toBe(3);
    expect(bundleText({ a: 'é' })).toBe('{\n  "a": "é"\n}\n');
    expect(bundleText({})).toBe('{}\n');
  });
});

describe('the list cursor', () => {
  test('round-trips key and locale', () => {
    const position = { key: 'n01.title', locale: 'pcm' as const };
    expect(decodeStringCursor(encodeStringCursor(position))).toEqual(position);
  });

  test('anything else is a 422 on cursor', () => {
    const bad = [
      'not base64 json',
      Buffer.from('[]').toString('base64url'),
      Buffer.from('"x"').toString('base64url'),
      Buffer.from(JSON.stringify({ k: 'a b', l: 'en' })).toString('base64url'),
      Buffer.from(JSON.stringify({ k: 'app.x', l: 'de' })).toString('base64url'),
    ];
    for (const cursor of bad) {
      expect(() => decodeStringCursor(cursor)).toThrow(
        expect.objectContaining({ code: 'validation' }) as unknown as Error,
      );
    }
  });
});

describe('snapshot stores', () => {
  const key = `i18n/fr/v1-${'a'.repeat(16)}.json`;

  test('only snapshot keys are accepted', () => {
    expect(() => assertSnapshotKey(key)).not.toThrow();
    for (const bad of ['../etc/passwd', 'i18n/de/v1-aaaaaaaaaaaaaaaa.json', `${key}/..`]) {
      expect(() => assertSnapshotKey(bad)).toThrow('not a snapshot key');
    }
  });

  test('in memory', async () => {
    const store = createMemorySnapshotStore();
    expect(await store.get(key)).toBeNull();
    await store.put(key, '{}');
    expect(await store.get(key)).toBe('{}');
    expect(() => store.get('nope')).toThrow('not a snapshot key');
  });

  test('in a directory: written whole, read back, a missing file is null', async () => {
    const root = await mkdtemp(join(tmpdir(), 'i18n-snapshots-'));
    try {
      const store = createDirectorySnapshotStore(root);
      // Not durable unless the caller says so (GAP-MOD02-17); memory is, for tests.
      expect(store.durable).toBe(false);
      expect(createDirectorySnapshotStore(root, { durable: true }).durable).toBe(true);
      expect(createMemorySnapshotStore().durable).toBe(true);
      expect(await store.get(key)).toBeNull();
      await store.put(key, '{"a":1}');
      expect(await store.get(key)).toBe('{"a":1}');
      expect(await readdir(join(root, 'i18n', 'fr'))).toEqual([`v1-${'a'.repeat(16)}.json`]);
      await expect(store.put('../x', '')).rejects.toThrow('not a snapshot key');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a read error other than a missing file is raised', async () => {
    const root = await mkdtemp(join(tmpdir(), 'i18n-snapshots-'));
    try {
      const store = createDirectorySnapshotStore(root);
      // A directory where the file should be: reading it fails with EISDIR, not ENOENT.
      await store.put(`i18n/fr/v2-${'b'.repeat(16)}.json`, 'x');
      const dirKey = `i18n/fr/v3-${'c'.repeat(16)}.json`;
      await Bun.write(join(root, dirKey, 'inner'), 'x');
      await expect(store.get(dirKey)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('without wiring', () => {
  test('the catalogue routes are listed and answer 503; every method refuses', async () => {
    const app = createApp(testAppDeps());
    for (const path of ['/v1/i18n/en', '/public/v1/i18n/fr']) {
      const res = await app.request(path);
      expect(res.status).toBe(503);
    }
    const calls = [
      () => unwiredTranslations.list({}, 1),
      () =>
        unwiredTranslations.save({ actorKind: 'system' }, 'a', {
          key: 'a.b',
          locale: 'en',
          value: 'x',
        }),
      () => unwiredTranslations.review({ actorKind: 'system' }, 'a', 'a.b', 'en'),
      () => unwiredTranslations.publish({ actorKind: 'system' }, 'a', 'en'),
      () => unwiredTranslations.importBundle({ actorKind: 'system' }, 'en', {}),
      () => unwiredTranslations.catalogue('en'),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ code: 'dependency_unavailable' });
    }
  });
});

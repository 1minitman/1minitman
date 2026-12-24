import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import en from './locales/en';
import {
  barrel,
  englishFiles,
  LOCALES_DIR,
  mergeLegacy,
  namespaceFile,
  readCatalogue,
  serialise,
  splitLegacy,
  writeCatalogue,
} from './files';

// The English catalogue's files (P-0918, TRX-693): each key in exactly one file, the file its
// prefix names; every file in the catalogue's own serialisation; the barrel the runtime imports is
// the one `pnpm i18n:split` generates from the files there are.

describe('the English namespace files', () => {
  const files = englishFiles();

  test('each key is in the file its prefix names, and in no other', () => {
    const seen = new Map<string, string>();
    const misplaced: string[] = [];
    const twice: string[] = [];
    for (const file of files) {
      const strings = JSON.parse(readFileSync(join(LOCALES_DIR, 'en', file), 'utf8')) as Record<
        string,
        string
      >;
      for (const key of Object.keys(strings)) {
        if (namespaceFile(key) !== file) misplaced.push(`${key} in ${file}`);
        if (seen.has(key)) twice.push(`${key} in ${seen.get(key)} and ${file}`);
        seen.set(key, file);
      }
    }
    expect({ misplaced, twice }).toEqual({ misplaced: [], twice: [] });
  });

  test('each file is written as the catalogue is written: two-space JSON and a final newline', () => {
    const unlike = files.filter((file) => {
      const text = readFileSync(join(LOCALES_DIR, 'en', file), 'utf8');
      return serialise(JSON.parse(text) as Record<string, string>) !== text;
    });
    expect(unlike).toEqual([]);
  });

  test('the barrel imports every file and no other (run `pnpm i18n:split` after adding one)', () => {
    expect(readFileSync(join(LOCALES_DIR, 'en', 'index.ts'), 'utf8')).toBe(barrel(files));
  });

  test('the runtime catalogue is the files merged', () => {
    expect(en as Record<string, string>).toEqual(readCatalogue('en'));
  });

  test('the namespace of a key: its first segment, and under admin its second', () => {
    expect(namespaceFile('auth.signIn.title')).toBe('auth.json');
    expect(namespaceFile('admin.billing.refund')).toBe('admin/billing.json');
    expect(namespaceFile('admin.title')).toBe('admin.json');
    expect(namespaceFile('brand')).toBe('brand.json');
  });

  test('written and read back: the same keys, each file in the given order; a key in two files is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'i18n-files-'));
    try {
      writeCatalogue('en', { 'b.one': '1', 'a.one': '2', 'admin.x.y': '3', 'b.two': '4' }, dir);
      expect(englishFiles(dir)).toEqual(['a.json', 'admin/x.json', 'b.json']);
      expect(readFileSync(join(dir, 'en', 'b.json'), 'utf8')).toBe(
        serialise({ 'b.one': '1', 'b.two': '4' }),
      );
      expect(readCatalogue('en', dir)).toEqual({
        'a.one': '2',
        'admin.x.y': '3',
        'b.one': '1',
        'b.two': '4',
      });
      // A file no key needs any more is removed.
      writeCatalogue('en', { 'a.one': '2' }, dir);
      expect(englishFiles(dir)).toEqual(['a.json']);
      mkdirSync(join(dir, 'en', 'admin'), { recursive: true });
      writeFileSync(join(dir, 'en', 'admin', 'z.json'), '{"a.one": "again"}\n');
      expect(() => readCatalogue('en', dir)).toThrow('"a.one" is in more than one file');
      writeFileSync(join(dir, 'pcm.json'), '{}\n');
      expect(readCatalogue('pcm', dir)).toEqual({});
      writeCatalogue('pcm', { 'a.one': 'Na am' }, dir);
      expect(readFileSync(join(dir, 'pcm.json'), 'utf8')).toBe(serialise({ 'a.one': 'Na am' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// P-0921 (TRX-696): a branch cut before the split carries the whole old `en.json`. Folding it in
// must never revert develop's newer text: only keys the files lack are added, a differing key is
// refused unless named, and `en.json` goes.
describe('i18n:split with a leftover en.json', () => {
  const withDir = (run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'i18n-legacy-'));
    try {
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const files = (dir: string) =>
    Object.fromEntries(
      englishFiles(dir).map((file) => [file, readFileSync(join(dir, 'en', file), 'utf8')]),
    );
  const develop = { 'a.one': 'One, as develop has it now', 'a.two': 'Two', 'admin.x.y': 'Y' };

  test('a stale full en.json changes nothing: same files, byte for byte, and en.json is removed', () => {
    withDir((dir) => {
      writeCatalogue('en', develop, dir);
      const before = files(dir);
      const barrelBefore = readFileSync(join(dir, 'en', 'index.ts'), 'utf8');
      // The branch's copy of the whole catalogue, identical to the files.
      writeFileSync(
        join(dir, 'en.json'),
        serialise({ 'a.one': 'One, as develop has it now', 'a.two': 'Two', 'admin.x.y': 'Y' }),
      );
      expect(splitLegacy(dir)).toMatchObject({ ok: true, added: [], taken: [], legacy: true });
      expect(files(dir)).toEqual(before);
      expect(readFileSync(join(dir, 'en', 'index.ts'), 'utf8')).toBe(barrelBefore);
      expect(existsSync(join(dir, 'en.json'))).toBe(false);
    });
  });

  test('a stale text is refused, listed, and nothing is written; en.json stays for the fix', () => {
    withDir((dir) => {
      writeCatalogue('en', develop, dir);
      const before = files(dir);
      writeFileSync(
        join(dir, 'en.json'),
        serialise({
          'a.one': 'One, as it was when the branch was cut',
          'a.two': 'Two',
          'b.new': 'New',
        }),
      );
      expect(splitLegacy(dir)).toEqual({ ok: false, conflicts: ['a.one'], unknownTakes: [] });
      expect(files(dir)).toEqual(before);
      expect(existsSync(join(dir, 'en.json'))).toBe(true);
    });
  });

  test('only the keys the files lack are added, each last in its file; a new namespace gets its file and import', () => {
    withDir((dir) => {
      writeCatalogue('en', develop, dir);
      writeFileSync(
        join(dir, 'en.json'),
        serialise({ 'a.one': 'One, as develop has it now', 'a.three': 'Three', 'c.only': 'C' }),
      );
      expect(splitLegacy(dir)).toMatchObject({ ok: true, added: ['a.three', 'c.only'], taken: [] });
      expect(readCatalogue('en', dir)).toEqual({ ...develop, 'a.three': 'Three', 'c.only': 'C' });
      expect(Object.keys(JSON.parse(readFileSync(join(dir, 'en', 'a.json'), 'utf8')))).toEqual([
        'a.one',
        'a.two',
        'a.three',
      ]);
      expect(readFileSync(join(dir, 'en', 'index.ts'), 'utf8')).toBe(barrel(englishFiles(dir)));
      expect(existsSync(join(dir, 'en.json'))).toBe(false);
    });
  });

  test("--take-branch keeps en.json's text for the named keys only; a named key en.json lacks is refused", () => {
    withDir((dir) => {
      writeCatalogue('en', develop, dir);
      writeFileSync(join(dir, 'en.json'), serialise({ 'a.one': 'One, rewritten on the branch' }));
      expect(splitLegacy(dir, new Set(['a.one', 'z.absent']))).toEqual({
        ok: false,
        conflicts: [],
        unknownTakes: ['z.absent'],
      });
      expect(splitLegacy(dir, new Set(['a.one']))).toMatchObject({ ok: true, taken: ['a.one'] });
      expect(readCatalogue('en', dir)['a.one']).toBe('One, rewritten on the branch');
    });
  });

  test('mergeLegacy: absent added, equal skipped, different refused unless named', () => {
    expect(mergeLegacy({ k: 'new', same: 's' }, { k: 'old', same: 's', add: 'a' })).toEqual({
      merged: { k: 'new', same: 's', add: 'a' },
      added: ['add'],
      taken: [],
      conflicts: ['k'],
    });
    expect(mergeLegacy({ k: 'new' }, { k: 'old' }, new Set(['k'])).merged).toEqual({ k: 'old' });
  });

  test('with no en.json the files and barrel are rewritten as they are', () => {
    withDir((dir) => {
      writeCatalogue('en', develop, dir);
      const before = files(dir);
      expect(splitLegacy(dir)).toMatchObject({ ok: true, legacy: false, keys: 3 });
      expect(files(dir)).toEqual(before);
    });
  });
});

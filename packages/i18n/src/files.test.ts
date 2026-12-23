import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import en from './locales/en';
import {
  barrel,
  englishFiles,
  LOCALES_DIR,
  namespaceFile,
  readCatalogue,
  serialise,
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

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { englishFiles } from './files';

// JSON.parse keeps the last of two equal keys and says nothing, so a merge that adds a key twice
// silently replaces the earlier copy. These tests read the raw text instead.

interface Duplicate {
  key: string;
  lines: number[];
}

/** Keys that appear more than once in the same object, with their 1-based line numbers. */
const duplicateKeys = (text: string): Duplicate[] => {
  const found: Duplicate[] = [];
  let at = 0;
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;
  const skipSpace = () => {
    while (/\s/.test(text[at] ?? '')) at += 1;
  };
  const readString = (): string => {
    let value = '';
    at += 1; // opening quote
    while (text[at] !== '"') {
      if (at >= text.length) throw new Error('unterminated string');
      if (text[at] === '\\') {
        value += text.slice(at, at + 2);
        at += 2;
      } else {
        value += text[at];
        at += 1;
      }
    }
    at += 1; // closing quote
    return value;
  };
  const readValue = (): void => {
    skipSpace();
    const ch = text[at];
    if (ch === '{') {
      at += 1;
      const seen = new Map<string, number[]>();
      skipSpace();
      while (text[at] !== '}') {
        skipSpace();
        const line = lineAt(at);
        const key = readString();
        seen.set(key, [...(seen.get(key) ?? []), line]);
        skipSpace();
        at += 1; // colon
        readValue();
        skipSpace();
        if (text[at] === ',') at += 1;
        skipSpace();
      }
      at += 1;
      for (const [key, lines] of seen) if (lines.length > 1) found.push({ key, lines });
    } else if (ch === '[') {
      at += 1;
      skipSpace();
      while (text[at] !== ']') {
        readValue();
        skipSpace();
        if (text[at] === ',') at += 1;
        skipSpace();
      }
      at += 1;
    } else if (ch === '"') {
      readString();
    } else {
      // number, true, false or null
      while (at < text.length && !/[\s,}\]]/.test(text[at]!)) at += 1;
    }
  };
  readValue();
  return found;
};

const localesDir = join(import.meta.dir, 'locales');
// P-0918 (TRX-693): English is one file per namespace under `en/`; pcm and fr are one file each.
const catalogues = [
  ...readdirSync(localesDir).filter((name) => name.endsWith('.json')),
  ...englishFiles(localesDir).map((file) => `en/${file}`),
].sort();

describe('no key appears twice in one object', () => {
  test('every locale catalogue is checked', () => {
    expect(catalogues.filter((name) => !name.startsWith('en/'))).toEqual(['fr.json', 'pcm.json']);
    expect(catalogues.filter((name) => name.startsWith('en/')).length).toBeGreaterThan(100);
  });

  test.each(catalogues)('%s has no duplicate key', (name) => {
    expect(duplicateKeys(readFileSync(join(localesDir, name), 'utf8'))).toEqual([]);
  });

  test('the check finds a duplicate, nested ones too, and ignores equal keys elsewhere', () => {
    expect(duplicateKeys('{\n  "a": 1,\n  "b": 2,\n  "a": 3\n}')).toEqual([
      { key: 'a', lines: [2, 4] },
    ]);
    expect(duplicateKeys('{"x": {"k": 1, "k": 2}, "y": {"k": 3}}')).toEqual([
      { key: 'k', lines: [1, 1] },
    ]);
    expect(
      duplicateKeys('{"x": {"k": 1}, "y": {"k": 2}, "k": ["k", "k", true, null, 1.5]}'),
    ).toEqual([]);
    expect(duplicateKeys('{"a": "say \\"a\\": here", "b": 1}')).toEqual([]);
  });
});

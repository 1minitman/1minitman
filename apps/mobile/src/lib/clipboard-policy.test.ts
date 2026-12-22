import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// P-0813 (coordinator, 22 Dec 2026): the app writes to the clipboard (Copy) and never reads it.
// Reading shows iOS's paste banner and is a privacy surface, so no source may call a read.
const READS =
  /\b(getStringAsync|getUrlAsync|getImageAsync|hasStringAsync|hasUrlAsync|hasImageAsync|addClipboardListener|removeClipboardListener|ClipboardPasteButton|useClipboard)\b/;

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });

test('no app source reads the clipboard', () => {
  const files = sources(join(__dirname, '..'));
  expect(files.length).toBeGreaterThan(50);
  const readers = files.filter((file) => READS.test(readFileSync(file, 'utf8')));
  expect(readers).toEqual([]);
});

test('the check would catch a read', () => {
  expect(READS.test('await Clipboard.getStringAsync()')).toBe(true);
  expect(READS.test('await Clipboard.setStringAsync(text)')).toBe(false);
});

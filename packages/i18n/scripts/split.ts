import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  englishFiles,
  LOCALES_DIR,
  readCatalogue,
  writeCatalogue,
  type Strings,
} from '../src/files';

// `pnpm i18n:split` (P-0918, TRX-693). Writes the English catalogue as its namespace files and
// regenerates `locales/en/index.ts`. A branch made before the split still adds its keys to the old
// `locales/en.json`: after it merges develop, run this and the keys move into the files their
// prefixes name (a value it changed replaces the one there; a key it added goes last in its file),
// and `en.json` is removed. With no `en.json` it only rewrites the files in their own order and the
// barrel, which is how a new namespace file gets its import.

const legacy = join(LOCALES_DIR, 'en.json');
const current: Strings = englishFiles().length > 0 ? readCatalogue('en') : {};
const merged: Strings = { ...current };
let moved = 0;
if (existsSync(legacy)) {
  const old = JSON.parse(readFileSync(legacy, 'utf8')) as Strings;
  for (const [key, value] of Object.entries(old)) {
    if (merged[key] !== value) moved += 1;
    merged[key] = value;
  }
}
writeCatalogue('en', merged);
if (existsSync(legacy)) rmSync(legacy);
console.log(
  `i18n:split: ${Object.keys(merged).length} key(s) in ${englishFiles().length} file(s)` +
    (moved > 0 ? `; ${moved} key(s) taken from en.json` : ''),
);

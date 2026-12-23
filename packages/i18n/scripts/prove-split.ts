import { execFileSync } from 'node:child_process';
import {
  englishFiles,
  LOCALES_DIR,
  namespaceFile,
  readCatalogue,
  type Strings,
} from '../src/files';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The one-time proof of P-0918 (TRX-693): the namespace files hold exactly the catalogue the single
// `en.json` held at `<base>`. `bun scripts/prove-split.ts <base commit>` prints three checks and
// exits 1 if any fails:
//   1. both catalogues, serialised with their keys sorted, are byte for byte the same;
//   2. the key count, and every key's English text, are the same (each difference listed);
//   3. each namespace file keeps its keys in their order in the old file (a subsequence of it),
//      and each key is in the file its prefix names.
// The runtime catalogue's key order becomes namespace-grouped; key order is not part of the
// contract (coordinator, 24 Dec 2026).

const base = process.argv[2];
if (!base) {
  console.error('usage: bun scripts/prove-split.ts <base commit>');
  process.exit(2);
}
const old = JSON.parse(
  execFileSync('git', ['show', `${base}:packages/i18n/src/locales/en.json`], { encoding: 'utf8' }),
) as Strings;
const merged = readCatalogue('en');

const sorted = (strings: Strings) =>
  JSON.stringify(
    Object.fromEntries(
      Object.keys(strings)
        .sort()
        .map((k) => [k, strings[k]]),
    ),
    null,
    2,
  );
const sameSorted = sorted(old) === sorted(merged);

const differences: string[] = [];
for (const key of new Set([...Object.keys(old), ...Object.keys(merged)])) {
  if (old[key] !== merged[key]) differences.push(key);
}

const position = new Map(Object.keys(old).map((key, index) => [key, index]));
const orderProblems: string[] = [];
for (const file of englishFiles()) {
  const keys = Object.keys(
    JSON.parse(readFileSync(join(LOCALES_DIR, 'en', file), 'utf8')) as Strings,
  );
  let last = -1;
  for (const key of keys) {
    const at = position.get(key) ?? -1;
    if (at < last) orderProblems.push(`${file}: ${key} is out of its old order`);
    last = Math.max(last, at);
    if (namespaceFile(key) !== file)
      orderProblems.push(`${file}: ${key} belongs in ${namespaceFile(key)}`);
  }
}

console.log(
  `base ${base}: ${Object.keys(old).length} keys; files: ${Object.keys(merged).length} keys in ${englishFiles().length} files`,
);
console.log(`1. sorted-key text identical: ${sameSorted ? 'yes' : 'NO'}`);
console.log(
  `2. key count equal: ${Object.keys(old).length === Object.keys(merged).length ? 'yes' : 'NO'}; differing keys: ${differences.length}${differences.length ? ` (${differences.slice(0, 20).join(', ')})` : ''}`,
);
console.log(
  `3. each file a subsequence of the old order, each key in its prefix's file: ${orderProblems.length === 0 ? 'yes' : `NO (${orderProblems.slice(0, 20).join('; ')})`}`,
);
process.exit(sameSorted && differences.length === 0 && orderProblems.length === 0 ? 0 : 1);

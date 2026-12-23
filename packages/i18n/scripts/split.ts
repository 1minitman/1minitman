import { splitLegacy } from '../src/files';

// `pnpm i18n:split [--take-branch key1,key2]` (P-0918, TRX-693; P-0921, TRX-696). Writes the
// English catalogue as its namespace files and regenerates `locales/en/index.ts`.
//
// A branch made before the split still has the old `locales/en.json`, the whole catalogue as it was
// when the branch was cut. After it merges develop, run this: keys only `en.json` has are added to
// the files their prefixes name (each last in its file) and `en.json` is removed. A key the files
// already hold keeps their text, since the branch's copy may be older than develop's. A key whose
// text differs in the two is refused, listed, and nothing is written, unless it is named in
// `--take-branch` (the branch really changed that text). With no `en.json` it only rewrites the files
// in their own order and the barrel, which is how a new namespace file gets its import.

const flag = process.argv.indexOf('--take-branch');
const take = new Set(
  flag >= 0
    ? (process.argv[flag + 1] ?? '')
        .split(',')
        .map((key) => key.trim())
        .filter(Boolean)
    : [],
);
const result = splitLegacy(undefined, take);
if (!result.ok) {
  if (result.conflicts.length > 0) {
    console.error(
      `i18n:split: ${result.conflicts.length} key(s) differ between en.json and the namespace files; nothing written.`,
    );
    console.error(
      "Keep the files' text by deleting these keys from en.json, or keep en.json's with --take-branch:",
    );
    for (const key of result.conflicts) console.error(`  ${key}`);
  }
  if (result.unknownTakes.length > 0) {
    console.error(
      `i18n:split: --take-branch names key(s) en.json lacks: ${result.unknownTakes.join(', ')}`,
    );
  }
  process.exit(1);
}
console.log(
  `i18n:split: ${result.keys} key(s) in ${result.files} file(s)` +
    (result.legacy
      ? `; ${result.added.length} added from en.json, ${result.taken.length} taken by --take-branch; en.json removed`
      : ''),
);

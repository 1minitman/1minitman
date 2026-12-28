import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DECK_CACHE_SIZE } from './domain/deck';

// P-1160 (TRX-934): deck_recheck() (migration 0338) is given server-held deck lists only, so it has
// one caller in apps/: the discovery deck reader's cards() (infrastructure/deck-reader.ts), through
// the `deckRecheck` helper that holds the SQL text (infrastructure/deck-recheck.ts). Every .ts,
// .tsx, .mts and .cts file under apps/ is scanned, code only (comments are left out). Not scanned:
// node_modules, build output (dist, build, coverage), native projects (ios, android), dot
// directories (.expo, .turbo, .maestro and the like), and test files (*.test.*, *.spec.*), which
// call the function to prove it. packages/ is scanned the same way, except db/migrations and
// db/roles (the function's definition and grants). A second caller fails here until it is reviewed.

const APPS = new URL('../../../../', import.meta.url).pathname;
const PACKAGES = join(APPS, '..', 'packages');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'ios', 'android']);
const SOURCE = /\.(ts|tsx|mts|cts)$/;
const TEST = /\.(test|spec)\./;

const HELPER_FILE = 'api/src/modules/discovery/infrastructure/deck-recheck.ts';
const READER_FILE = 'api/src/modules/discovery/infrastructure/deck-reader.ts';

/** Every scanned source file under `root`, as [path relative to root, text]. */
const sources = (root: string): [string, string][] => {
  const found: [string, string][] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
      } else if (SOURCE.test(entry.name) && !TEST.test(entry.name)) {
        const path = join(dir, entry.name);
        found.push([relative(root, path), readFileSync(path, 'utf8')]);
      }
    }
  };
  walk(root);
  return found.sort(([a], [b]) => a.localeCompare(b));
};

/** The code of a TypeScript file: block comments and line comments left out. */
const code = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

/** Which files name the SQL function, which use the helper, and how often the reader calls it. */
const callers = (files: [string, string][]) => {
  const sql: string[] = [];
  const helper: string[] = [];
  let readerCalls = 0;
  for (const [file, text] of files) {
    const body = code(text);
    if (/\bdeck_recheck\b/.test(body)) sql.push(file);
    if (/\bdeckRecheck\b/.test(body)) helper.push(file);
    if (file === READER_FILE) readerCalls = body.match(/\bdeckRecheck\s*\(/g)?.length ?? 0;
  }
  return { sql, helper, readerCalls };
};

const NOTE =
  'deck_recheck() is for server-held deck lists only and has one caller (the deck reader); a new ' +
  'caller needs review: show its ids never come from a request, then add it here';

describe('deck_recheck() has one caller in apps/ (P-1160)', () => {
  test('only the deck reader calls it, through deckRecheck', () => {
    const files = sources(APPS);
    // The scan reached every app and the two files it names.
    const roots = new Set(files.map(([file]) => file.split('/')[0]));
    expect([...roots].sort()).toEqual(['admin', 'api', 'mobile', 'site', 'web', 'worker']);
    expect(files.map(([file]) => file)).toEqual(expect.arrayContaining([HELPER_FILE, READER_FILE]));
    expect({ ...callers(files), note: NOTE }).toEqual({
      sql: [HELPER_FILE],
      helper: [READER_FILE, HELPER_FILE],
      readerCalls: 1,
      note: NOTE,
    });
  });

  test('no shared package calls it either', () => {
    // packages/ is scanned the same way, except the function's own definition and grants
    // (db/migrations, db/roles), so a caller added to a shared package is found too.
    const files = sources(PACKAGES).filter(
      ([file]) => !file.startsWith('db/migrations/') && !file.startsWith('db/roles/'),
    );
    const roots = new Set(files.map(([file]) => file.split('/')[0]));
    expect([...roots]).toEqual(expect.arrayContaining(['contracts', 'db', 'entitlements']));
    const { sql, helper } = callers(files);
    expect({ sql, helper, note: NOTE }).toEqual({ sql: [], helper: [], note: NOTE });
  });

  test('positive control: a second caller, in code or in SQL text, is found; a comment is not', () => {
    const files: [string, string][] = [
      [HELPER_FILE, 'export const deckRecheck = () => sql`SELECT id FROM deck_recheck(1) AS id`;'],
      [READER_FILE, "import { deckRecheck } from './deck-recheck';\nconst q = deckRecheck();"],
      ['worker/src/jobs/other.ts', "import { deckRecheck } from 'x';\nconst a = deckRecheck();"],
      ['admin/src/raw.ts', 'const b = sql`SELECT * FROM deck_recheck($1, $2, $3, $4)`;'],
      ['web/src/note.ts', '// deck_recheck() and deckRecheck are named here in a comment only\n'],
      ['site/src/block.ts', '/* deckRecheck(), deck_recheck() */ const url = "https://x";'],
    ];
    expect(callers(files)).toEqual({
      sql: [HELPER_FILE, 'admin/src/raw.ts'],
      helper: [HELPER_FILE, READER_FILE, 'worker/src/jobs/other.ts'],
      readerCalls: 1,
    });
  });

  test('the function refuses more ids than a deck list holds: its cap is DECK_CACHE_SIZE', () => {
    const migration = readFileSync(
      join(APPS, '..', 'packages', 'db', 'migrations', '0338_deck_recheck.sql'),
      'utf8',
    );
    const caps = [...migration.matchAll(/cardinality\(p_ids\) > (\d+)/g)].map((m) => Number(m[1]));
    expect(caps).toEqual([DECK_CACHE_SIZE]);
  });
});

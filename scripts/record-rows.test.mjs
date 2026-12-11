// Tests of scripts/record-rows.mjs (P-0359): each runs the script in a temporary copy of a small
// repository (two plans and a LOG-03), so convert, tables, check, split and stamp run for real.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nextVersion, parseRow, versionKey } from './record-rows.mjs';

const script = fileURLToPath(new URL('./record-rows.mjs', import.meta.url));
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const PLAN = `# 1MM-EXE-MOD-07 · Discovery

|                  |                                         |
| ---------------- | --------------------------------------- |
| **Status**       | Approved baseline · v1.0 · 24 Nov 2026 |

## Change log

| Version | Date        | Change      |
| ------- | ----------- | ----------- |
| v1.0    | 24 Nov 2026 | First issue |
| v1.2    | 2 Dec 2026  | Out of order, kept |
| v1.1    | 1 Dec 2026  | Second |
`;
const DESC_PLAN = `# 1MM-EXE-MOD-17 · Network

## Change log

| Version | Date        | Change |
| ------- | ----------- | ------ |
| v1.1    | 2 Dec 2026  | Newer  |
| v1.0    | 24 Nov 2026 | First  |
`;
const LOG03 = `# 1MM-LOG-03

## 2. Register of extensions

### 2.1 Extensions recorded after the baseline

| Id      | Originating gaps | Type | Summary |
| ------- | ---------------- | ---- | ------- |
| TRX-110 | GAP-MOD00-47     | TR   | One     |
| TRX-111 | —                | TR   | Two     |

## Change log

| Version | Date        | Change |
| ------- | ----------- | ------ |
| v1.2    | 2 Dec 2026  | TRX-111 added |
| v1.1    | 1 Dec 2026  | TRX-110 added |
| v1.1    | 1 Dec 2026  | A second v1.1, as on develop |
`;

/** A small repository with the script, two plans and LOG-03, committed. */
const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'record-rows-'));
  made.push(dir);
  mkdirSync(join(dir, 'scripts'));
  cpSync(script, join(dir, 'scripts/record-rows.mjs'));
  mkdirSync(join(dir, 'docs/execution'), { recursive: true });
  mkdirSync(join(dir, 'docs/log/entries'), { recursive: true });
  writeFileSync(join(dir, 'docs/execution/1MM-EXE-MOD-07-DISCOVERY.md'), PLAN);
  writeFileSync(join(dir, 'docs/execution/1MM-EXE-MOD-17-NETWORK.md'), DESC_PLAN);
  writeFileSync(
    join(dir, 'docs/execution/1MM-EXE-MOD-00-ARCHIVE.md'),
    '# frozen\n\n## Change log\n\n| Version | Date | Change |\n| --- | --- | --- |\n| 1.0 | x | y |\n',
  );
  writeFileSync(join(dir, 'docs/1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md'), LOG03);
  git(dir, 'init', '-q');
  commit(dir, 'base');
  return dir;
};
const git = (dir, ...args) =>
  execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
const commit = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
};
const run = (dir, ...args) =>
  execFileSync('node', ['scripts/record-rows.mjs', ...args], { cwd: dir, encoding: 'utf8' });
const fails = (dir, ...args) => {
  try {
    run(dir, ...args);
  } catch (error) {
    return `${error.stdout}${error.stderr}`;
  }
  assert.fail(`record-rows ${args.join(' ')} succeeded`);
};
const read = (dir, path) => readFileSync(join(dir, path), 'utf8');
const checkIn = async (dir) => {
  const mod = await import(`${join(dir, 'scripts/record-rows.mjs')}?${Math.random()}`);
  return mod.checkRows;
};
const stripMarkers = (text) =>
  text
    .split('\n')
    .filter(
      (l, i, all) =>
        !/^<!-- (rows:(start|end)|prettier-ignore-(start|end))/.test(l) &&
        !(
          l === '' &&
          (/^<!-- rows:start/.test(all[i - 1] ?? '') || /^<!-- rows:end/.test(all[i + 1] ?? ''))
        ),
    )
    .join('\n');

test('parseRow, versionKey and nextVersion', () => {
  assert.deepEqual(parseRow('seq: 3\nversion: v1.2\n---\n| v1.2 | d | c |\n'), {
    seq: '3',
    version: 'v1.2',
    line: '| v1.2 | d | c |',
    first: 'v1.2',
  });
  assert.throws(() => parseRow('---\n| a |\n| b |\n'), /exactly one table line/);
  assert.throws(() => parseRow('who: me\n---\n| a |\n'), /not seq: or version:/);
  assert.throws(() => parseRow('---\nnot a row\n'), /one table line/);
  assert.deepEqual(versionKey('1.0–1.60'), [1, 0]);
  assert.ok(versionKey('v1.10')[1] > versionKey('v1.9')[1]);
  assert.equal(nextVersion('1.124'), '1.125');
  assert.equal(nextVersion('v1.9'), 'v1.10');
  assert.throws(() => nextVersion('draft'), /cannot count on/);
});

test('convert keeps every document byte for byte, out-of-order rows and duplicates too', async () => {
  const dir = repo();
  run(dir, 'convert');
  for (const path of [
    'docs/execution/1MM-EXE-MOD-07-DISCOVERY.md',
    'docs/execution/1MM-EXE-MOD-17-NETWORK.md',
    'docs/1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md',
  ])
    assert.equal(stripMarkers(read(dir, path)), git(dir, 'show', `HEAD:${path}`));
  assert.equal(
    read(dir, 'docs/execution/1MM-EXE-MOD-00-ARCHIVE.md'),
    git(dir, 'show', 'HEAD:docs/execution/1MM-EXE-MOD-00-ARCHIVE.md'),
  );
  assert.deepEqual(readdirSync(join(dir, 'docs/log/rows/log03/changes')).sort(), [
    'v1.1-2.md',
    'v1.1.md',
    'v1.2.md',
  ]);
  assert.deepEqual(readdirSync(join(dir, 'docs/log/rows/log03/trx')).sort(), [
    'TRX-110.md',
    'TRX-111.md',
  ]);
  assert.match(
    read(dir, 'docs/execution/1MM-EXE-MOD-17-NETWORK.md'),
    /rows:start plans\/MOD-17 desc/,
  );
  assert.equal(run(dir, 'tables', '--check').trim(), 'tables are current');
  assert.deepEqual((await checkIn(dir))(), []);
  assert.match(fails(dir, 'convert'), /already converted/);
});

test('a row edited in the table, or a broken row file, fails the check', async () => {
  const dir = repo();
  run(dir, 'convert');
  const plan = 'docs/execution/1MM-EXE-MOD-07-DISCOVERY.md';
  writeFileSync(join(dir, plan), read(dir, plan).replace('| Second |', '| Edited |'));
  assert.match(fails(dir, 'tables', '--check'), /not current/);
  let problems = (await checkIn(dir))();
  assert.ok(problems.some((p) => p.includes('not what its row files give')));
  run(dir, 'tables');
  assert.match(read(dir, plan), /\| Second \|/);

  writeFileSync(
    join(dir, 'docs/log/rows/plans/MOD-07/v1.1.md'),
    'seq: 2\nversion: v1.1\n---\n| v1.1 | x | y |\n',
  );
  writeFileSync(
    join(dir, 'docs/log/rows/plans/MOD-07/bad.md'),
    'version: v1.0\n---\n| v1.9 | x | y |\n',
  );
  writeFileSync(
    join(dir, 'docs/log/rows/log03/trx/TRX-200.md'),
    'seq: 1\n---\n| TRX-201 | a | b | c |\n',
  );
  writeFileSync(
    join(dir, 'docs/log/rows/plans/MOD-07/again.md'),
    'seq: 9\nversion: v1.0\n---\n| v1.0 | x | y |\n',
  );
  mkdirSync(join(dir, 'docs/log/rows/plans/MOD-99'));
  run(dir, 'tables');
  problems = (await checkIn(dir))();
  for (const want of [
    'seq: 2 is used twice',
    'version: v1.0 but the row says v1.9',
    'seq: is a whole number',
    'a TRX row has no keys',
    'holds the row of TRX-200',
    'plans/MOD-99: no table is generated from it',
    'version v1.0 is also in',
  ])
    assert.ok(
      problems.some((p) => p.includes(want)),
      `${want} in ${problems.join(' / ')}`,
    );
  assert.ok(
    !problems.some((p) => p.includes('v1.1 is also')),
    'the legacy duplicate is allowed in log03 only',
  );
});

test('a feature pull request adds next rows; the sweep stamps them in merge order', async () => {
  const dir = repo();
  run(dir, 'convert');
  commit(dir, 'converted');
  // An entry from before rows were files, with both sections.
  writeFileSync(
    join(dir, 'docs/log/entries/P-0400.md'),
    `### P-0400 · 2026-12-12 · MOD-07 · x\n\n| Field | Entry |\n| --- | --- |\n| Date | 12 Dec 2026 |\n\n## Plan change-log row\n\nFor \`docs/execution/1MM-EXE-MOD-07-DISCOVERY.md\`:\n\n| Version | Date | Change |\n| --- | --- | --- |\n| v1.9 | 12 Dec 2026 | From P-0400 |\n\n## LOG-03 rows\n\nFor \`docs/1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md\`:\n\n| Id | Originating gaps | Type | Summary |\n| --- | --- | --- | --- |\n| TRX-112 | — | TR | Three |\n\n| Version | Date | Change |\n| --- | --- | --- |\n| v1.7 | 12 Dec 2026 | TRX-112 added |\n`,
  );
  assert.match(run(dir, 'split', 'P-0400'), /wrote/);
  assert.equal(read(dir, 'docs/log/entries/P-0400.md').includes('## Plan change-log row'), false);
  assert.equal(
    read(dir, 'docs/log/rows/plans/MOD-07/P-0400.md'),
    'version: next\n---\n| next | 12 Dec 2026 | From P-0400 |\n',
  );
  assert.equal(
    read(dir, 'docs/log/rows/log03/changes/P-0400.md'),
    'version: next\n---\n| next | 12 Dec 2026 | TRX-112 added |\n',
  );
  assert.equal(
    read(dir, 'docs/log/rows/log03/trx/TRX-112.md'),
    '---\n| TRX-112 | — | TR | Three |\n',
  );
  run(dir, 'tables');
  // A next row is not shown until stamped; a TRX row is shown at once, in number order.
  assert.ok(!read(dir, 'docs/execution/1MM-EXE-MOD-07-DISCOVERY.md').includes('From P-0400'));
  assert.match(
    read(dir, 'docs/1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md'),
    /TRX-111[^\n]*\n\| TRX-112/,
  );
  assert.deepEqual((await checkIn(dir))(), []);
  assert.ok((await checkIn(dir))({ sweep: true }).some((p) => p.includes('stamps every next row')));
  commit(dir, 'P-0400 merged');
  // A second pull request with the lower entry number, merged later (in the same second, too):
  // merge order, not name or clock, decides.
  writeFileSync(
    join(dir, 'docs/log/rows/plans/MOD-07/P-0399.md'),
    'version: next\n---\n| next | 12 Dec 2026 | From P-0399 |\n',
  );
  commit(dir, 'P-0399 merged');

  assert.match(run(dir, 'stamp'), /P-0400\.md: v1\.3.*P-0399\.md: v1\.4/s);
  const plan = read(dir, 'docs/execution/1MM-EXE-MOD-07-DISCOVERY.md');
  assert.match(
    plan,
    /\| v1\.1 +\| 1 Dec 2026 +\| Second \|\n\| v1\.3 \| 12 Dec 2026 \| From P-0400 \|\n\| v1\.4 \| 12 Dec 2026 \| From P-0399 \|/,
  );
  assert.match(plan, /\*\*Status\*\* +\| Approved baseline · v1\.4 · /);
  assert.equal(
    read(dir, 'docs/log/rows/plans/MOD-07/P-0399.md'),
    'seq: 5\nversion: v1.4\n---\n| v1.4 | 12 Dec 2026 | From P-0399 |\n',
  );
  // LOG-03's change log is newest first: the stamped row goes on top, numbered after v1.2.
  assert.match(
    read(dir, 'docs/1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md'),
    /\| ------- \| ----------- \| ------ \|\n\| v1\.3 \| 12 Dec 2026 \| TRX-112 added \|\n\| v1\.2 /,
  );
  assert.deepEqual((await checkIn(dir))({ sweep: true }), []);
  assert.equal(run(dir, 'stamp').split('\n')[0], 'no next rows');
});

test('split refuses what is not an entry name; markers out of layout are reported', async () => {
  const dir = repo();
  assert.match(fails(dir, 'split', '../x'), /not an entry/);
  run(dir, 'convert');
  const plan = 'docs/execution/1MM-EXE-MOD-07-DISCOVERY.md';
  writeFileSync(join(dir, plan), read(dir, plan).replace('<!-- prettier-ignore-start -->\n', ''));
  assert.ok((await checkIn(dir))().some((p) => p.includes('not in the documented layout')));

  // Two tables claiming one group.
  const other = repo();
  run(other, 'convert');
  const network = 'docs/execution/1MM-EXE-MOD-17-NETWORK.md';
  writeFileSync(
    join(other, network),
    read(other, network).replace('rows:start plans/MOD-17', 'rows:start plans/MOD-07'),
  );
  const problems = (await checkIn(other))();
  assert.ok(problems.some((p) => p.includes('the group plans/MOD-07 is generated twice')));
  assert.ok(problems.some((p) => p.includes('plans/MOD-17: no table is generated from it')));
});

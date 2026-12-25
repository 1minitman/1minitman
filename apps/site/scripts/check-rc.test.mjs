import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  candidatePassed,
  packageCounts,
  recordName,
  renderRecord,
  STEPS,
  uncoveredCount,
} from '../../../scripts/check-rc.mjs';

// `pnpm check:rc` (scripts/check-rc.mjs; P-0990, TRX-765), tested here because this workspace has
// the test runner: the counts it reads from turbo's output, the contract freeze's uncovered
// count, the record's file name and its text.

test('it runs the steps of pnpm check, in order', () => {
  assert.deepEqual(STEPS, ['format:check', 'lint', 'check:repo', 'typecheck', 'test']);
});

test("reads each package's counts from bun, vitest and node output", () => {
  const output = [
    '@1minitman/db:test:  1662 pass',
    '@1minitman/db:test:  0 fail',
    '@1minitman/api:test:  4836 pass',
    '@1minitman/api:test:  2 fail',
    '@1minitman/admin:test:       Tests  752 passed (752)',
    '@1minitman/mobile:test:       Tests  3 failed | 400 passed (403)',
    '@1minitman/site:test: # pass 120',
    '@1minitman/site:test: # fail 0',
    'unrelated: 9 pass',
  ].join('\n');
  assert.deepEqual(packageCounts(output), {
    '@1minitman/db': { pass: 1662, fail: 0 },
    '@1minitman/api': { pass: 4836, fail: 2 },
    '@1minitman/admin': { pass: 752, fail: 0 },
    '@1minitman/mobile': { pass: 400, fail: 3 },
    '@1minitman/site': { pass: 120, fail: 0 },
  });
});

test('counts the untested operations the freeze still lists', () => {
  assert.equal(uncoveredCount('export const UNCOVERED_OPERATIONS: readonly string[] = [];'), 0);
  assert.equal(
    uncoveredCount(
      'export const UNCOVERED_OPERATIONS: readonly string[] = [\n  \'GET /a\',\n  "POST /b",\n];',
    ),
    2,
  );
  assert.equal(uncoveredCount('nothing here'), null);
});

test('names the record by tag, else the commit, as one safe path segment', () => {
  const commit = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(recordName('v1.0.0-rc.1', commit), 'v1.0.0-rc.1.md');
  assert.equal(recordName(null, commit), '0123456789ab.md');
  assert.equal(recordName('release/rc 1', commit), 'release-rc-1.md');
  assert.equal(recordName('../../etc', commit), '-..-etc.md'.replace(/^\.+/, ''));
  assert.ok(!recordName('../../etc', commit).includes('/'));
});

test('the record says what ran and how it went', () => {
  const text = renderRecord({
    commit: '0123456789abcdef0123456789abcdef01234567',
    tag: 'v1.0.0-rc.1',
    at: '2026-12-25T09:00:00.000Z',
    passed: false,
    steps: [
      { name: 'format:check', exit: 0, seconds: 30 },
      { name: 'test', exit: 1, seconds: 900 },
    ],
    packages: { '@1minitman/db': { pass: 10, fail: 0 }, '@1minitman/api': { pass: 9, fail: 1 } },
    server: {
      facts: { version: '16.4', extensions: { postgis: '3.4.2', citext: '1.6' } },
      problems: [],
    },
    uncovered: 0,
  });
  assert.match(text, /# Release candidate v1\.0\.0-rc\.1/);
  assert.match(text, /- Result: \*\*FAIL\*\*/);
  assert.match(text, /\| `test` \| FAIL \| 900 \|/);
  assert.match(text, /\| `@1minitman\/api` \| 9 \| 1 \|/);
  assert.match(text, /PostgreSQL 16\.4; postgis 3\.4\.2, citext 1\.6\. As the schema needs\./);
  assert.match(text, /0 built operations untested/);
  assert.match(
    renderRecord({
      commit: 'abc',
      tag: null,
      at: 'x',
      passed: true,
      steps: [],
      packages: {},
      server: null,
      uncovered: null,
    }),
    /Not read/,
  );
});

test('the candidate passes only when every step, the server and the freeze do', () => {
  const good = {
    steps: [
      { name: 'lint', exit: 0 },
      { name: 'test', exit: 0 },
    ],
    server: { facts: {}, problems: [] },
    uncovered: 0,
  };
  assert.equal(candidatePassed(good), true);
  assert.equal(
    candidatePassed({
      ...good,
      steps: [
        { name: 'lint', exit: 0 },
        { name: 'test', exit: 1 },
      ],
    }),
    false,
  );
  assert.equal(candidatePassed({ ...good, server: null }), false);
  assert.equal(
    candidatePassed({ ...good, server: { facts: {}, problems: ['role app_api can log in'] } }),
    false,
  );
  assert.equal(candidatePassed({ ...good, uncovered: 1 }), false);
  assert.equal(candidatePassed({ ...good, uncovered: null }), false);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN, MARKER, problemsOf } from './check-release-bundle.mjs';

// The verdicts of the release-bundle check (P-0667). The exports themselves are run by the
// script, not here.

const file = (text) => ({ path: 'bundle.js', text });

test('a release bundle without the hand-off passes', () => {
  assert.deepEqual(problemsOf([file('var a=1;'), file('router.push("/specs")')], 'release'), []);
});

test('a release bundle with any hand-off string fails, naming the file and the string', () => {
  for (const text of FORBIDDEN) {
    // The marker itself contains "dev-session", so it is reported under both.
    const problems = problemsOf([file(`x="${text}"`)], 'release');
    assert.ok(problems.includes(`bundle.js contains "${text}"`), problems.join('; '));
  }
});

test('an export with no JavaScript fails either way', () => {
  assert.deepEqual(problemsOf([], 'release'), ['the export has no JavaScript bundle']);
  assert.deepEqual(problemsOf([], 'dev'), ['the export has no JavaScript bundle']);
});

test('the development control needs the marker', () => {
  assert.deepEqual(problemsOf([file(`m="${MARKER}"`)], 'dev'), []);
  assert.equal(problemsOf([file('nothing')], 'dev').length, 1);
});

test('the marker is the one the hand-off module carries', () => {
  const source = readFileSync(
    resolve(fileURLToPath(import.meta.url), '../../src/dev/session-handoff.ts'),
    'utf8',
  );
  assert.ok(source.includes(`DEV_SESSION_MARKER = '${MARKER}'`));
});

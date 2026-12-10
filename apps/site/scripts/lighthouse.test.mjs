import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The budgets of 1MM-STD-01 §4.2, held in lighthouserc.json. A change to either side without
// the other fails here, so a budget cannot be loosened by an edit to one file alone.
const { ci } = JSON.parse(readFileSync(new URL('../lighthouserc.json', import.meta.url), 'utf8'));
const { assertions } = ci.assert;

test('every category must score 95 or more, as an error', () => {
  for (const category of ['performance', 'accessibility', 'best-practices', 'seo']) {
    assert.deepEqual(assertions[`categories:${category}`], ['error', { minScore: 0.95 }], category);
  }
});

test('LCP is at most 2.5 s and CLS at most 0.1, as errors', () => {
  assert.deepEqual(assertions['largest-contentful-paint'], ['error', { maxNumericValue: 2500 }]);
  assert.deepEqual(assertions['cumulative-layout-shift'], ['error', { maxNumericValue: 0.1 }]);
});

test('the result is the median of three runs of the default, throttled mobile profile', () => {
  assert.equal(ci.assert.aggregationMethod, 'median');
  assert.equal(ci.collect.numberOfRuns, 3);
  // No preset and no form factor: Lighthouse's default is a throttled mid-range phone.
  assert.deepEqual(Object.keys(ci.collect.settings), ['chromeFlags']);
});

test('the home page of every locale is measured, from the server that sends the real headers', () => {
  assert.deepEqual(
    ci.collect.url.map((url) => new URL(url).pathname),
    ['/', '/pcm/', '/fr/'],
  );
  assert.equal(ci.collect.startServerCommand, 'node e2e/serve.mjs');
});

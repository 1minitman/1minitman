// Unit tests of the website's token check: what it refuses and what it lets through.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problemsOf } from './check-raw-colours.mjs';

const kinds = (source) => problemsOf(source).map(({ kind, match }) => `${kind}:${match}`);

test('a raw colour is refused, a fragment link and an entity are not', () => {
  assert.deepEqual(kinds('color: #ff0000;'), ['colour:#ff0000']);
  assert.deepEqual(kinds('background: rgb(0 0 0 / 50%)'), ['colour:rgb(']);
  assert.deepEqual(kinds('<a href="#main">Skip</a> &#8217; var(--bg)'), []);
});

test('an arbitrary font size, line height, letter spacing or radius in a class is refused', () => {
  assert.deepEqual(kinds('<p class="mt-4 text-[14px] text-fg-2">'), ['type:text-[14px]']);
  assert.deepEqual(kinds('<h1 class="leading-[44px] tracking-[-0.04em] md:text-[64px]">'), [
    'type:leading-[44px]',
    'type:tracking-[-0.04em]',
    'type:text-[64px]',
  ]);
  assert.deepEqual(kinds('<div class="rounded-[3px]">'), ['type:rounded-[3px]']);
  assert.deepEqual(kinds('<div class="rounded-t-[3px] rounded-tl-[2px]">'), [
    'type:rounded-t-[3px]',
    'type:rounded-tl-[2px]',
  ]);
});

test('token classes and other bracket or variable syntax pass', () => {
  const allowed = [
    '<h1 class="text-h1 md:text-display text-fg-2 rounded-sm rounded-t-md font-extrabold">',
    '<div class="mx-auto max-w-(--container-page) grid-cols-[1fr_auto]">',
    '<div class="context-[x] pretext-[x]">',
  ];
  for (const line of allowed) assert.deepEqual(kinds(line), [], line);
});

test('each problem carries its line number', () => {
  assert.deepEqual(problemsOf('ok\n<p class="text-[12px]">'), [
    { line: 2, kind: 'type', match: 'text-[12px]' },
  ]);
});

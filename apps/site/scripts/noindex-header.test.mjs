import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rulesFor, withNoindex } from '../../../scripts/add-noindex-header.mjs';
import { expectedFor, parseHeaders } from './check-deployed-headers.mjs';

// The deploy workflow's noindex step (scripts/add-noindex-header.mjs), tested here because this
// workspace has the test runner and the website's _headers is the file the step once broke.
const built = `# Generated at build time.
/*
  Content-Security-Policy: default-src 'self'
  X-Frame-Options: DENY
/_astro/*
  Cache-Control: public, max-age=31536000, immutable
`;

test('with a /* rule, noindex joins it and no second /* rule is written', () => {
  const out = withNoindex(built);
  assert.equal(rulesFor(out, '/*'), 1);
  assert.equal(out, built.replace('/*\n', '/*\n  X-Robots-Tag: noindex\n'));
  const headers = expectedFor(parseHeaders(out), '/');
  assert.equal(headers.get('x-robots-tag'), 'noindex');
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.equal(headers.get('content-security-policy'), "default-src 'self'");
});

test('without a /* rule, one is added; an empty or missing file gets just that rule', () => {
  assert.equal(withNoindex(''), '/*\n  X-Robots-Tag: noindex\n');
  const other = '/assets/*\n  Cache-Control: public';
  assert.equal(withNoindex(other), `${other}\n/*\n  X-Robots-Tag: noindex\n`);
  assert.equal(rulesFor(withNoindex(other), '/*'), 1);
});

test('running it twice changes nothing more', () => {
  assert.equal(withNoindex(withNoindex(built)), withNoindex(built));
  assert.equal(withNoindex(withNoindex('')), withNoindex(''));
});

test('the old way, a second /* block, is what the count catches', () => {
  assert.equal(rulesFor(`${built}\n/*\n  X-Robots-Tag: noindex\n`, '/*'), 2);
});

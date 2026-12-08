// The site's stylesheet holds one type style by hand, `text-display` (GAP-MOD00-62). This test
// keeps it equal to the token it copies, so the two cannot drift apart.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { typography } from '@1minitman/tokens';

const css = readFileSync(new URL('./global.css', import.meta.url), 'utf8');
const block = css.slice(css.indexOf('@utility text-display'));
const [base, web] = block.slice(0, block.indexOf('\n}\n')).split('@variant md');
const value = (text, property) => text.match(new RegExp(`${property}:\\s*([^;]+);`))?.[1];

test('text-display carries the values of typography.display', () => {
  const { fontSize, lineHeight, letterSpacing, fontWeight } = typography.display;
  assert.equal(value(base, 'font-size'), fontSize);
  assert.equal(value(base, 'line-height'), lineHeight);
  assert.equal(value(base, 'letter-spacing'), letterSpacing);
  assert.equal(value(base, 'font-weight'), String(fontWeight));
});

test('from the md width it carries the web size the token describes', () => {
  const tokens = JSON.parse(
    readFileSync(new URL('../../../../packages/tokens/tokens.json', import.meta.url), 'utf8'),
  );
  const [, size, line] = tokens.typography.display.$description.match(/Web: (\d+)\/(\d+)/);
  assert.equal(value(web, 'font-size'), `${size}px`);
  assert.equal(value(web, 'line-height'), `${line}px`);
});

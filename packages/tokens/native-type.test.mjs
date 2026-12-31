// P-1327 (GAP-STD04-01): the NativeWind preset carries every type style as one class, so native
// code never writes a line height or letter spacing by hand.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const tokens = JSON.parse(readFileSync(new URL('./tokens.json', import.meta.url), 'utf8'));
// The test does not rely on an earlier build of this package: it builds, then reads the preset.
execFileSync(process.execPath, ['build.mjs'], { cwd: root, stdio: 'ignore' });
const preset = createRequire(import.meta.url)('./dist/tailwind-preset.cjs');
const styles = Object.keys(tokens.typography).filter(
  (key) => !key.startsWith('$') && key !== 'scale',
);

test('every type style is a font size with its line height and letter spacing in px', () => {
  assert.deepEqual(styles, [
    'display',
    'h1',
    'h2',
    'h3',
    'title',
    'body',
    'body-sm',
    'caption',
    'label',
  ]);
  for (const key of styles) {
    const t = tokens.typography[key].$value;
    const [size, extra] = preset.theme.fontSize[key];
    assert.equal(size, t.fontSize, key);
    assert.equal(extra.lineHeight, t.lineHeight, key);
    const em = Number.parseFloat(t.letterSpacing);
    assert.equal(
      extra.letterSpacing,
      `${Math.round(em * Number.parseFloat(t.fontSize) * 100) / 100}px`,
      key,
    );
  }
});

test('the values the native type scale used before P-1327, now from the tokens', () => {
  const type = preset.theme.fontSize;
  assert.deepEqual(type.display, ['40px', { lineHeight: '44px', letterSpacing: '-1.6px' }]);
  assert.deepEqual(type.h1, ['32px', { lineHeight: '38px', letterSpacing: '-0.96px' }]);
  assert.deepEqual(type.label, ['12px', { lineHeight: '16px', letterSpacing: '1.44px' }]);
  assert.deepEqual(type.body, ['16px', { lineHeight: '24px', letterSpacing: '0px' }]);
  // The plain sizes stay for inputs, which take no line height.
  assert.equal(type['16'], '16px');
});

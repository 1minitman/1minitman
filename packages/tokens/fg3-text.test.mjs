// P-1199 (TRX-973): the fg-3 text check. The matcher, the list and the repository as it is.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ALLOWED, BACKGROUND, fg3Problems, fg3TextUses, scanFg3 } from './fg3-text.mjs';

const tokens = JSON.parse(readFileSync(new URL('./tokens.json', import.meta.url), 'utf8'));
const repo = fileURLToPath(new URL('../..', import.meta.url));

const resolve = (value) => {
  const ref = /^\{(.+)\}$/.exec(value);
  if (!ref) return value;
  const node = ref[1].split('.').reduce((at, key) => at[key], tokens);
  return resolve(node.$value);
};
const luminance = (hex) => {
  const channel = (i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
};
const contrast = (a, b) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};
const light = (name) => resolve(tokens.theme.light[name].$value);

test('the premise: light fg-3 passes 4.5:1 on bg and not on surface or sunken', () => {
  // When the owner changes the token so it passes everywhere, this fails: the check and its
  // list can then be removed.
  assert.ok(contrast(light('fg-3'), light('bg')) >= 4.5);
  assert.ok(contrast(light('fg-3'), light('surface')) < 4.5);
  assert.ok(contrast(light('fg-3'), light('sunken')) < 4.5);
});

test('finds text uses of fg-3: classes with variants, the token by name, the CSS variable', () => {
  const source = [
    '<p className="text-caption text-fg-3">',
    "const bare = 'outline-none placeholder:text-fg-3';",
    '<span className="md:hover:text-fg-3" />',
    '<text className="fill-fg-3" />',
    "const colour = useThemeColor('fg-3');",
    'style="color:${light["fg-3"]}"',
    'color: var(--fg-3);',
  ].join('\n');
  assert.deepEqual(
    fg3TextUses(source).map((use) => [use.line, use.match]),
    [
      [1, 'text-fg-3'],
      [2, 'placeholder:text-fg-3'],
      [3, 'md:hover:text-fg-3'],
      [4, 'fill-fg-3'],
      [5, "'fg-3'"],
      [6, '"fg-3"'],
      [7, '--fg-3'],
    ],
  );
});

test('ignores fills and borders, other tokens and comments', () => {
  const source = [
    "<div className={blur ? 'bg-fg-3 blur-sm' : 'bg-fg-3'} />",
    '<div className="border-fg-3 ring-fg-3 outline-fg-3" />',
    '<p className="text-fg-2 text-fg-30 my-text-fg-3x" />',
    '// placeholders in fg-3 on bg',
    ' * its placeholder in `fg-3` (4.5:1 or more on `bg`)',
    '{/* text-fg-3 here once */}',
  ].join('\n');
  assert.deepEqual(fg3TextUses(source), []);
});

test('the list: an unlisted use, a changed count and a stale entry each fail', () => {
  const use = (line) => ({ line, match: 'text-fg-3' });
  const allowed = {
    'a.tsx': { uses: 1, on: 'bg', why: 'x' },
    'gone.tsx': { uses: 1, on: 'bg', why: 'x' },
  };
  const problems = fg3Problems({ 'a.tsx': [use(3), use(9)], 'new.tsx': [use(4)] }, allowed);
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^a\.tsx: 2 fg-3 text uses, the list says 1/);
  assert.match(problems[1], /^new\.tsx:4 text-fg-3: fg-3 text not on the list/);
  assert.match(problems[2], /^gone\.tsx: listed in ALLOWED but has no fg-3 text use now/);
  assert.deepEqual(fg3Problems({ 'a.tsx': [use(3)] }, { 'a.tsx': allowed['a.tsx'] }), []);
});

test('every listed use names a checked background and a reason', () => {
  for (const [file, entry] of Object.entries(ALLOWED)) {
    assert.ok(Number.isInteger(entry.uses) && entry.uses > 0, file);
    assert.ok(entry.on in BACKGROUND, `${file}: unknown background ${entry.on}`);
    assert.ok(entry.why.length > 0, file);
  }
});

test('the repository agrees with the list', () => {
  assert.deepEqual(fg3Problems(scanFg3(repo)), []);
});

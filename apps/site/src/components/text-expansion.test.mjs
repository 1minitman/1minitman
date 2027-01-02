// P-1175 (P-1081 S-8, S-9, S-10; 1MM-STD-17 §10.1): the site shell's header, language menu and
// buttons size to their text, so French and Naijá labels (35% longer, short ones up to twice as
// long) wrap instead of being clipped. Each element's class list is read from its source: no
// fixed width or height on a box that holds text, a minimum height for the tap target instead.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The classes on the element whose opening tag contains `marker` (`class` or `class:list`). */
function classesOf(file, marker) {
  const text = source(file);
  const at = text.indexOf(marker);
  assert.ok(at >= 0, `${marker} in ${file}`);
  const start = text.lastIndexOf('<', at);
  const end = text.indexOf('>\n', at);
  const tag = text.slice(start, end);
  const found = [...tag.matchAll(/class="([^"]*)"|'([^']*)'/g)].flatMap((m) =>
    (m[1] ?? m[2]).split(/\s+/),
  );
  assert.ok(found.length > 0, `classes on ${marker} in ${file}`);
  return found.filter(Boolean);
}

/** A fixed width or height (`h-11`, `w-50`, `md:h-[72px]`), as opposed to `min-h-*` or `w-full`. */
const FIXED = /^(?:[a-z0-9]+:)*(?:h|w|size)-(?:\d+(?:\.\d+)?|\[[^\]]+\])$/;
const fixed = (classes) => classes.filter((name) => FIXED.test(name));

const TEXT_BOXES = [
  ['Header.astro', 'mx-auto flex', 'the header row'],
  ['Header.astro', 'data-testid="header.theme"', 'the theme toggle'],
  ['Header.astro', 'data-testid="header.cta.getApp"', 'the Get the app button'],
  ['LanguageSwitcher.astro', 'data-testid={`${place}.language.button`}', 'the language button'],
  ['LanguageSwitcher.astro', 'data-testid={`${place}.language.menu`}', 'the language menu'],
  ['LanguageSwitcher.astro', 'data-locale-link={item.code}', 'a language in the menu'],
  ['../pages/404.astro', 'data-testid="notFound.home"', 'the 404 home button'],
  ['OfflinePage.astro', 'data-testid="offline.retry"', 'the offline retry button'],
  ['LanguageSuggestion.astro', 'data-suggestion-dismiss', 'the suggestion dismiss button'],
  [
    'DeleteAccountPage.astro',
    'data-testid="deleteAccount.submit"',
    'the delete-account send button',
  ],
];

test('no shell box that holds text has a fixed width or height (STD-17 §10.1 rule 2)', () => {
  for (const [file, marker, name] of TEXT_BOXES) {
    assert.deepEqual(fixed(classesOf(file, marker)), [], `${name} has no fixed size`);
  }
});

test('the fixed-size check catches the classes the shell used before', () => {
  assert.deepEqual(fixed(['flex', 'h-16', 'md:h-[72px]', 'w-50', 'h-11', 'size-11']), [
    'h-16',
    'md:h-[72px]',
    'w-50',
    'h-11',
    'size-11',
  ]);
  assert.deepEqual(
    fixed(['min-h-11', 'min-w-50', 'w-full', 'md:w-auto', 'w-max', 'max-w-[1px]']),
    [],
  );
});

test('buttons and toggles keep their tap height as a minimum and may grow to two lines', () => {
  const minimum = {
    'data-testid="header.theme"': 'min-h-11',
    'data-testid="header.cta.getApp"': 'min-h-12',
    'data-testid={`${place}.language.button`}': 'min-h-11',
    'data-locale-link={item.code}': 'min-h-11',
    'data-testid="notFound.home"': 'min-h-12',
    'data-testid="offline.retry"': 'min-h-12',
    'data-suggestion-dismiss': 'min-h-11',
  };
  for (const [file, marker, name] of TEXT_BOXES) {
    if (!(marker in minimum)) continue;
    const classes = classesOf(file, marker);
    assert.ok(classes.includes(minimum[marker]), `${name}: ${minimum[marker]}`);
    assert.ok(!classes.includes('whitespace-nowrap') && !classes.includes('truncate'), name);
  }
});

test('the header row wraps instead of clipping, and the menu grows with the longest name', () => {
  const row = classesOf('Header.astro', 'mx-auto flex');
  for (const name of ['flex-wrap', 'min-h-16', 'md:min-h-[72px]'])
    assert.ok(row.includes(name), name);
  assert.ok(classesOf('Header.astro', 'ml-auto flex').includes('flex-wrap'));

  const menu = classesOf('LanguageSwitcher.astro', 'data-testid={`${place}.language.menu`}');
  // Sized to its content ("Naijá (English)", a longer French native name), at least the board's
  // 200 px, never wider than the screen; it opens just past the button however tall that grows.
  for (const name of ['w-max', 'min-w-50', 'max-w-[calc(100vw-2rem)]', 'top-full', 'bottom-full']) {
    assert.ok(menu.includes(name), name);
  }
  assert.ok(!menu.includes('top-13') && !menu.includes('bottom-13'));
});

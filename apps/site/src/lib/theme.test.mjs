// W05 theme toggle: the order of the cycle, reading the current setting, and keeping a choice
// when storage works, is missing or throws.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyTheme, currentTheme, nextTheme, THEME_KEY } from './theme.ts';

/** The two DOM calls the module uses, on a plain object. */
const element = (theme) => {
  const attributes = new Map(theme ? [['data-theme', theme]] : []);
  return {
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
  };
};

const memoryStorage = () => {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
};

test('one press moves System → Light → Dark → System', () => {
  assert.equal(nextTheme('system'), 'light');
  assert.equal(nextTheme('light'), 'dark');
  assert.equal(nextTheme('dark'), 'system');
});

test('the current setting is read from data-theme; anything else is System', () => {
  assert.equal(currentTheme(element('light')), 'light');
  assert.equal(currentTheme(element('dark')), 'dark');
  assert.equal(currentTheme(element()), 'system');
  assert.equal(currentTheme(element('sepia')), 'system');
});

test('Light and Dark are applied and stored; System clears both', () => {
  const root = element();
  const storage = memoryStorage();
  applyTheme(root, 'dark', storage);
  assert.equal(root.getAttribute('data-theme'), 'dark');
  assert.equal(storage.getItem(THEME_KEY), 'dark');
  applyTheme(root, 'light', storage);
  assert.equal(root.getAttribute('data-theme'), 'light');
  assert.equal(storage.getItem(THEME_KEY), 'light');
  applyTheme(root, 'system', storage);
  assert.equal(root.getAttribute('data-theme'), null);
  assert.equal(storage.values.has(THEME_KEY), false);
});

test('with no storage, or storage that throws, the theme still applies', () => {
  const root = element();
  applyTheme(root, 'dark', undefined);
  assert.equal(root.getAttribute('data-theme'), 'dark');

  const refusing = {
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  assert.doesNotThrow(() => applyTheme(root, 'light', refusing));
  assert.equal(root.getAttribute('data-theme'), 'light');
  assert.doesNotThrow(() => applyTheme(root, 'system', refusing));
  assert.equal(root.getAttribute('data-theme'), null);
});

test('the key is the one the inline head script reads', async () => {
  const { readFile } = await import('node:fs/promises');
  const script = await readFile(new URL('../inline/theme-init.js', import.meta.url), 'utf8');
  assert.match(script, new RegExp(`getItem\\('${THEME_KEY}'\\)`));
});

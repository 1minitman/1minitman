// W04 language switcher (MOD-02-WEB-01b): the links offered, the config's names and switches,
// the stored choice, the first-visit suggestion and the anchor carried over.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BUILT_LOCALES,
  BUILT_NATIVE_NAMES,
  isBuiltLocale,
  isOffered,
  LOCALE_COOKIE,
  localeCookie,
  nativeName,
  pathIn,
  storedLocale,
  suggestion,
  switcherItems,
  withAnchor,
} from './language.ts';

const ALL = ['en', 'pcm', 'fr'];

test('the built locales and their names, each in its own language', () => {
  assert.deepEqual(BUILT_LOCALES, ['en', 'pcm', 'fr']);
  assert.deepEqual(BUILT_NATIVE_NAMES, { en: 'English', pcm: 'Naijá', fr: 'Français' });
  assert.equal(isBuiltLocale('pcm'), true);
  assert.equal(isBuiltLocale('de'), false);
  assert.equal(isBuiltLocale(undefined), false);
});

test('addresses: English at the root, the others under their prefix', () => {
  assert.equal(pathIn('en', '/'), '/');
  assert.equal(pathIn('fr', '/'), '/fr/');
  assert.equal(pathIn('pcm', '/how-it-works'), '/pcm/how-it-works');
});

test('one link per locale to the same page; the current one marked', () => {
  assert.deepEqual(switcherItems('fr', '/offline', ALL), [
    { code: 'en', href: '/offline', translated: true, current: false },
    { code: 'pcm', href: '/pcm/offline', translated: true, current: false },
    { code: 'fr', href: '/fr/offline', translated: true, current: true },
  ]);
});

test('a page in English only links the others to the English page, marked untranslated', () => {
  assert.deepEqual(switcherItems('en', '/404', ['en']), [
    { code: 'en', href: '/404', translated: true, current: true },
    { code: 'pcm', href: '/404', translated: false, current: false },
    { code: 'fr', href: '/404', translated: false, current: false },
  ]);
});

test('P-1084: a locale this build does not make has no link, on any page', () => {
  assert.deepEqual(switcherItems('pcm', '/', ['en', 'pcm'], ['en', 'pcm']), [
    { code: 'en', href: '/', translated: true, current: false },
    { code: 'pcm', href: '/pcm/', translated: true, current: true },
  ]);
  assert.deepEqual(switcherItems('en', '/404', ['en'], ['en', 'pcm']), [
    { code: 'en', href: '/404', translated: true, current: true },
    { code: 'pcm', href: '/404', translated: false, current: false },
  ]);
});

test('the config hides disabled languages, never the page’s own, and keeps unlisted ones', () => {
  const locales = [
    { code: 'en', native_name: 'English', enabled: true },
    { code: 'fr', native_name: 'Français', enabled: false },
  ];
  assert.equal(isOffered('fr', 'en', locales), false);
  assert.equal(isOffered('fr', 'fr', locales), true);
  assert.equal(isOffered('en', 'fr', locales), true);
  assert.equal(isOffered('pcm', 'en', locales), true);
  assert.equal(isOffered('pcm', 'en', []), true);
});

test('names: the config’s when set, else the built one', () => {
  assert.equal(nativeName('pcm', [{ code: 'pcm', native_name: 'Naija', enabled: true }]), 'Naija');
  assert.equal(nativeName('pcm', [{ code: 'pcm', native_name: '  ', enabled: true }]), 'Naijá');
  assert.equal(
    nativeName('fr', [{ code: 'pcm', native_name: 'Naija', enabled: true }]),
    'Français',
  );
  assert.equal(nativeName('en', []), 'English');
});

test('the stored choice: read from the cookies, a built locale only', () => {
  assert.equal(LOCALE_COOKIE, 'mm_locale');
  assert.equal(storedLocale('a=1; mm_locale=fr; b=2'), 'fr');
  assert.equal(storedLocale('mm_locale=pcm'), 'pcm');
  assert.equal(storedLocale('mm_locale=de'), null);
  assert.equal(storedLocale('xmm_locale=fr'), null);
  assert.equal(storedLocale(''), null);
  assert.equal(storedLocale('mm_locale=%66r'), 'fr');
});

test('the cookie keeps the choice a year on the whole site; Secure over https', () => {
  assert.equal(
    localeCookie('fr', true),
    'mm_locale=fr; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
  );
  assert.equal(localeCookie('en', false), 'mm_locale=en; Path=/; Max-Age=31536000; SameSite=Lax');
});

test('suggestion: only on English pages, only on a first visit, in browser order', () => {
  const ask = (fields) =>
    suggestion({ current: 'en', stored: null, preferred: [], locales: [], ...fields });
  assert.equal(ask({ preferred: ['fr-FR', 'en'] }), 'fr');
  assert.equal(ask({ preferred: ['pcm'] }), 'pcm');
  assert.equal(ask({ preferred: ['de', 'FR'] }), 'fr');
  // English first: no suggestion, whatever follows.
  assert.equal(ask({ preferred: ['en-NG', 'fr'] }), null);
  assert.equal(ask({ preferred: ['de'] }), null);
  assert.equal(ask({ preferred: [] }), null);
  // A choice is stored (including "No, thanks", stored as English): never again.
  assert.equal(ask({ preferred: ['fr'], stored: 'en' }), null);
  // On a page already in another language: nothing.
  assert.equal(ask({ preferred: ['fr'], current: 'pcm' }), null);
  // A disabled language is skipped for the next one.
  const locales = [{ code: 'fr', native_name: 'Français', enabled: false }];
  assert.equal(ask({ preferred: ['fr', 'pcm'], locales }), 'pcm');
  assert.equal(ask({ preferred: ['fr'], locales }), null);
});

test('switching keeps the section the visitor is reading', () => {
  assert.equal(withAnchor('/fr/how-it-works', '#safety'), '/fr/how-it-works#safety');
  assert.equal(withAnchor('/fr/how-it-works#old', '#safety'), '/fr/how-it-works#safety');
  assert.equal(withAnchor('/fr/', ''), '/fr/');
  assert.equal(withAnchor('/fr/', '#'), '/fr/');
});

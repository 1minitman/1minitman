// P-1478 (TRX-1253; GAP-MOD16-72): the delete-account page, read from its source. Every word comes
// from the catalogue and waits on GAP-MOD16-70; the page states that the requester's identity is
// confirmed before anything is deleted; the form opts into the W06 maintenance pause as `contact`;
// and the footer links to the page without the offline page listing it as saved.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FOOTER_LINKS } from '../lib/navigation.ts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const i18n = '../../../../packages/i18n/src/';
const en = JSON.parse(read(`${i18n}locales/en/site.json`));
const register = read(`${i18n}placeholder-copy.ts`);
const page = read('./DeleteAccountPage.astro');
const keys = Object.keys(en).filter((key) => key.startsWith('site.deleteAccount.'));

test('28 site.deleteAccount keys, each used by the page and registered under GAP-MOD16-70', () => {
  assert.equal(keys.length, 28);
  for (const key of keys) {
    assert.ok(page.includes(`t('${key}')`), `${key} is used`);
    assert.ok(register.includes(`'${key}': 'GAP-MOD16-70',`), `${key} is registered`);
    assert.ok(!page.includes(en[key]), `no literal "${en[key]}" in the page`);
  }
});

test('the page names the app and its developer, the in-app steps, the store plan and the identity check', () => {
  assert.match(en['site.deleteAccount.intro'], /1minitman/);
  assert.match(en['site.deleteAccount.intro'], /1MINITMAN DATING SERVICES/);
  assert.match(en['site.deleteAccount.appStep2'], /Settings, then Delete account/);
  assert.match(en['site.deleteAccount.subscription'], /App Store or Google Play/);
  // Coordinator (2 Jan 2027): stated plainly, not in the form's small print.
  assert.match(
    en['site.deleteAccount.identity'],
    /^Before we delete anything, we confirm that you own the account\./,
  );
  assert.ok(page.includes('data-testid="deleteAccount.identity"'));
});

test('the form is the contact form, hidden until its script runs, with a honeypot and no CAPTCHA', () => {
  assert.match(page, /data-form=\{DELETION_FORM\}/);
  assert.match(page, /<form\s+hidden/);
  assert.match(page, /form\.hidden = false/);
  assert.match(page, /name="website" tabindex="-1"/);
  assert.doesNotMatch(page, /turnstile|captcha|recaptcha/i);
});

test('the footer links to the page, and the offline page does not list it as saved', () => {
  const link = FOOTER_LINKS.find((item) => item.path === '/delete-account');
  assert.deepEqual(link && { ready: link.ready, offline: link.offline }, {
    ready: true,
    offline: false,
  });
  assert.match(read('./OfflinePage.astro'), /link\.ready && link\.offline !== false/);
  // The service worker keeps the legal pages only.
  assert.doesNotMatch(read('../../astro.config.mjs'), /keepPaths: \[[^\]]*delete-account/);
});

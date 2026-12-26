// P-1084 (S-1, S-4): the home page's words and the shell's landmark names come from the
// catalogue, with the English as it was; a locale without its copy (fr, pcm today) shows the
// English, as `translate` falls back. Read from the files, since the catalogue's barrel is for
// the bundler, not for Node.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const locales = new URL('../../../../packages/i18n/src/locales/', import.meta.url);
const json = (path) => JSON.parse(readFileSync(new URL(path, locales), 'utf8'));
const en = json('en/site.json');
const catalogues = { en, pcm: json('pcm.json'), fr: json('fr.json') };
const source = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
/** What `translate(locale, key)` answers. */
const text = (locale, key) => catalogues[locale][key] ?? en[key];

const ALT = 'Two people meeting, drawn in a single ink line';
const COPY = {
  'HomePage.astro': {
    'site.home.title': "1minitman · Meet real people who won't waste your time",
    'site.home.description':
      '1minitman is a dating app for people who are serious: verified members, matched on intentions, and a 1-Minute Intro that respects your time.',
    'site.home.headline': "Meet real people who won't waste your time.",
    'site.home.image1Alt': ALT,
    'site.home.image2Alt': ALT,
  },
  'Header.astro': { 'site.header.homeLabel': '1minitman home', 'site.header.navLabel': 'Main' },
  'Footer.astro': { 'site.footer.navLabel': 'Legal' },
};

test('the home page renders its title, description, headline and image text from the catalogue', () => {
  const page = source('HomePage.astro');
  for (const [key, english] of Object.entries(COPY['HomePage.astro'])) {
    assert.ok(page.includes(`t('${key}')`), `${key} is rendered`);
    assert.ok(!page.includes(english), `no literal "${english}" in the page`);
  }
});

test('the header and footer name their links and landmarks from the catalogue', () => {
  for (const name of ['Header.astro', 'Footer.astro']) {
    const component = source(name);
    for (const [key, english] of Object.entries(COPY[name])) {
      assert.ok(component.includes(`aria-label={t('${key}')}`), `${name}: ${key}`);
      assert.ok(!component.includes(`aria-label="${english}"`), `${name}: no literal "${english}"`);
    }
  }
});

test('the home copy is the English for en, and the English fallback for fr and pcm', () => {
  for (const keys of Object.values(COPY)) {
    for (const [key, english] of Object.entries(keys)) {
      for (const locale of ['en', 'fr', 'pcm'])
        assert.equal(text(locale, key), english, `${locale} ${key}`);
    }
  }
});

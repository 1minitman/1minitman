// W06 (MOD-02-WEB-02): reading the config, keeping the last good copy, picking the one banner,
// pausing forms, dismissals and the help-article limit.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { formattingLocale } from '../../../../packages/i18n/src/format.ts';
import {
  bannerToShow,
  CONFIG_KEY,
  DEFAULT_HELP_LIMIT,
  dismiss,
  dismissedIds,
  DISMISSED_KEY,
  formatUntil,
  formPause,
  helpLimit,
  loadConfig,
  localText,
  readConfig,
  safeLink,
  savedConfig,
} from './site-config.ts';

const siteCatalogue = JSON.parse(
  readFileSync(
    new URL('../../../../packages/i18n/src/locales/en/site.json', import.meta.url),
    'utf8',
  ),
);

const COPY = {
  offline: 'You’re offline. Pages you opened are still here.',
  pausedUntil: 'Forms are paused until {time}. Try again then.',
  paused: 'Forms are paused for now. Try again later.',
  status: 'Status',
  untilTime: '{time} WAT (UTC+1), {day}',
  formatLocale: 'en-NG',
};
const NOW = new Date('2026-12-10T12:00:00Z');

const banner = (fields = {}) => ({
  id: 'b1',
  kind: 'info',
  message: { en: 'Now live in Lagos.', fr: 'Disponible à Lagos.' },
  link_label: { en: 'Request an invite' },
  link_target: '/invite',
  dismissible: true,
  starts_at: null,
  ends_at: null,
  ...fields,
});
const config = ({ maintenance = {}, ...rest } = {}) => ({
  banner: null,
  help_cache_limit: 50,
  app: {},
  locales: [],
  contacts: {},
  ...rest,
  maintenance: {
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
    ...maintenance,
  },
});

const memoryStorage = (initial = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: (key) => void values.delete(key),
  };
};
const throwingStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

const show = (cfg, extra = {}) =>
  bannerToShow({
    config: cfg && readConfig(cfg),
    now: NOW,
    online: true,
    locale: 'en',
    dismissed: [],
    copy: COPY,
    ...extra,
  });

test('reading: the parts the site uses, and null for anything that is not a config', () => {
  const read = readConfig(config({ banner: banner(), help_cache_limit: 80 }));
  assert.deepEqual(Object.keys(read), ['banner', 'maintenance', 'help_cache_limit', 'locales']);
  // W04: the languages, with any entry that is not one dropped; none when the list is missing.
  const withLocales = readConfig(
    config({
      locales: [
        { code: 'fr', native_name: 'Français', enabled: false, extra: 1 },
        { code: 'pcm', native_name: 7, enabled: true },
        'en',
      ],
    }),
  );
  assert.deepEqual(withLocales.locales, [{ code: 'fr', native_name: 'Français', enabled: false }]);
  assert.deepEqual(readConfig({ ...config(), locales: undefined }).locales, []);
  assert.equal(read.help_cache_limit, 80);
  assert.equal(readConfig(config({ help_cache_limit: null })).help_cache_limit, null);
  for (const bad of [
    null,
    'text',
    [],
    {},
    config({ banner: banner({ kind: 'party' }) }),
    config({ banner: banner({ id: 3 }) }),
    config({ banner: banner({ message: { fr: 'sans anglais' } }) }),
    config({ banner: banner({ message: { en: 'x', fr: 2 } }) }),
    config({ banner: banner({ link_label: 'plain' }) }),
    config({ banner: banner({ link_target: 5 }) }),
    config({ banner: banner({ dismissible: 'yes' }) }),
    config({ banner: banner({ starts_at: 'soon' }) }),
    config({ banner: banner({ ends_at: 7 }) }),
    config({ banner: 'none' }),
    config({ maintenance: { enabled: 'on' } }),
    config({ maintenance: { message: 'plain' } }),
    config({ maintenance: { until: 'later' } }),
    config({ maintenance: { status_url: 1 } }),
    config({ maintenance: { exempt_forms: 'safety_report' } }),
    config({ maintenance: { exempt_forms: [1] } }),
  ]) {
    assert.equal(readConfig(bad), null, JSON.stringify(bad));
  }
});

test('loading: a good answer is kept; a failure or a bad answer falls back to the kept copy', async () => {
  const storage = memoryStorage();
  const first = await loadConfig(async () => config({ banner: banner() }), storage);
  assert.equal(first.banner.id, 'b1');
  assert.deepEqual(JSON.parse(storage.values.get(CONFIG_KEY)), first);

  assert.deepEqual(
    await loadConfig(async () => {
      throw new TypeError('offline');
    }, storage),
    first,
  );
  assert.deepEqual(await loadConfig(async () => ({ nope: true }), storage), first);
  // Nothing kept and nothing read: no config.
  assert.equal(await loadConfig(async () => null, memoryStorage()), null);
  // Storage that throws: the fresh answer is still used.
  assert.equal((await loadConfig(async () => config(), throwingStorage)).banner, null);
  assert.equal(await loadConfig(async () => config(), undefined).then(Boolean), true);
  assert.equal(savedConfig(throwingStorage), null);
  assert.equal(savedConfig(memoryStorage({ [CONFIG_KEY]: '{broken' })), null);
  assert.equal(savedConfig(undefined), null);
});

test('text in the page language, else English; links only to this site or https', () => {
  const text = { en: 'Hello', fr: 'Bonjour' };
  assert.equal(localText(text, 'fr'), 'Bonjour');
  assert.equal(localText(text, 'pcm'), 'Hello');
  assert.equal(localText(null, 'fr'), null);
  assert.equal(safeLink('/status'), '/status');
  assert.equal(safeLink('https://status.example.com/'), 'https://status.example.com/');
  for (const bad of [
    null,
    '',
    '//evil.example',
    'javascript:alert(1)',
    'http://x.example',
    'not a url',
  ]) {
    assert.equal(safeLink(bad), null, String(bad));
  }
});

// P-1175 (P-1081 S-7): the time goes through the formatting-locale map in packages/i18n
// (1MM-STD-17 §6: en → en-NG, fr → fr, pcm → en-NG) and the catalogue's pattern; nothing is
// built by hand here.
test('times in WAT, formatted for en, fr and pcm through the packages/i18n locale map', () => {
  const pattern = siteCatalogue['site.banner.until_time'];
  assert.equal(pattern, '{time} WAT (UTC+1), {day}');
  const at = (locale, iso = '2026-11-22T02:00:00Z') =>
    formatUntil(iso, formattingLocale(locale), pattern);
  assert.equal(formattingLocale('en'), 'en-NG');
  assert.equal(formattingLocale('pcm'), 'en-NG');
  assert.equal(formattingLocale('fr'), 'fr');
  assert.equal(at('en'), '03:00 WAT (UTC+1), Sun, 22 Nov 2026');
  assert.equal(at('pcm', '2026-11-22T22:30:00Z'), '23:30 WAT (UTC+1), Sun, 22 Nov 2026');
  assert.match(at('fr'), /^03:00 WAT \(UTC\+1\), dim\. 22 nov\. 2026$/);
  // Each part is exactly what Intl writes for the mapped locale.
  for (const locale of ['en', 'fr', 'pcm']) {
    const day = new Intl.DateTimeFormat(formattingLocale(locale), {
      timeZone: 'Africa/Lagos',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(new Date('2026-11-22T02:00:00Z'));
    assert.ok(at(locale).endsWith(day), `${locale}: ${at(locale)}`);
  }
  // A translated pattern may put the parts in its own order; the code fills it, never builds it.
  assert.equal(
    formatUntil('2026-11-22T02:00:00Z', 'fr', '{day} à {time} (WAT, UTC+1)'),
    'dim. 22 nov. 2026 à 03:00 (WAT, UTC+1)',
  );
});

test('the banner hands the page its pattern and mapped locale; the lib names no zone or locale', () => {
  const banner = readFileSync(new URL('../components/SiteBanner.astro', import.meta.url), 'utf8');
  assert.ok(banner.includes("data-copy-until-time={t('site.banner.until_time')}"));
  assert.ok(banner.includes('data-format-locale={formattingLocale(locale)}'));
  const lib = readFileSync(new URL('./site-config.ts', import.meta.url), 'utf8');
  for (const literal of ["'en-GB'", "'fr-FR'", 'WAT (UTC+1), ${']) {
    assert.ok(!lib.includes(literal), `no ${literal} in site-config.ts`);
  }
});

test('no config, no banner; a stored banner shows in the page language with its link', () => {
  assert.equal(show(null), null);
  assert.equal(show(config()), null);
  assert.deepEqual(show(config({ banner: banner() }), { locale: 'fr' }), {
    id: 'b1',
    kind: 'info',
    role: 'status',
    message: 'Disponible à Lagos.',
    linkLabel: 'Request an invite',
    linkTarget: '/invite',
    dismissible: true,
  });
  const unsafe = show(config({ banner: banner({ link_target: 'javascript:alert(1)' }) }));
  assert.equal(unsafe.linkTarget, null);
});

test('the schedule is checked again in the browser, so a kept copy never outlives its banner', () => {
  assert.equal(show(config({ banner: banner({ starts_at: '2026-12-10T12:00:01Z' }) })), null);
  assert.equal(show(config({ banner: banner({ ends_at: '2026-12-10T12:00:00Z' }) })), null);
  assert.equal(
    show(
      config({
        banner: banner({ starts_at: '2026-12-10T12:00:00Z', ends_at: '2026-12-10T12:00:01Z' }),
      }),
    ).id,
    'b1',
  );
});

test('an incident is an alert, cannot be dismissed, and outranks everything', () => {
  const incident = config({
    banner: banner({ id: 'i1', kind: 'incident', dismissible: true }),
    maintenance: { enabled: true },
  });
  const view = show(incident, { online: false, dismissed: ['i1'] });
  assert.equal(view.kind, 'incident');
  assert.equal(view.role, 'alert');
  assert.equal(view.dismissible, false);
});

test('offline: the offline line, above maintenance and announcements (GAP-MOD02-61 (a))', () => {
  const view = show(config({ banner: banner(), maintenance: { enabled: true } }), {
    online: false,
  });
  assert.deepEqual(view, {
    id: 'offline',
    kind: 'offline',
    role: 'status',
    message: COPY.offline,
    linkLabel: null,
    linkTarget: null,
    dismissible: true,
  });
  // Dismissed: the next banner in line shows.
  assert.equal(
    show(config({ banner: banner() }), { online: false, dismissed: ['offline'] }).id,
    'b1',
  );
  // Offline with nothing kept: still the offline line.
  assert.equal(show(null, { online: false }).kind, 'offline');
});

test('maintenance: its own message, else the paused line with the time, and the status link', () => {
  const on = (maintenance, extra) =>
    show(config({ banner: banner(), maintenance: { enabled: true, ...maintenance } }), extra);
  const withTime = on({ until: '2026-11-22T02:00:00Z', status_url: 'https://status.example.com/' });
  assert.equal(withTime.kind, 'maintenance');
  assert.equal(
    withTime.message,
    'Forms are paused until 03:00 WAT (UTC+1), Sun, 22 Nov 2026. Try again then.',
  );
  assert.equal(withTime.linkLabel, 'Status');
  assert.equal(withTime.linkTarget, 'https://status.example.com/');
  assert.equal(withTime.id, 'maintenance:2026-11-22T02:00:00Z:');

  const own = on({ message: { en: 'Upgrading.', pcm: 'We dey upgrade.' } }, { locale: 'pcm' });
  assert.equal(own.message, 'We dey upgrade.');
  assert.equal(own.linkLabel, null);
  assert.equal(own.id, 'maintenance::Upgrading.');

  assert.equal(on({}).message, COPY.paused);
  assert.equal(on({ status_url: 'javascript:alert(1)' }).linkTarget, null);
  // Dismissed: no info banner underneath while maintenance is on.
  assert.equal(on({}, { dismissed: ['maintenance::'] }), null);
  // A stored maintenance banner carries its own text.
  const stored = show(
    config({ banner: banner({ id: 'm1', kind: 'maintenance' }), maintenance: { enabled: true } }),
  );
  assert.equal(stored.id, 'm1');
  assert.equal(stored.message, 'Now live in Lagos.');
});

test('with maintenance off, a stored maintenance or offer banner shows like any other', () => {
  assert.equal(show(config({ banner: banner({ kind: 'maintenance' }) })).kind, 'maintenance');
  assert.equal(show(config({ banner: banner({ kind: 'offer' }) })).kind, 'offer');
  assert.equal(
    show(config({ banner: banner({ dismissible: false }) }), { dismissed: ['b1'] }).id,
    'b1',
  );
  assert.equal(show(config({ banner: banner() }), { dismissed: ['b1'] }), null);
});

test('forms pause in maintenance with the reason, except the exempt ones (OD-32)', () => {
  const on = readConfig(config({ maintenance: { enabled: true, until: '2026-11-22T02:00:00Z' } }));
  assert.equal(
    formPause(on, 'contact', COPY),
    'Forms are paused until 03:00 WAT (UTC+1), Sun, 22 Nov 2026. Try again then.',
  );
  assert.equal(formPause(on, 'safety_report', COPY), null);
  assert.equal(formPause(readConfig(config()), 'contact', COPY), null);
  assert.equal(formPause(null, 'contact', COPY), null);
  const noTime = readConfig(
    config({ maintenance: { enabled: true, message: { en: 'Upgrading.' } } }),
  );
  assert.equal(formPause(noTime, 'contact', COPY), COPY.paused);
});

test('dismissals last the visit, once per id; storage that fails loses them quietly', () => {
  const storage = memoryStorage();
  assert.deepEqual(dismissedIds(storage), []);
  dismiss(storage, 'b1');
  dismiss(storage, 'b1');
  dismiss(storage, 'offline');
  assert.deepEqual(JSON.parse(storage.values.get(DISMISSED_KEY)), ['b1', 'offline']);
  assert.deepEqual(dismissedIds(memoryStorage({ [DISMISSED_KEY]: '["a", 3]' })), ['a']);
  assert.deepEqual(dismissedIds(memoryStorage({ [DISMISSED_KEY]: '{"a":1}' })), []);
  assert.deepEqual(dismissedIds(memoryStorage({ [DISMISSED_KEY]: 'broken' })), []);
  assert.deepEqual(dismissedIds(undefined), []);
  dismiss(throwingStorage, 'b1');
  dismiss(undefined, 'b1');
});

test('the help-article limit: the config value when a whole number ≥ 1, else 50; no upper bound of its own', () => {
  assert.equal(DEFAULT_HELP_LIMIT, 50);
  assert.equal(helpLimit(null), 50);
  assert.equal(helpLimit(readConfig(config({ help_cache_limit: 120 }))), 120);
  assert.equal(helpLimit(readConfig(config({ help_cache_limit: 1 }))), 1);
  assert.equal(helpLimit(readConfig(config({ help_cache_limit: 500 }))), 500);
  // An owner raise of the key's placeholder maximum (GAP-MOD02-60) reaches the worker.
  assert.equal(helpLimit(readConfig(config({ help_cache_limit: 501 }))), 501);
  assert.equal(helpLimit(readConfig(config({ help_cache_limit: 2000 }))), 2000);
  for (const bad of [0, -3, 2.5, 2 ** 60, null]) {
    assert.equal(helpLimit(readConfig(config({ help_cache_limit: bad }))), 50, String(bad));
  }
});

// P-1084 (TRX-860; STD-17 §7, §8.2): the build's locale set from GET /public/v1/config, the
// pages and alternates it makes, and what a build does when the config cannot be read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  enabledLocales,
  isDeployBuild,
  loadBuildLocales,
  localeParams,
  pageLocales,
} from './build-locales.ts';

const DEPLOY_API = 'https://api.example.test';
const LOCAL_API = 'http://localhost:4000';

const config = (locales) => ({
  banner: null,
  maintenance: {
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
  },
  app: {},
  locales,
  contacts: {},
  help_cache_limit: 50,
});
const FR_OFF = config([
  { code: 'en', native_name: 'English', enabled: true },
  { code: 'pcm', native_name: 'Naijá', enabled: true },
  { code: 'fr', native_name: 'Français', enabled: false },
]);

/** A fetch that answers `body` (JSON) with `status`, and records the address asked. */
const answering = (body, status = 200) => {
  const asked = [];
  const fetch = async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify(body), { status });
  };
  return { fetch, asked };
};
const failing = async () => {
  throw new TypeError('fetch failed');
};
const collect = () => {
  const lines = [];
  return { warn: (line) => lines.push(line), lines };
};

test('the build makes English and the enabled locales only, in the code order', async () => {
  const { fetch, asked } = answering(FR_OFF);
  const { warn, lines } = collect();
  const locales = await loadBuildLocales({
    apiUrl: DEPLOY_API,
    nodeEnv: 'production',
    fetch,
    warn,
  });
  assert.deepEqual(locales, ['en', 'pcm']);
  assert.deepEqual(asked, [`${DEPLOY_API}/public/v1/config`]);
  assert.deepEqual(lines, []);
});

test('English is built even when the config disables or omits it; unknown codes are ignored', () => {
  assert.deepEqual(
    enabledLocales(config([{ code: 'en', native_name: 'English', enabled: false }])),
    ['en'],
  );
  assert.deepEqual(enabledLocales(config([])), ['en']);
  assert.deepEqual(
    enabledLocales(
      config([
        { code: 'de', native_name: 'Deutsch', enabled: true },
        { code: 'fr', native_name: 'Français', enabled: true },
      ]),
    ),
    ['en', 'fr'],
  );
  assert.equal(enabledLocales({ locales: [] }), null, 'not a config');
});

test('a production build stops when the config cannot be read', async () => {
  const { warn } = collect();
  await assert.rejects(
    loadBuildLocales({ apiUrl: DEPLOY_API, nodeEnv: 'production', fetch: failing, warn }),
    /locales are unknown.*fetch failed/,
  );
  await assert.rejects(
    loadBuildLocales({
      apiUrl: DEPLOY_API,
      nodeEnv: 'production',
      fetch: answering({}, 503).fetch,
      warn,
    }),
    /answered 503/,
  );
  await assert.rejects(
    loadBuildLocales({
      apiUrl: DEPLOY_API,
      nodeEnv: 'production',
      fetch: answering({ not: 'a config' }).fetch,
      warn,
    }),
    /did not answer a config/,
  );
  await assert.rejects(
    loadBuildLocales({ apiUrl: undefined, nodeEnv: 'production', fetch: failing, warn }),
    /locales are unknown/,
  );
});

test('a development or local build without the config warns and builds every locale', async () => {
  for (const [apiUrl, nodeEnv] of [
    [DEPLOY_API, 'development'],
    [DEPLOY_API, undefined],
    [LOCAL_API, 'production'],
  ]) {
    const { warn, lines } = collect();
    const locales = await loadBuildLocales({ apiUrl, nodeEnv, fetch: failing, warn });
    assert.deepEqual(locales, ['en', 'pcm', 'fr'], `${apiUrl} ${nodeEnv}`);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /fetch failed; building every locale/);
  }
});

test('a deployed build: production against an API that is not on this machine', () => {
  assert.equal(isDeployBuild(DEPLOY_API, 'production'), true);
  assert.equal(isDeployBuild(DEPLOY_API, 'development'), false);
  assert.equal(isDeployBuild('http://localhost:4000', 'production'), false);
  assert.equal(isDeployBuild('http://127.0.0.1:4000', 'production'), false);
  assert.equal(isDeployBuild('http://[::1]:4000', 'production'), false);
  assert.equal(isDeployBuild(undefined, 'production'), true);
});

test('getStaticPaths with fr disabled builds no /fr/ page', () => {
  assert.deepEqual(localeParams(['en', 'pcm']), [{ params: { locale: 'pcm' } }]);
  assert.deepEqual(localeParams(['en']), []);
  assert.deepEqual(localeParams(['en', 'pcm', 'fr']), [
    { params: { locale: 'pcm' } },
    { params: { locale: 'fr' } },
  ]);
});

test('the hreflang alternates and the switcher name only the locales this build makes', () => {
  assert.deepEqual(pageLocales(['en', 'pcm', 'fr'], ['en', 'pcm']), ['en', 'pcm']);
  assert.deepEqual(pageLocales(['en'], ['en', 'pcm']), ['en'], 'an English-only page');
  assert.deepEqual(pageLocales(['en', 'pcm', 'fr'], ['en', 'pcm', 'fr']), ['en', 'pcm', 'fr']);
});

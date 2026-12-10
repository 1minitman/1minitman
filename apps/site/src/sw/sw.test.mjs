// Unit tests of the service worker's rules (W38): what it answers, what it stores, what it
// serves without a connection. The worker runs here in a sandbox with a fake cache and network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const ORIGIN = 'https://site.test';
const source = readFileSync(new URL('./sw.js', import.meta.url), 'utf8')
  .replace("'__VERSION__'", "'v1'")
  .replace(
    "'__PRECACHE__'",
    JSON.stringify(JSON.stringify(['/offline/', '/fr/offline/', '/favicon.svg'])),
  );

/** A worker in a sandbox. `network` maps a path to a Response, or is missing when offline. */
function worker({ network = {}, stored = {} } = {}) {
  const stores = new Map(
    Object.entries(stored).map(([name, entries]) => [name, new Map(Object.entries(entries))]),
  );
  const keyOf = (request) =>
    typeof request === 'string' ? request : new URL(request.url).pathname;
  const cacheOf = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const entries = stores.get(name);
    return {
      put: async (request, response) => void entries.set(keyOf(request), response),
      keys: async () => [...entries.keys()],
      delete: async (key) => entries.delete(key),
    };
  };
  const listeners = {};
  const context = vm.createContext({
    URL,
    Response,
    Promise,
    JSON,
    Math,
    self: {
      location: { origin: ORIGIN },
      addEventListener: (name, handler) => (listeners[name] = handler),
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async (name) => cacheOf(name),
      keys: async () => [...stores.keys()],
      delete: async (name) => stores.delete(name),
      match: async (request) => {
        for (const entries of stores.values()) {
          const found = entries.get(keyOf(request));
          // A real cache hands out a fresh copy each time.
          if (found) return found instanceof Response ? found.clone() : found;
        }
        return undefined;
      },
    },
    fetch: async (request) => {
      const answer = network[new URL(request.url).pathname];
      if (!answer) throw new TypeError('offline');
      return answer();
    },
  });
  vm.runInContext(source, context);
  /** Sends a request through the worker; undefined when the worker leaves it to the browser. */
  const send = (path, { mode = 'navigate', method = 'GET', referrer = '' } = {}) => {
    let answer;
    const url = path.startsWith('http') ? path : ORIGIN + path;
    listeners.fetch({
      request: { url, method, mode, referrer },
      respondWith: (promise) => (answer = promise),
    });
    return answer;
  };
  return { context, send, stores, listeners };
}

const page =
  (body = 'page') =>
  () => {
    const response = new Response(body, { status: 200 });
    Object.defineProperty(response, 'type', { value: 'basic' });
    return response;
  };

test('only an article under /help/{category}/{slug} counts as a help article', () => {
  const { context } = worker();
  const yes = [
    '/help/billing/cancel-premium',
    '/fr/help/billing/cancel-premium',
    '/pcm/help/safety/block-someone/',
  ];
  const no = [
    '/help',
    '/help/',
    '/help/billing',
    '/help/billing/',
    '/help/search',
    '/help/search/results',
    '/help/report',
    '/help/report/sent',
    '/fr/help/report',
    '/help/billing/cancel/extra',
    '/helpful/a/b',
    '/plans',
  ];
  for (const path of yes) assert.equal(context.isHelpArticle(path), true, path);
  for (const path of no) assert.equal(context.isHelpArticle(path), false, path);
});

test('the worker leaves alone what it must never touch', () => {
  const { send } = worker();
  assert.equal(send('/contact', { method: 'POST' }), undefined, 'a form post');
  assert.equal(send('https://other.test/x.js', { mode: 'no-cors' }), undefined, 'another origin');
  assert.equal(send('/sw-kill'), undefined, 'the kill page');
  assert.equal(send('/sw-kill/'), undefined, 'the kill page, with the closing slash');
  assert.notEqual(send('/sw-killer'), undefined, 'a page that only starts like it');
  assert.equal(send('/sw.js', { mode: 'same-origin' }), undefined, 'its own file');
  assert.equal(send('/_astro/a.js?x=1', { mode: 'no-cors' }), undefined, 'an asset with a query');
  assert.equal(send('/api/data', { mode: 'cors' }), undefined, 'a path that is not on the list');
  assert.equal(
    send('/_astro/kill.js', { mode: 'no-cors', referrer: `${ORIGIN}/sw-kill` }),
    undefined,
    'a file asked for by the kill page',
  );
  assert.equal(
    send('/_astro/kill.js', { mode: 'no-cors', referrer: `${ORIGIN}/sw-kill/` }),
    undefined,
    'a file asked for by the kill page, with the closing slash',
  );
});

test('a help article is stored when read, and nothing else is', async () => {
  const network = {
    '/help/billing/cancel-premium': page('article'),
    '/help/report': page('form'),
    '/help/billing': page('category'),
    '/get': page('get'),
    '/t/abc': page('token'),
    '/plans': page('plans'),
  };
  const { send, stores } = worker({ network });
  for (const path of Object.keys(network)) await send(path);
  await send('/help/billing/cancel-premium?utm_source=x');
  assert.deepEqual([...stores.get('help').keys()], ['/help/billing/cancel-premium']);
  assert.deepEqual(
    [...stores.keys()].filter((name) => name !== 'help'),
    [],
  );
});

test('without a connection: a read article opens, anything else shows the offline page of its locale', async () => {
  const stored = {
    'shell-v1': {
      '/offline/': new Response('offline en'),
      '/fr/offline/': new Response('offline fr'),
    },
    help: { '/help/billing/cancel-premium': new Response('article') },
  };
  const { send } = worker({ stored });
  assert.equal(await (await send('/help/billing/cancel-premium')).text(), 'article');
  assert.equal(await (await send('/plans')).text(), 'offline en');
  assert.equal(await (await send('/fr/plans')).text(), 'offline fr');
  assert.equal(await (await send('/help/report')).text(), 'offline en');
});

test('a partial or redirected answer is passed on but not stored', async () => {
  const partial = () => {
    const response = new Response('part', { status: 206 });
    Object.defineProperty(response, 'type', { value: 'basic' });
    return response;
  };
  const { send, stores } = worker({
    network: { '/_astro/video.mp4': partial, '/_astro/a.css': page('css') },
  });
  assert.equal((await send('/_astro/video.mp4', { mode: 'no-cors' })).status, 206);
  await send('/_astro/a.css', { mode: 'no-cors' });
  assert.deepEqual([...stores.get('assets-v1').keys()], ['/_astro/a.css']);
});

test('a new version drops what the last one stored, and keeps the articles read', async () => {
  const stored = {
    'shell-v0': { '/offline/': 1 },
    'assets-v0': { '/_astro/old.css': 1 },
    help: { '/help/a/b': 1 },
  };
  const { listeners, stores } = worker({ stored });
  let done;
  listeners.activate({ waitUntil: (promise) => (done = promise) });
  await done;
  assert.deepEqual([...stores.keys()], ['help']);
});

test('at most 50 help articles are kept; the oldest go first', async () => {
  const network = {};
  for (let i = 0; i < 55; i += 1) network[`/help/topic/article-${i}`] = page();
  const { send, stores } = worker({ network });
  for (const path of Object.keys(network)) await send(path);
  const kept = [...stores.get('help').keys()];
  assert.equal(kept.length, 50);
  assert.equal(kept[0], '/help/topic/article-5');
});

test('a page sets the help-article limit from the config; a bad value is ignored', async () => {
  const network = {};
  for (let i = 0; i < 12; i += 1) network[`/help/topic/article-${i}`] = page();
  const { send, stores, listeners } = worker({ network });
  const post = async (data) => {
    let done = Promise.resolve();
    listeners.message({ data, waitUntil: (promise) => (done = promise) });
    await done;
  };
  await post({ type: 'help-limit', limit: 10 });
  for (const value of [0, -3, 2.5, '7', null, 2 ** 60])
    await post({ type: 'help-limit', limit: value });
  await post({ type: 'other', limit: 3 });
  await post(undefined);
  for (const path of Object.keys(network)) await send(path);
  const kept = [...stores.get('help').keys()];
  assert.equal(kept.length, 10);
  assert.equal(kept[0], '/help/topic/article-2');
});

test("a limit above the key's placeholder maximum is taken (GAP-MOD02-60)", async () => {
  const network = {};
  for (let i = 0; i < 3; i += 1) network[`/help/topic/article-${i}`] = page();
  const { send, stores, listeners } = worker({ network });
  let done = Promise.resolve();
  listeners.message({ data: { type: 'help-limit', limit: 501 }, waitUntil: (p) => (done = p) });
  await done;
  assert.equal(await stores.get('settings').get('/__settings/help-limit').text(), '501');
  for (const path of Object.keys(network)) await send(path);
  assert.equal(stores.get('help').size, 3);
});

test('the limit a page set survives a new version', async () => {
  const { listeners, stores } = worker({
    stored: { settings: { '/__settings/help-limit': new Response('20') }, 'shell-v0': {} },
  });
  let done;
  listeners.activate({ waitUntil: (promise) => (done = promise) });
  await done;
  assert.deepEqual([...stores.keys()], ['settings']);
});

test('the removal worker deletes everything stored and unregisters itself', async () => {
  const stores = new Map([
    ['shell-v1', 1],
    ['help', 1],
  ]);
  const listeners = {};
  let unregistered = false;
  const context = vm.createContext({
    Promise,
    self: {
      addEventListener: (name, handler) => (listeners[name] = handler),
      skipWaiting: async () => {},
      registration: { unregister: async () => (unregistered = true) },
    },
    caches: { keys: async () => [...stores.keys()], delete: async (name) => stores.delete(name) },
  });
  vm.runInContext(readFileSync(new URL('./sw-remove.js', import.meta.url), 'utf8'), context);
  assert.equal(listeners.fetch, undefined, 'it answers no request');
  let done;
  listeners.activate({ waitUntil: (promise) => (done = promise) });
  await done;
  assert.equal(stores.size, 0);
  assert.equal(unregistered, true);
});

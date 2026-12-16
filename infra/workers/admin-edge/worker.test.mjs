// node --test infra/workers/admin-edge/worker.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from './worker.js';

const env = {
  API_ORIGIN: 'https://api.example.test',
  ADMIN_EDGE_SECRET: 's'.repeat(64),
  ORIGIN_SHARED_SECRET: 'o'.repeat(64),
};

/** `request.cf` is set by Cloudflare at its edge; a test request gets it as a property. */
const capture = async (url, init = {}, workerEnv = env, cf = undefined) => {
  let seen;
  const original = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    seen = { target: String(target), ...options };
    return new Response('ok', { status: 200, headers: { 'set-cookie': 'a=b' } });
  };
  try {
    const request = new Request(url, init);
    if (cf !== undefined) Object.defineProperty(request, 'cf', { value: cf });
    const response = await worker.fetch(request, workerEnv);
    return { response, seen };
  } finally {
    globalThis.fetch = original;
  }
};

test('forwards /admin/v1 to the API with both secrets and the caller address', async () => {
  const { response, seen } = await capture('https://admin.example.test/admin/v1/me?x=1', {
    headers: {
      'cf-connecting-ip': '203.0.113.7',
      'x-admin-edge': 'forged',
      'x-origin-secret': 'forged',
      'x-real-ip': '198.51.100.1',
      'x-forwarded-host': 'evil.example.test',
      cookie: 'c=1',
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), 'a=b');
  assert.equal(seen.target, 'https://api.example.test/admin/v1/me?x=1');
  assert.equal(seen.headers.get('x-admin-edge'), env.ADMIN_EDGE_SECRET);
  // The origin lock checks X-Origin-Secret: the zone's Transform Rule does not run on this
  // same-zone subrequest, so the Worker sets it, over anything the caller sent.
  assert.equal(seen.headers.get('x-origin-secret'), env.ORIGIN_SHARED_SECRET);
  // The API takes the client address from CF-Connecting-IP only; on a same-zone subrequest
  // Cloudflare derives it from X-Real-IP. Both carry the caller's, never a forged X-Real-IP.
  assert.equal(seen.headers.get('x-real-ip'), '203.0.113.7');
  assert.equal(seen.headers.get('cf-connecting-ip'), '203.0.113.7');
  assert.equal(seen.headers.get('x-forwarded-host'), 'admin.example.test');
  assert.equal(seen.headers.get('cookie'), 'c=1');
  assert.equal(seen.redirect, 'manual');
  assert.equal(seen.body, undefined);
});

test('passes a request body on writes', async () => {
  const { seen } = await capture('https://admin.example.test/admin/v1/auth/password', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.7' },
    body: '{}',
  });
  assert.equal(seen.method, 'POST');
  assert.ok(seen.body);
});

test('anything outside /admin/v1 is 404 and never forwarded', async () => {
  for (const path of ['/', '/admin', '/admin/v10/x', '/v1/me']) {
    const { response, seen } = await capture(`https://admin.example.test${path}`);
    assert.equal(response.status, 404);
    assert.equal(seen, undefined);
  }
});

test('without the caller address the edge answers 503 rather than forwarding', async () => {
  const { response, seen } = await capture('https://admin.example.test/admin/v1/me');
  assert.equal(response.status, 503);
  assert.equal(seen, undefined);
});

test('without its settings the edge answers 503 rather than forwarding unsigned', async () => {
  const { response, seen } = await capture('https://admin.example.test/admin/v1/me', {}, {});
  assert.equal(response.status, 503);
  assert.equal(seen, undefined);
});

test('without the origin secret the edge answers 503 rather than forwarding', async () => {
  const { ORIGIN_SHARED_SECRET: _omitted, ...withoutOrigin } = env;
  const { response, seen } = await capture(
    'https://admin.example.test/admin/v1/me',
    { headers: { 'cf-connecting-ip': '203.0.113.7' } },
    withoutOrigin,
  );
  assert.equal(response.status, 503);
  assert.equal(seen, undefined);
});

test("the caller's country comes from request.cf, never from the client (TRX-185)", async () => {
  const { seen } = await capture(
    'https://admin.example.test/admin/v1/auth/password',
    {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.7',
        'x-admin-edge-country': 'FR',
        'cf-ipcountry': 'FR',
      },
      body: '{}',
    },
    env,
    { country: 'NG' },
  );
  assert.equal(seen.headers.get('x-admin-edge-country'), 'NG');
});

test("a client's country header is dropped when the edge has none (TRX-185)", async () => {
  for (const cf of [undefined, {}, { country: '' }, { country: null }]) {
    const { seen } = await capture(
      'https://admin.example.test/admin/v1/me',
      { headers: { 'cf-connecting-ip': '203.0.113.7', 'x-admin-edge-country': 'FR' } },
      env,
      cf,
    );
    assert.equal(seen.headers.get('x-admin-edge-country'), null);
  }
});

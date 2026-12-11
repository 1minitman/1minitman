// node --test infra/workers/location-echo/worker.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker, { CF_FIELDS, LOCATION_HEADERS, echo } from './worker.js';

const withCf = (request, cf) => {
  Object.defineProperty(request, 'cf', { value: cf });
  return request;
};

test('echoes the location headers and request.cf, null where absent', async () => {
  const request = withCf(
    new Request('https://site.example.test/__edge-location', {
      headers: { 'cf-ipcountry': 'NG', 'cf-ipcity': 'Lagos' },
    }),
    { country: 'NG', city: 'Lagos', latitude: '6.45' },
  );
  const response = await worker.fetch(request);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['headers', 'cf']);
  assert.deepEqual(Object.keys(body.headers), LOCATION_HEADERS);
  assert.deepEqual(Object.keys(body.cf), CF_FIELDS);
  assert.equal(body.headers['cf-ipcountry'], 'NG');
  assert.equal(body.headers['cf-ipcity'], 'Lagos');
  assert.equal(body.headers['cf-timezone'], null);
  assert.equal(body.cf.latitude, '6.45');
  assert.equal(body.cf.timezone, null);
});

test('echoes no other header, no cookie and no address', () => {
  const request = new Request('https://site.example.test/__edge-location', {
    headers: {
      cookie: 'CF_Authorization=secret',
      'cf-connecting-ip': '203.0.113.7',
      'x-real-ip': '203.0.113.7',
      'cf-access-client-secret': 'secret',
      'cf-ipcity': 'Lagos',
    },
  });
  const text = JSON.stringify(echo(request));
  assert.ok(!text.includes('203.0.113.7'));
  assert.ok(!text.includes('secret'));
  assert.ok(text.includes('Lagos'));
});

test('without request.cf every cf field is null', () => {
  const body = echo(new Request('https://site.example.test/__edge-location'));
  assert.ok(Object.values(body.cf).every((value) => value === null));
});

test('answers only GET', async () => {
  const response = await worker.fetch(
    new Request('https://site.example.test/__edge-location', { method: 'POST', body: 'x' }),
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
});

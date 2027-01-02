// P-1478 (TRX-1253; GAP-MOD16-72): the delete-account page's request, driven through every answer
// of the public form pipeline with a fake network, clock and key.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deletionBody,
  MAX_TOKEN_WAIT_MS,
  outcomeOf,
  sendDeletionRequest,
} from './delete-request.ts';

const API = 'https://api.example.test';
const NOW = Date.parse('2027-01-02T10:00:00Z');
const FIELDS = { name: ' Ada ', email: ' ada@example.test ', note: '', honeypot: '' };

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status < 300 ? 'application/json' : 'application/problem+json' },
  });
const token = (name = 't1', notBefore = NOW) => ({
  token: name,
  expires_at: new Date(NOW + 3_600_000).toISOString(),
  not_before: new Date(notBefore).toISOString(),
});

/** Answers each call with the next of `answers`, recording the calls and any wait. */
function harness(answers) {
  const calls = [];
  const waits = [];
  let keys = 0;
  const deps = {
    apiUrl: API,
    locale: 'fr',
    defaultMessage: 'Please delete my account and its data.',
    newKey: () => `key-${(keys += 1)}`,
    now: () => NOW,
    wait: async (ms) => {
      waits.push(ms);
    },
    fetch: async (url, init = {}) => {
      calls.push({
        url: String(url),
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
      });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      assert.ok(next, `an answer for call ${calls.length}`);
      return next;
    },
  };
  return { deps, calls, waits };
}

test('the body is an erasure request on the contact form, trimmed, with the default message when the note is empty', () => {
  assert.deepEqual(deletionBody(FIELDS, 'pcm', 'tok', 'Delete it.'), {
    form_token: 'tok',
    honeypot: '',
    kind: 'data_request',
    topic: 'erase_account',
    name: 'Ada',
    email: 'ada@example.test',
    message: 'Delete it.',
    locale: 'pcm',
    source_page: '/delete-account',
  });
  assert.equal(
    deletionBody({ ...FIELDS, note: ' Phone 0803 ' }, 'en', 't', 'x').message,
    'Phone 0803',
  );
  // The honeypot goes as typed: a filled one is how the API knows not to process it.
  assert.equal(deletionBody({ ...FIELDS, honeypot: 'bot' }, 'en', 't', 'x').honeypot, 'bot');
});

test('outcomes come from the problem reason', () => {
  assert.equal(outcomeOf(202, undefined), 'sent');
  assert.equal(outcomeOf(422, 'validation'), 'check');
  assert.equal(outcomeOf(429, 'rate_limited'), 'busy');
  assert.equal(outcomeOf(503, 'maintenance'), 'paused');
  assert.equal(outcomeOf(503, 'dependency_unavailable'), 'failed');
  assert.equal(outcomeOf(403, 'csrf_failed'), 'failed');
  assert.equal(outcomeOf(500, undefined), 'failed');
});

test('a token first, then one POST to the contact form with a key and the token', async () => {
  const { deps, calls, waits } = harness([json(200, token('t1')), json(202, { reference: 'W-9' })]);
  assert.equal(await sendDeletionRequest(FIELDS, deps), 'sent');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${API}/public/v1/forms/contact/token`);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[1].url, `${API}/public/v1/contact`);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].headers['Idempotency-Key'], 'key-1');
  assert.equal(calls[1].headers['Content-Type'], 'application/json');
  const body = JSON.parse(calls[1].body);
  assert.equal(body.form_token, 't1');
  assert.equal(body.kind, 'data_request');
  assert.equal(body.topic, 'erase_account');
  assert.equal(body.locale, 'fr');
  assert.equal(body.message, 'Please delete my account and its data.');
  assert.deepEqual(waits, []);
});

test('the page waits for the token’s not_before, at most 30 s', async () => {
  const soon = harness([json(200, token('t1', NOW + 3_000)), json(202, {})]);
  assert.equal(await sendDeletionRequest(FIELDS, soon.deps), 'sent');
  assert.deepEqual(soon.waits, [3_000]);
  const late = harness([json(200, token('t1', NOW + 600_000)), json(202, {})]);
  await sendDeletionRequest(FIELDS, late.deps);
  assert.deepEqual(late.waits, [MAX_TOKEN_WAIT_MS]);
});

for (const [status, reason] of [
  [410, 'expired'],
  [409, 'cooldown'],
]) {
  test(`${reason}: a new token and a new key, once`, async () => {
    const problem = { type: 'x', title: 'x', status, instance: '/', request_id: 'r', reason };
    const again = harness([
      json(200, token('t1')),
      json(status, problem),
      json(200, token('t2')),
      json(202, {}),
    ]);
    assert.equal(await sendDeletionRequest(FIELDS, again.deps), 'sent');
    assert.equal(JSON.parse(again.calls[3].body).form_token, 't2');
    assert.equal(again.calls[3].headers['Idempotency-Key'], 'key-2');
    const twice = harness([
      json(200, token('t1')),
      json(status, problem),
      json(200, token('t2')),
      json(status, problem),
    ]);
    assert.equal(await sendDeletionRequest(FIELDS, twice.deps), 'failed');
    assert.equal(twice.calls.length, 4);
  });
}

test('refusals map to what the person can do', async () => {
  const cases = [
    ['validation', 422, 'check'],
    ['rate_limited', 429, 'busy'],
    ['maintenance', 503, 'paused'],
    ['csrf_failed', 403, 'failed'],
  ];
  for (const [reason, status, outcome] of cases) {
    const { deps } = harness([json(200, token()), json(status, { reason })]);
    assert.equal(await sendDeletionRequest(FIELDS, deps), outcome, reason);
  }
  // The token read itself refused: maintenance answers there too.
  const paused = harness([json(503, { reason: 'maintenance' })]);
  assert.equal(await sendDeletionRequest(FIELDS, paused.deps), 'paused');
  assert.equal(paused.calls.length, 1);
});

test('a network failure, a broken token or a body that is not JSON is failed, never thrown', async () => {
  assert.equal(
    await sendDeletionRequest(FIELDS, harness([new TypeError('offline')]).deps),
    'failed',
  );
  assert.equal(
    await sendDeletionRequest(FIELDS, harness([json(200, { token: '' })]).deps),
    'failed',
  );
  const notJson = harness([json(200, token()), new Response('<html>', { status: 502 })]);
  assert.equal(await sendDeletionRequest(FIELDS, notJson.deps), 'failed');
});

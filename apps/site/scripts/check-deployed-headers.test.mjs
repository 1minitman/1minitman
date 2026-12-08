import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import {
  check,
  compare,
  comparePolicy,
  expectedFor,
  parseHeaders,
} from './check-deployed-headers.mjs';

const POLICY =
  "default-src 'self'; script-src 'self' 'sha256-abc='; connect-src 'self' http://localhost:4000; object-src 'none'";
const FILE = `# Generated. Do not edit.
/*
  X-Content-Type-Options: nosniff
  Content-Security-Policy: ${POLICY}
  X-Frame-Options: DENY
/_astro/*
  Cache-Control: public, max-age=31536000, immutable
`;
const rules = parseHeaders(FILE);

test('the file is read as rules, with names in lower case and colons kept in values', () => {
  assert.deepEqual(
    rules.map((rule) => [rule.pattern, rule.headers.length]),
    [
      ['/*', 3],
      ['/_astro/*', 1],
    ],
  );
  assert.equal(expectedFor(rules, '/').get('content-security-policy'), POLICY);
  assert.equal(expectedFor(rules, '/').has('cache-control'), false);
  assert.equal(
    expectedFor(rules, '/_astro/a.css').get('cache-control'),
    'public, max-age=31536000, immutable',
  );
  assert.throws(() => parseHeaders('  X-Orphan: 1\n'), /cannot read/);
});

test('matching headers pass, whatever the case of their names', () => {
  const actual = new Headers({
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': POLICY,
    'X-Frame-Options': 'DENY',
    Server: 'anything',
  });
  assert.deepEqual(compare(expectedFor(rules, '/'), actual), { problems: [], notes: [] });
});

test('a missing header and a changed header are each reported', () => {
  const actual = new Headers({
    'Content-Security-Policy': POLICY,
    'X-Frame-Options': 'SAMEORIGIN',
  });
  assert.deepEqual(compare(expectedFor(rules, '/'), actual).problems, [
    'x-content-type-options is missing',
    'x-frame-options is "SAMEORIGIN", expected "DENY"',
  ]);
});

test('a different API origin in connect-src is a note, not a problem', () => {
  const deployed = POLICY.replace('http://localhost:4000', 'https://api.example.test');
  assert.deepEqual(comparePolicy(POLICY, deployed), {
    problems: [],
    notes: [
      'connect-src names https://api.example.test (the build here names http://localhost:4000)',
    ],
  });
});

test('any other change to the policy is a problem', () => {
  const problemsOf = (deployed) => comparePolicy(POLICY, deployed).problems;
  // A wildcard, a second origin, or a missing 'self' in connect-src.
  assert.equal(problemsOf(POLICY.replace('http://localhost:4000', '*')).length, 1);
  assert.equal(
    problemsOf(POLICY.replace('http://localhost:4000', 'https://a.test https://b.test')).length,
    1,
  );
  assert.equal(problemsOf(POLICY.replace("connect-src 'self' ", 'connect-src ')).length, 1);
  // A changed hash, a dropped directive, an added one.
  assert.match(problemsOf(POLICY.replace('sha256-abc=', 'sha256-xyz='))[0], /script-src is/);
  assert.deepEqual(problemsOf(POLICY.replace("; object-src 'none'", '')), [
    'content-security-policy: object-src is missing',
  ]);
  assert.deepEqual(problemsOf(`${POLICY}; img-src *`), [
    "content-security-policy: img-src is not in the build's policy",
  ]);
  assert.match(
    problemsOf(`${POLICY.replace("'self'; script", "'self' 'unsafe-inline'; script")}`)[0],
    /default-src/,
  );
});

// One local server playing four hosts: a good one, one that drops a header on assets, one behind
// a sign-in on another host, and one that refuses.
let server;
let origin;
before(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const mode = url.pathname.split('/')[1];
    const path = url.pathname.slice(mode.length + 1) || '/';
    if (request.method !== 'GET') {
      response.writeHead(405).end();
      return;
    }
    if (mode === 'wall') {
      response.writeHead(302, { Location: 'https://signin.example.test/login' }).end();
      return;
    }
    if (mode === 'refused') {
      response.writeHead(403).end();
      return;
    }
    if (mode === 'token' && request.headers['cf-access-client-id'] !== 'id-1') {
      response.writeHead(302, { Location: 'https://signin.example.test/login' }).end();
      return;
    }
    for (const [name, value] of expectedFor(rules, path)) {
      if (mode === 'drops' && path.startsWith('/_astro/') && name === 'x-frame-options') continue;
      response.setHeader(name, value);
    }
    response.writeHead(path === '/no-such-page' ? 404 : 200).end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const PATHS = ['/', '/fr/', '/_astro/a.css', '/no-such-page'];
// The server keeps the first path segment as the host being played.
const run = (mode, options) =>
  check(
    origin,
    rules.map((rule) => ({ ...rule, pattern: `/${mode}${rule.pattern}` })),
    PATHS.map((path) => `/${mode}${path}`),
    options,
  );

test('a host that sends the headers passes, the not-found answer included', async () => {
  assert.deepEqual(await run('good'), { problems: [], notes: [] });
});

test('a host that drops a header on one kind of file is caught on that path only', async () => {
  assert.deepEqual((await run('drops')).problems, [
    '/drops/_astro/a.css: x-frame-options is missing',
  ]);
});

test('a sign-in wall is reported as one, not as missing headers', async () => {
  const { problems } = await run('wall');
  assert.equal(problems.length, PATHS.length);
  assert.match(problems[0], /redirected to signin\.example\.test, a sign-in page/);
  assert.match((await run('refused')).problems[0], /answered 403/);
});

test('a service token given by the caller is sent with each request', async () => {
  assert.equal((await run('token')).problems.length, PATHS.length);
  const withToken = await run('token', {
    requestHeaders: { 'CF-Access-Client-Id': 'id-1', 'CF-Access-Client-Secret': 'not-a-secret' },
  });
  assert.deepEqual(withToken.problems, []);
});

test('a host that does not answer is reported per path', async () => {
  const { problems } = await check('http://127.0.0.1:1', rules, ['/']);
  assert.match(problems[0], /^\/: no answer/);
});

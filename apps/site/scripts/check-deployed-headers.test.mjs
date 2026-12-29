import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  siteFrom,
  apiOriginFrom,
  check,
  compare,
  comparePolicy,
  expectedFor,
  parseHeaders,
  pathsToCheck,
  tokenHeaders,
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

test('with the expected API origin given, connect-src must name exactly it', () => {
  const deployed = POLICY.replace('http://localhost:4000', 'https://api.example.test');
  assert.deepEqual(comparePolicy(POLICY, deployed, { apiOrigin: 'https://api.example.test' }), {
    problems: [],
    notes: [],
  });
  // Another origin, however well formed, and the build's own local address are both wrong.
  for (const other of ['https://collect.attacker.test', 'http://api.example.test']) {
    const { problems, notes } = comparePolicy(
      POLICY,
      POLICY.replace('http://localhost:4000', other),
      { apiOrigin: 'https://api.example.test' },
    );
    assert.equal(problems.length, 1, other);
    assert.match(problems[0], /connect-src is .* expected "'self' https:\/\/api\.example\.test"/);
    assert.deepEqual(notes, []);
  }
  assert.equal(
    comparePolicy(POLICY, POLICY, { apiOrigin: 'https://api.example.test' }).problems.length,
    1,
  );
});

test('without it, another https origin passes with a note that says it was not checked', () => {
  const deployed = POLICY.replace('http://localhost:4000', 'https://api.example.test');
  const { problems, notes } = comparePolicy(POLICY, deployed);
  assert.deepEqual(problems, []);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^connect-src was not checked: it names https:\/\/api\.example\.test/);
  assert.match(notes[0], /EXPECTED_API_ORIGIN/);
  // The same policy as the build needs no note; a different origin over http is a problem.
  assert.deepEqual(comparePolicy(POLICY, POLICY), { problems: [], notes: [] });
  assert.equal(
    comparePolicy(POLICY, POLICY.replace('http://localhost:4000', 'http://api.example.test'))
      .problems.length,
    1,
  );
});

test('the expected API origin is read from the environment and must be an origin', () => {
  assert.equal(apiOriginFrom({}), undefined);
  assert.equal(
    apiOriginFrom({ EXPECTED_API_ORIGIN: 'https://api.example.test' }),
    'https://api.example.test',
  );
  assert.throws(
    () => apiOriginFrom({ EXPECTED_API_ORIGIN: 'https://api.example.test/v1' }),
    /must be an origin/,
  );
  assert.throws(() => apiOriginFrom({ EXPECTED_API_ORIGIN: '*' }), /must be an origin/);
});

test('the host to check must carry its scheme; a bare host name is refused by name', () => {
  assert.equal(siteFrom('https://admin.example.org'), 'https://admin.example.org');
  assert.equal(siteFrom('http://localhost:4321'), 'http://localhost:4321');
  for (const bad of [
    'admin.example.org',
    'staging.app.example.org',
    '',
    undefined,
    'ftp://x.org',
  ]) {
    assert.throws(() => siteFrom(bad), /must be an address with its scheme, such as https:/);
  }
});

test('a service token is sent to an https site only, and never by halves', () => {
  const token = { CF_ACCESS_CLIENT_ID: 'id-1', CF_ACCESS_CLIENT_SECRET: 'not-a-secret' };
  assert.deepEqual(tokenHeaders('http://preview.example.test', {}), {});
  assert.deepEqual(tokenHeaders('https://preview.example.test', token), {
    'CF-Access-Client-Id': 'id-1',
    'CF-Access-Client-Secret': 'not-a-secret',
  });
  assert.throws(() => tokenHeaders('http://preview.example.test', token), /https address only/);
  assert.throws(
    () => tokenHeaders('https://preview.example.test', { CF_ACCESS_CLIENT_ID: 'id-1' }),
    /set both/,
  );
});

test('two matching rules that set the same header are joined, as the host joins them', () => {
  const both = parseHeaders('/*\n  X-Robots-Tag: noindex\n/fr/*\n  X-Robots-Tag: noarchive\n');
  assert.equal(expectedFor(both, '/fr/').get('x-robots-tag'), 'noindex, noarchive');
  assert.equal(expectedFor(both, '/').get('x-robots-tag'), 'noindex');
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

test('a path that _headers promises nothing for is a problem, not a match', async () => {
  const empty = await check(origin, parseHeaders('# nothing\n'), ['/good/']);
  assert.deepEqual(empty.problems, [
    '/good/: _headers promises no header for this path, so nothing was checked',
  ]);
  const uncovered = await check(origin, parseHeaders('/good/_astro/*\n  X-Frame-Options: DENY\n'), [
    '/good/',
    '/good/_astro/a.css',
  ]);
  // The covered path is still checked, and passes; only the uncovered one is reported.
  assert.equal(uncovered.problems.length, 1);
  assert.match(uncovered.problems[0], /^\/good\/: _headers promises no header/);
});

test('the expected API origin is applied to every path checked', async () => {
  const { problems } = await run('good', { apiOrigin: 'https://api.example.test' });
  // The local server sends the build's own policy, which names localhost: wrong on every path.
  assert.equal(problems.length, PATHS.length);
  assert.match(problems[0], /connect-src/);
});

test('a fingerprinted stylesheet is checked in an Astro or a Vite build (P-1115)', () => {
  const dist = mkdtempSync(join(tmpdir(), 'deployed-headers-'));
  try {
    assert.deepEqual(pathsToCheck(dist), ['/', '/fr/', '/favicon.svg', '/no-such-page']);
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'assets', 'index-abc.js'), '');
    writeFileSync(join(dist, 'assets', 'index-abc.css'), '');
    assert.deepEqual(pathsToCheck(dist).slice(4), ['/assets/index-abc.css']);
    mkdirSync(join(dist, '_astro'));
    writeFileSync(join(dist, '_astro', 'base.css'), '');
    assert.deepEqual(pathsToCheck(dist).slice(4), ['/_astro/base.css', '/assets/index-abc.css']);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('a detached header is not expected; the rule after it sets its own (P-1115)', () => {
  const vite = parseHeaders(`/*
  X-Frame-Options: DENY
  Cache-Control: no-store
/assets/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
`);
  assert.equal(expectedFor(vite, '/').get('cache-control'), 'no-store');
  assert.equal(expectedFor(vite, '/members/1').get('cache-control'), 'no-store');
  assert.equal(
    expectedFor(vite, '/assets/index-abc.js').get('cache-control'),
    'public, max-age=31536000, immutable',
  );
  assert.equal(expectedFor(vite, '/assets/index-abc.js').get('x-frame-options'), 'DENY');
  // A detach only removes what came before it.
  const reversed = parseHeaders(`/assets/*
  ! Cache-Control
/*
  Cache-Control: no-store
`);
  assert.equal(expectedFor(reversed, '/assets/a.js').get('cache-control'), 'no-store');
});

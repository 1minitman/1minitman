import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createRoute, z } from '@hono/zod-openapi';
import { PROBLEM_TYPE_PREFIX } from '@1minitman/contracts';
import { problemResponses } from '@1minitman/contracts/routes';
import {
  installedResponseCheck,
  installResponseCheck,
  type ResponseCheck,
} from '../platform/http/contract-check';
import { problemResponse } from '../platform/http/problem';
import { createRouter } from '../platform/http/router';
import {
  concludeRun,
  contractRoutes,
  newRecording,
  recordingCheck,
  surfaceOf,
  verdict,
  violationsOf,
} from './response-check.test-support';

// The response check's own cases (GAP-MOD19-11, P-0616, TRX-401). Each case installs its own
// recording for the routers it builds, so its deliberate violations never reach the run's.

const fakeRoute = createRoute({
  method: 'get',
  path: '/fake/{id}',
  responses: {
    ...problemResponses('not_found'),
    200: {
      description: 'The thing.',
      content: { 'application/json': { schema: z.object({ id: z.string() }) } },
    },
    204: { description: 'Nothing.' },
  },
});

const json = (status: number, body: unknown, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
const problem = (status: number, code: string) =>
  json(
    status,
    {
      type: `${PROBLEM_TYPE_PREFIX}${code}`,
      title: 'x',
      status,
      instance: '/fake/1',
      request_id: '00000000-0000-7000-8000-000000000001',
      reason: code,
    },
    'application/problem+json',
  );

describe('violationsOf (P-0616)', () => {
  test('a response that keeps the contract has none', async () => {
    expect(await violationsOf(fakeRoute, json(200, { id: 'a' }))).toEqual([]);
    expect(await violationsOf(fakeRoute, new Response(null, { status: 204 }))).toEqual([]);
    expect(await violationsOf(fakeRoute, problem(404, 'not_found'))).toEqual([]);
  });

  test('each way to break it is named', async () => {
    expect(await violationsOf(fakeRoute, new Response(null, { status: 418 }))).toEqual([
      'undeclared',
    ]);
    expect(await violationsOf(fakeRoute, json(204, { id: 'a' }))).toEqual(['body']);
    expect(await violationsOf(fakeRoute, json(200, { id: 7 }))).toEqual(['schema:id']);
    expect(await violationsOf(fakeRoute, json(200, 'x'))).toEqual(['schema:(root)']);
    expect(
      await violationsOf(
        fakeRoute,
        new Response('{', { status: 200, headers: { 'content-type': 'application/json' } }),
      ),
    ).toEqual(['schema:(not json)']);
    expect(await violationsOf(fakeRoute, problem(404, 'gone'))).toEqual(['code:gone']);
  });

  test('streams and non-JSON bodies are not parsed', async () => {
    const stream = new Response('data: x\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    expect(await violationsOf(fakeRoute, stream)).toEqual([]);
    expect(await violationsOf(fakeRoute, json(200, 'a,b', 'text/csv'))).toEqual([]);
  });

  test('the response stays readable for the test that asked for it', async () => {
    const res = json(200, { id: 'a' });
    await violationsOf(fakeRoute, res);
    expect(await res.json()).toEqual({ id: 'a' });
  });
});

describe('the router hook (P-0616)', () => {
  let saved: ResponseCheck | undefined;
  beforeEach(() => {
    saved = installedResponseCheck();
  });
  afterEach(() => {
    installResponseCheck(saved);
  });

  test('the test preload installs the check', () => {
    expect(saved).toBeFunction();
  });

  test('a production process refuses to build a router with the check installed', () => {
    const env = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(() => createRouter()).toThrow('test-only response check');
      installResponseCheck(undefined);
      expect(() => createRouter()).not.toThrow();
    } finally {
      process.env.NODE_ENV = env;
    }
  });

  test('every response of a mounted route is checked once, a guard refusal included', async () => {
    const recording = newRecording();
    // The recording's sets drop a repeat, so the calls are counted too: the inner and the outer
    // router both see each request, and only one may check it (P-0642).
    const record = recordingCheck(recording);
    const checkedPaths: string[] = [];
    installResponseCheck((route, c) => {
      checkedPaths.push(c.req.path);
      return record(route, c);
    });
    const inner = createRouter().basePath('/v1');
    inner.on('GET', '/fake/:id', async (c, next) =>
      c.req.param('id') === 'refused' ? problemResponse(c, 'unauthenticated') : next(),
    );
    inner.openapi(fakeRoute, (c) =>
      c.req.param('id') === 'bad' ? c.json({ id: 7 } as never, 200) : c.json({ id: 'a' }, 200),
    );
    const app = createRouter();
    app.route('/', inner);
    expect((await app.request('/v1/fake/good')).status).toBe(200);
    expect((await app.request('/v1/fake/bad')).status).toBe(200);
    expect((await app.request('/v1/fake/refused')).status).toBe(401);
    expect((await app.request('/v1/nothing')).status).toBe(404);
    expect(checkedPaths).toEqual(['/v1/fake/good', '/v1/fake/bad', '/v1/fake/refused']);
    expect([...recording.exercised]).toEqual(['member GET /fake/{id}']);
    expect(Object.fromEntries(recording.violations)).toEqual({
      'member GET /fake/{id} 200 schema:id': 'GET /v1/fake/bad',
      'member GET /fake/{id} 401 undeclared': 'GET /v1/fake/refused',
    });
  });

  test('a router built with no check installed records nothing', async () => {
    installResponseCheck(undefined);
    const app = createRouter();
    app.openapi(fakeRoute, (c) => c.json({ id: 7 } as never, 200));
    const recording = newRecording();
    installResponseCheck(recordingCheck(recording));
    expect((await app.request('/fake/1')).status).toBe(200);
    expect(recording.exercised.size).toBe(0);
  });
});

describe('what the check judges (P-0616)', () => {
  test('array positions in a schema path are `*`, so a key does not depend on the data', async () => {
    const listRoute = createRoute({
      method: 'get',
      path: '/list',
      responses: {
        200: {
          description: 'A list.',
          content: {
            'application/json': {
              schema: z.object({ items: z.array(z.object({ id: z.string() })) }),
            },
          },
        },
      },
    });
    expect(await violationsOf(listRoute, json(200, { items: [{ id: 'a' }, { id: 7 }] }))).toEqual([
      'schema:items.*.id',
    ]);
  });

  test("only the contracts' routes are judged, a test's fake route never; the time is counted", async () => {
    const saved = installedResponseCheck();
    try {
      const judged = contractRoutes({ fakeRoute: { nested: fakeRoute } });
      const recording = newRecording();
      installResponseCheck(recordingCheck(recording, judged));
      const other = createRoute({ ...fakeRoute, path: '/other/{id}' });
      const app = createRouter();
      app.openapi(fakeRoute, (c) => c.json({ id: 7 } as never, 200));
      app.openapi(other, (c) => c.json({ id: 7 } as never, 200));
      await app.request('/fake/1');
      await app.request('/other/1');
      expect([...recording.violations.keys()]).toEqual(['none GET /fake/{id} 200 schema:id']);
      expect(recording.spentMs).toBeGreaterThan(0);
    } finally {
      installResponseCheck(saved);
    }
  });

  test('a contract route registered as its derived copy (P-0630) is still judged', async () => {
    const saved = installedResponseCheck();
    try {
      // Request schemas make the router register a derived copy, never the constant itself.
      const withRequest = createRoute({
        ...fakeRoute,
        path: '/derived/{id}',
        request: { params: z.object({ id: z.string() }) },
      });
      const judged = contractRoutes({ withRequest });
      const recording = newRecording();
      installResponseCheck(recordingCheck(recording, judged));
      const app = createRouter();
      app.openapi(withRequest, (c) => c.json({ id: 7 } as never, 200));
      await app.request('/derived/1');
      expect([...recording.exercised]).toEqual(['none GET /derived/{id}']);
      expect([...recording.violations.keys()]).toEqual(['none GET /derived/{id} 200 schema:id']);
    } finally {
      installResponseCheck(saved);
    }
  });
});

describe('the verdict against the baseline (P-0616)', () => {
  const recording = newRecording();
  recording.exercised.add('member GET /a');
  recording.exercised.add('member GET /b');
  recording.violations.set('member GET /a 200 schema:x', 'GET /v1/a');

  test('a violation the baseline lists passes; an unlisted one is new', () => {
    expect(verdict(recording, { 'member GET /a 200 schema:x': 'listed' })).toEqual({
      newViolations: [],
      stale: [],
    });
    expect(verdict(recording, {}).newViolations).toEqual(['member GET /a 200 schema:x']);
  });

  test('a listed violation of a reached operation that did not occur is stale', () => {
    expect(
      verdict(recording, {
        'member GET /a 200 schema:x': 'listed',
        'member GET /b 503 undeclared': 'fixed since',
        'admin GET /c 200 body': 'not reached by this run',
      }).stale,
    ).toEqual(['member GET /b 503 undeclared']);
  });

  test('a request path belongs to the surface of its longest base path', () => {
    expect(surfaceOf('/admin/v1/x')).toBe('admin');
    expect(surfaceOf('/public/v1/x')).toBe('public');
    expect(surfaceOf('/v1/x')).toBe('member');
    expect(surfaceOf('/health')).toBe('none');
  });

  test("the run's end passes when nothing changed, writes what it saw, and names what changed", () => {
    expect(() => concludeRun(recording, { 'member GET /a 200 schema:x': 'listed' })).not.toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'p0616-'));
    try {
      const out = join(dir, 'seen.json');
      expect(() => concludeRun(recording, {}, out)).toThrow(
        '1 new, 0 stale\n  new: member GET /a 200 schema:x (first: GET /v1/a)',
      );
      expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({
        exercised: ['member GET /a', 'member GET /b'],
        violations: { 'member GET /a 200 schema:x': 'GET /v1/a' },
      });
      const withStale = {
        'member GET /a 200 schema:x': 'listed',
        'member GET /b 503 undeclared': 'fixed since',
      };
      // A filtered run cannot judge a stale entry; a full run fails on it (#619).
      expect(() => concludeRun(recording, withStale)).not.toThrow();
      expect(() => concludeRun(recording, withStale, undefined, true)).toThrow(
        'fixed, remove from the baseline: member GET /b 503 undeclared',
      );
      // A new violation fails every run, filtered or full.
      expect(() => concludeRun(recording, {}, undefined, false)).toThrow('1 new');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

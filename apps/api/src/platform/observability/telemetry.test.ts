import { afterAll, describe, expect, test } from 'bun:test';
import * as Sentry from '@sentry/bun';
import { REDACTED } from '@1minitman/redaction';
import { noopRequestMetrics } from './request-metrics';
import { createSentryTelemetry, DATA_COLLECTION, noopTelemetry, scrubTelemetry } from './telemetry';
import { buildTestApp, FAKE_DSN, memoryTransport, sentSpans } from './test-support';

// Values built at run time, so they are not in the source lines Sentry may attach as context.
const EMAIL = ['member', 'example.com'].join('@');
const BEARER = ['Bearer', 'abc.def.ghi'].join(' ');
const PHONE = ['+234', '8030000000'].join('');

describe('scrubTelemetry', () => {
  test('drops sensitive fields and scrubs credentials, e-mails and query strings from text', () => {
    expect(
      scrubTelemetry({
        password: 'hunter2',
        phone_number: PHONE,
        'http.response.status_code': 200,
        'db.query.text': 'SELECT * FROM users WHERE id = $1',
        message: `failed for ${EMAIL} with ${BEARER}`,
        url: 'https://vendor.example/v1/sign?token=secret&x=1',
        path: 'GET /v1/things?email=a',
        nested: [{ access_token: 'x' }, 7, null],
      }),
    ).toEqual({
      password: REDACTED,
      phone_number: REDACTED,
      'http.response.status_code': 200,
      'db.query.text': 'SELECT * FROM users WHERE id = $1',
      message: `failed for ${REDACTED} with Bearer ${REDACTED}`,
      url: 'https://vendor.example/v1/sign',
      path: 'GET /v1/things',
      nested: [{ access_token: REDACTED }, 7, null],
    });
  });

  test('stops at a depth limit', () => {
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    expect(JSON.stringify(scrubTelemetry(deep))).toContain('[truncated]');
  });
});

// The settings themselves, written out: a change to any of them in `telemetry.ts` fails here
// (GAP-MOD00-73). The envelope cannot hold them: under Bun, Sentry attaches no frame variables and
// no user to an error whether `stackFrameVariables` and `userInfo` are on or off. The worker's
// test (`apps/worker/src/platform/reporter.test.ts`) holds its set to these same values, which is
// what keeps the two equal: an app may not import another app.
test('nothing personal is collected: every data collection setting is off', () => {
  expect(DATA_COLLECTION).toEqual({
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  });
});

test('no DSN means no telemetry', async () => {
  const telemetry = createSentryTelemetry({
    environment: 'local',
    release: '0.1.0',
    tracesSampleRate: 1,
  });
  expect(telemetry).toBe(noopTelemetry);
  const sql = { marker: true };
  expect(telemetry.instrumentSql(sql)).toBe(sql);
  expect(
    await telemetry.traceRequest({ method: 'GET', requestId: 'r', headers: {} }, () =>
      Promise.resolve(3),
    ),
  ).toBe(3);
  telemetry.captureException(new Error('ignored'), { request_id: 'r', route: '/x' });
  expect(await telemetry.flush(10)).toBe(true);
});

describe('Sentry in the API with an in-memory transport', () => {
  const sent = memoryTransport();
  // The sampling roll; under the rate (0.5) unless a test says otherwise.
  let roll = 0;
  const telemetry = createSentryTelemetry({
    dsn: FAKE_DSN,
    environment: 'staging',
    release: '1.2.3',
    tracesSampleRate: 0.5,
    transport: sent.transport,
    random: () => roll,
  });
  afterAll(() => Sentry.close(100));

  test('the client is started with the data collection settings', () => {
    expect(Sentry.getClient()?.getOptions().dataCollection).toEqual(DATA_COLLECTION);
  });

  test('a request is one http.server span named by its route, continuing the caller trace', async () => {
    const app = buildTestApp({ metrics: noopRequestMetrics, telemetry });
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const res = await app.request(`/health?email=${EMAIL}&token=secret-token`, {
      headers: {
        'sentry-trace': `${traceId}-b7ad6b7169203331-1`,
        authorization: BEARER,
        cookie: 'session=secret-cookie',
      },
    });
    expect(res.status).toBe(200);
    expect(await telemetry.flush(2_000)).toBe(true);

    const segment = sentSpans(sent.items()).find((s) => s.is_segment && s.name === 'GET /health');
    expect(segment).toBeDefined();
    expect(segment?.trace_id).toBe(traceId);
    expect(segment?.parent_span_id).toBe('b7ad6b7169203331');
    expect(segment?.attributes['sentry.op']?.value).toBe('http.server');
    expect(segment?.attributes['http.route']?.value).toBe('/health');
    expect(segment?.attributes.request_id?.value).toBe(res.headers.get('x-request-id'));

    const raw = sent.raw();
    for (const secret of [EMAIL, 'secret-token', 'abc.def.ghi', 'secret-cookie']) {
      expect(raw).not.toContain(secret);
    }
  });

  test('a caller cannot force sampling with the sentry-trace flag or baggage', async () => {
    roll = 0.9;
    try {
      const app = buildTestApp({ metrics: noopRequestMetrics, telemetry });
      const traceId = '1bf7651916cd43dd8448eb211c80319d';
      const res = await app.request('/health', {
        headers: {
          'sentry-trace': `${traceId}-b7ad6b7169203331-1`,
          baggage: `sentry-trace_id=${traceId},sentry-sampled=true,sentry-sample_rate=1,sentry-sample_rand=0.000001`,
        },
      });
      expect(res.status).toBe(200);
      expect(await telemetry.flush(2_000)).toBe(true);
      expect(sentSpans(sent.items()).some((s) => s.trace_id === traceId)).toBe(false);
    } finally {
      roll = 0;
    }
  });

  test('an error event carries the ids only: no user, headers, query, locals or e-mails', async () => {
    Sentry.addBreadcrumb({
      category: 'vendor',
      message: `called for ${EMAIL}`,
      data: { url: 'https://vendor.example/x?sig=secret-sig', password: 'hunter2', phone: PHONE },
    });
    const failing = (_email: string, _phone: string) => {
      throw new Error(`vendor refused ${EMAIL} (${BEARER})`);
    };
    try {
      failing(EMAIL, PHONE);
    } catch (error) {
      telemetry.captureException(error, { request_id: 'req-123', route: '/v1/things/:id' });
    }
    expect(await telemetry.flush(2_000)).toBe(true);

    const events = sent.items().filter((item) => 'exception' in item) as Array<{
      tags: Record<string, unknown>;
      environment: string;
      release: string;
      user?: unknown;
      breadcrumbs?: Array<{ message?: string; data?: Record<string, unknown> }>;
      exception: { values: Array<{ value: string }> };
    }>;
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.tags).toMatchObject({ request_id: 'req-123', route: '/v1/things/:id' });
    expect(event?.environment).toBe('staging');
    expect(event?.release).toBe('1.2.3');
    expect(event?.user).toBeUndefined();
    expect(event?.exception.values[0]?.value).toBe(
      `vendor refused ${REDACTED} (Bearer ${REDACTED})`,
    );
    const crumb = event?.breadcrumbs?.find((b) => b.data?.url !== undefined);
    expect(crumb?.data).toEqual({
      url: 'https://vendor.example/x',
      password: REDACTED,
      phone: REDACTED,
    });

    const raw = sent.raw();
    for (const secret of [EMAIL, PHONE, 'abc.def.ghi', 'secret-sig', 'hunter2']) {
      expect(raw).not.toContain(secret);
    }
  });
});

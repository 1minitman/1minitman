import { afterAll, describe, expect, test } from 'bun:test';
import * as Sentry from '@sentry/bun';
import { REDACTED } from '@1minitman/redaction';
import { SENTRY_DATA_COLLECTION } from '@1minitman/redaction/telemetry';
import { noopRequestMetrics } from './request-metrics';
import { createSentryTelemetry, noopTelemetry } from './telemetry';
import { buildTestApp, FAKE_DSN, memoryTransport, sentSpans } from './test-support';

// Values built at run time, so they are not in the source lines Sentry may attach as context.
const EMAIL = ['member', 'example.com'].join('@');
const BEARER = ['Bearer', 'abc.def.ghi'].join(' ');
const PHONE = ['+234', '8030000000'].join('');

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

/**
 * The release as a deploy sets it: the 40-character commit hash. A short version such as 1.2.3
 * hid that the text rule replaced it on every span (review of #109).
 */
const RELEASE = '0123456789abcdef0123456789abcdef01234567';

describe('Sentry in the API with an in-memory transport', () => {
  const sent = memoryTransport();
  // The sampling roll; under the rate (0.5) unless a test says otherwise.
  let roll = 0;
  const telemetry = createSentryTelemetry({
    dsn: FAKE_DSN,
    environment: 'staging',
    release: RELEASE,
    tracesSampleRate: 0.5,
    transport: sent.transport,
    random: () => roll,
  });
  afterAll(() => Sentry.close(100));

  // The settings and the scrubbing are one definition for the API and the worker, tested in
  // `packages/redaction` (`telemetry.test.ts`); here, that this client is started with them.
  test('the client is started with the shared data collection settings', () => {
    expect(Sentry.getClient()?.getOptions().dataCollection).toEqual(SENTRY_DATA_COLLECTION);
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
    // What names the build arrives whole on the span, as the SDK wrote it.
    expect(segment?.attributes['sentry.release']?.value).toBe(RELEASE);
    expect(segment?.attributes['sentry.environment']?.value).toBe('staging');
    expect(segment?.attributes['sentry.sdk.name']?.value).toBe('sentry.javascript.bun');
    expect(segment?.attributes['sentry.sdk.version']?.value).toMatch(/^\d+\.\d+\.\d+/);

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
      throw new Error(`vendor refused ${EMAIL} (${BEARER}) at ${PHONE} {"pin":"4821"}`);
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
      server_name?: unknown;
      modules?: unknown;
      contexts?: Record<string, unknown>;
      breadcrumbs?: Array<{ message?: string; data?: Record<string, unknown> }>;
      exception: { values: Array<{ value: string }> };
    }>;
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.tags).toMatchObject({ request_id: 'req-123', route: '/v1/things/:id' });
    expect(event?.environment).toBe('staging');
    expect(event?.release).toBe(RELEASE);
    expect(event?.user).toBeUndefined();
    // Nothing about the machine: no host name, module list, device, system or locale.
    expect(event?.server_name).toBeUndefined();
    expect(event?.modules).toBeUndefined();
    expect(Object.keys(event?.contexts ?? {}).sort()).toEqual(['runtime', 'trace']);
    expect(event?.exception.values[0]?.value).toBe(
      // The number and the value of a sensitive key inside the text go too (GAP-MOD00-75).
      `vendor refused ${REDACTED} (Bearer ${REDACTED}) at ${REDACTED} {"pin":${REDACTED}}`,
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

  // P-1088: a handled 5xx carries its reason as a tag and groups by `[reason, route]`.
  test('a handled 5xx carries the reason tag and the [reason, route] fingerprint', async () => {
    const before = sent.items().length;
    telemetry.captureException(
      new Error('dependency_unavailable: Dependency unavailable'),
      { request_id: 'req-456', route: '/v1/guard', reason: 'dependency_unavailable' },
      { fingerprint: ['dependency_unavailable', '/v1/guard'] },
    );
    expect(await telemetry.flush(2_000)).toBe(true);
    const event = sent
      .items()
      .slice(before)
      .find((item) => 'exception' in item) as
      { tags: Record<string, unknown>; fingerprint?: string[] } | undefined;
    expect(event?.tags).toMatchObject({
      request_id: 'req-456',
      route: '/v1/guard',
      reason: 'dependency_unavailable',
    });
    expect(event?.fingerprint).toEqual(['dependency_unavailable', '/v1/guard']);
  });
});

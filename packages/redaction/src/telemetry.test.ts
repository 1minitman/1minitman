import { describe, expect, test } from 'bun:test';
import { REDACTED } from './keys';
import {
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  scrubTelemetry,
  SENTRY_DATA_COLLECTION,
} from './telemetry';

// Values built at run time, as in the tests of the processes that use this.
const EMAIL = ['member', 'example.com'].join('@');
const BEARER = ['Bearer', 'abc.def.ghi'].join(' ');
const PHONE = ['+234', '8030000000'].join('');

// The settings themselves, written out: a change to any of them fails here (GAP-MOD00-73). The
// API and the worker both start Sentry with this one object, and each has a test that it does.
test('nothing personal is collected: every data collection setting is off', () => {
  expect(SENTRY_DATA_COLLECTION).toEqual({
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

describe('scrubSentryEvent', () => {
  const event = () => ({
    message: `failed for ${EMAIL}`,
    exception: { values: [{ type: 'Error', value: `vendor refused ${EMAIL} (${BEARER})` }] },
    tags: { job: 'billing.sync', job_id: 'abc', attempt: 2, request_id: 'req-1' },
    user: { id: 'u1', email: EMAIL, ip_address: '203.0.113.9' },
    server_name: 'worker-7.internal',
    modules: { hono: '4.0.0' },
    request: {
      url: 'https://api.example/v1/things?email=a',
      method: 'GET',
      cookies: { sid: 'x' },
      headers: { authorization: BEARER },
      data: { phone: PHONE },
      query_string: 'email=a',
    },
    contexts: {
      trace: { trace_id: 't1', span_id: 's1' },
      runtime: { name: 'bun', version: '1.4.5' },
      app: { app_memory: 1 },
      os: { name: 'Linux', kernel_version: '6' },
      device: { arch: 'x64', memory_size: 1 },
      culture: { locale: 'en-NG', timezone: 'Africa/Lagos' },
      cloud_resource: { 'cloud.region': 'eu' },
    },
  });

  test('scrubs the text and keeps the tags', () => {
    const out = scrubSentryEvent(event());
    expect(out.message).toBe(`failed for ${REDACTED}`);
    expect(out.exception.values[0]?.value).toBe(`vendor refused ${REDACTED} (Bearer ${REDACTED})`);
    expect(out.tags).toEqual({
      job: 'billing.sync',
      job_id: 'abc',
      attempt: 2,
      request_id: 'req-1',
    });
  });

  test('removes the user, the host name and the module list', () => {
    const out = scrubSentryEvent(event()) as Record<string, unknown>;
    expect('user' in out).toBe(false);
    expect('server_name' in out).toBe(false);
    expect('modules' in out).toBe(false);
  });

  test('keeps the address and method of a request and nothing else of it', () => {
    expect<unknown>(scrubSentryEvent(event()).request).toEqual({
      url: 'https://api.example/v1/things',
      method: 'GET',
    });
  });

  test('keeps the trace and runtime contexts and no other', () => {
    expect<unknown>(scrubSentryEvent(event()).contexts).toEqual({
      trace: { trace_id: 't1', span_id: 's1' },
      runtime: { name: 'bun', version: '1.4.5' },
    });
  });

  test('a breadcrumb is scrubbed the same way', () => {
    expect(
      scrubSentryBreadcrumb({
        category: 'vendor',
        level: 'warning',
        message: `token=abc123secret for ${EMAIL}`,
        data: { arguments: ['token=abc123secret for', EMAIL], logger: 'console', password: 'x' },
      }),
    ).toEqual({
      category: 'vendor',
      level: 'warning',
      message: `token=abc123secret for ${REDACTED}`,
      data: {
        arguments: ['token=abc123secret for', REDACTED],
        logger: 'console',
        password: REDACTED,
      },
    });
  });

  test('a console line is not kept as a breadcrumb', () => {
    expect(
      scrubSentryBreadcrumb({ category: 'console', level: 'log', message: 'job started' }),
    ).toBeNull();
    const plain: { category?: string; message: string } = { message: 'no category' };
    expect<unknown>(scrubSentryBreadcrumb(plain)).toEqual({ message: 'no category' });
  });

  test('does not change the event it is given', () => {
    const given = event();
    scrubSentryEvent(given);
    expect(given.server_name).toBe('worker-7.internal');
    expect(Object.keys(given.contexts)).toHaveLength(7);
  });
});

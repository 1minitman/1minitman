import { describe, expect, test } from 'bun:test';
import { REDACTED } from './keys';
import { redactText } from './log';
import {
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  scrubTelemetry,
  scrubTelemetryText,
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
      // The value of a `key=value` pair with a sensitive key goes too (GAP-MOD00-75).
      message: `token=${REDACTED} for ${REDACTED}`,
      data: {
        arguments: [`token=${REDACTED} for`, REDACTED],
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

// GAP-MOD00-75: the logger's text rule knows e-mail addresses and tokens only. What goes to
// Sentry also passes the clients' report rule, so a number or a secret inside a string goes too.
describe('the report text rule on the Sentry path', () => {
  // Built at run time: synthetic values, never a real number or secret.
  const PHONE = ['+234', '803', '555', '0147'].join(' ');
  const PASSWORD = ['correct', 'horse', 'battery'].join('-');

  test('a phone number in an error message is replaced', () => {
    const out = scrubSentryEvent({
      message: `SMS to ${PHONE} failed`,
      exception: { values: [{ type: 'Error', value: `vendor refused ${PHONE} twice` }] },
    });
    expect(out.message).toBe(`SMS to ${REDACTED} failed`);
    expect(out.exception.values[0]?.value).toBe(`vendor refused ${REDACTED} twice`);
    expect(JSON.stringify(out)).not.toContain('0147');
  });

  test('a secret inside a JSON string is replaced, in a breadcrumb and in extra', () => {
    const line = JSON.stringify({ email: 'x', password: PASSWORD, attempt: 2 });
    const crumb = scrubSentryBreadcrumb({ category: 'http', message: `body ${line}` });
    expect(crumb?.message).toBe(`body {"email":${REDACTED},"password":${REDACTED},"attempt":2}`);
    const out = scrubSentryEvent({ extra: { body: line, note: `api_key: ${PASSWORD}` } });
    expect(JSON.stringify(out)).not.toContain(PASSWORD);
    expect(out.extra.note).toBe(`api_key: ${REDACTED}`);
  });

  test('a card-length digit run and a long opaque run are replaced', () => {
    const out = scrubSentryEvent({
      message: `card 4242 4242 4242 4242 hash ${'a1b2c3d4'.repeat(5)}`,
    });
    expect(out.message).toBe(`card ${REDACTED} hash ${REDACTED}`);
  });

  test('identifier-like path segments are replaced in an address, not in a script address', () => {
    const out = scrubSentryEvent({
      transaction: 'GET /admin/v1/admin-sessions/0193b1f4-7c2a-7d3e-8f00-000000000001',
      exception: {
        values: [
          {
            stacktrace: {
              frames: [
                {
                  filename: '/srv/releases/20261208103000/apps/worker/src/jobs/deliver.ts',
                  abs_path: '/srv/releases/20261208103000/apps/worker/src/jobs/deliver.ts',
                  function: 'deliver',
                  lineno: 42,
                },
              ],
            },
          },
        ],
      },
    });
    expect(out.transaction).toBe('GET /admin/v1/admin-sessions/[id]');
    const frame = out.exception.values[0]?.stacktrace.frames[0];
    expect(frame).toEqual({
      filename: '/srv/releases/20261208103000/apps/worker/src/jobs/deliver.ts',
      abs_path: '/srv/releases/20261208103000/apps/worker/src/jobs/deliver.ts',
      function: 'deliver',
      lineno: 42,
    });
  });

  test('what places a fault is kept: ids named as references, the build, a date and time', () => {
    const event = {
      event_id: 'a'.repeat(16) + '1'.repeat(16),
      release: '0123456789abcdef0123456789abcdef01234567',
      environment: 'staging',
      sdk: { name: 'sentry.javascript.bun', version: '11.16.0' },
      tags: {
        job: 'notifications.deliver',
        job_id: '0193b1f4-7c2a-7d3e-8f00-000000000001',
        attempt: 2,
      },
      contexts: {
        trace: { trace_id: 'b'.repeat(16) + '2'.repeat(16), span_id: 'c1d2e3f4a5b6c7d8' },
        runtime: { name: 'bun', version: '1.4.5' },
      },
      message: 'retry scheduled at 2026-12-08 10:30:00 after 1500 ms',
    };
    expect(scrubSentryEvent(event)).toEqual(event);
  });

  test('span attributes: a query with placeholders and a status are kept, an address loses its ids', () => {
    expect(
      scrubTelemetry({
        'db.query.text': 'select "id" from "admin_sessions" where "admin_id" = $1 limit $2',
        'http.response.status_code': 200,
        'url.path': '/v1/members/0193b1f4-7c2a-7d3e-8f00-000000000001/photos',
        'messaging.message.id': '0193b1f4-7c2a-7d3e-8f00-000000000002',
      }),
    ).toEqual({
      'db.query.text': 'select "id" from "admin_sessions" where "admin_id" = $1 limit $2',
      'http.response.status_code': 200,
      'url.path': '/v1/members/[id]/photos',
      'messaging.message.id': '0193b1f4-7c2a-7d3e-8f00-000000000002',
    });
  });

  test('the build attributes of a span are kept whole, a 40-character release included', () => {
    const attributes = {
      'sentry.release': '0123456789abcdef0123456789abcdef01234567',
      'sentry.environment': 'production',
      'sentry.sdk.name': 'sentry.javascript.bun',
      'sentry.sdk.version': '11.16.0',
      'sentry.sdk.integrations': ['Dedupe', 'Fetch'],
    };
    expect(scrubTelemetry(attributes)).toEqual(attributes);
    // The same hash under a name that is not the build's is still taken for a key.
    expect(scrubTelemetry({ note: attributes['sentry.release'] })).toEqual({ note: REDACTED });
  });

  test('a known over-removal: the value after `code:` goes, a database error code included', () => {
    // `code` is a sensitive name in the report rule (a one-time code). A five-digit SQLSTATE
    // cannot be told from one by its shape, so it is replaced too; the error's type and the rest
    // of its message stay. Recorded in the review of #109 and left on the safe side.
    expect(scrubTelemetryText('insert failed, code: 23505 on admin_roles_key_key')).toBe(
      `insert failed, code: ${REDACTED} on admin_roles_key_key`,
    );
    expect(scrubTelemetryText('your code: 482913')).toBe(`your code: ${REDACTED}`);
  });

  test("the logger's own rule is unchanged: it still knows addresses and tokens only", () => {
    const text = `SMS to ${PHONE} failed for ${EMAIL} with {"password":"${PASSWORD}"}`;
    expect(redactText(text)).toBe(
      `SMS to ${PHONE} failed for ${REDACTED} with {"password":"${PASSWORD}"}`,
    );
    expect(scrubTelemetryText(text)).toBe(
      `SMS to ${REDACTED} failed for ${REDACTED} with {"password":${REDACTED}}`,
    );
  });
});

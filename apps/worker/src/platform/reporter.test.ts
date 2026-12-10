import { afterAll, expect, test } from 'bun:test';
import * as Sentry from '@sentry/bun';
import { REDACTED } from '@1minitman/redaction';
import { SENTRY_DATA_COLLECTION } from '@1minitman/redaction/telemetry';
import { createSentryReporter, noopReporter } from './reporter';

test('no DSN means no reporting', async () => {
  const reporter = createSentryReporter({ environment: 'local', release: '0.1.0' });
  expect(reporter).toBe(noopReporter);
  reporter.capture(new Error('ignored'), { job: 'a.b', job_id: '1', attempt: 0 });
  expect(await reporter.flush(10)).toBe(true);
});

const envelopes: string[] = [];
afterAll(() => Sentry.close(100));

test('an error reaches Sentry with the job tags and nothing personal', async () => {
  // Resolved by the transport when the error's envelope arrives. The test waits for that, not for
  // a length of time: how long Sentry takes to build the event depends on how busy the machine is
  // (GAP-MOD00-72).
  const delivered = Promise.withResolvers<void>();
  // Built at run time so the value is not in the source lines Sentry attaches as context.
  const userEmail = ['member', 'example.com'].join('@');
  const RELEASE = '0123456789abcdef0123456789abcdef01234567';
  // A synthetic phone number and secret, for the text rule of GAP-MOD00-75.
  const phone = ['+234', '803', '555', '0147'].join(' ');
  const secret = ['correct', 'horse', 'battery'].join('-');
  const reporter = createSentryReporter({
    dsn: 'https://publickey@sentry.example.invalid/1',
    environment: 'staging',
    // As a deploy sets it: the 40-character commit hash, which must arrive whole.
    release: RELEASE,
    transport: (options) =>
      Sentry.createTransport(options, (request) => {
        const envelope =
          typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
        envelopes.push(envelope);
        if (envelope.includes('"exception"')) delivered.resolve();
        return Promise.resolve({ statusCode: 200 });
      }),
  });
  expect(reporter).not.toBe(noopReporter);
  // The settings and the scrubbing are one definition for the API and the worker, tested in
  // `packages/redaction` (`telemetry.test.ts`); here, that this client is started with them.
  const options = Sentry.getClient()?.getOptions();
  expect(options?.dataCollection).toEqual(SENTRY_DATA_COLLECTION);
  // A breadcrumb is scrubbed when it is recorded, not only when an event carries it out: the
  // event's own scrubbing would hide a missing hook, so the hook is called here.
  expect(options?.beforeBreadcrumb?.({ category: 'vendor', message: `to ${userEmail}` })).toEqual({
    category: 'vendor',
    message: `to ${REDACTED}`,
  });
  // The address is in three places a report could carry it: a `console` line written past the
  // logger (Sentry would keep it as a breadcrumb), the error's own message, and a variable of the
  // frame that throws.
  console.info(`retrying the charge for ${userEmail}`);
  // A breadcrumb that is kept (not a console line), holding a JSON body with a secret in it.
  Sentry.addBreadcrumb({
    category: 'vendor',
    message: `sent ${JSON.stringify({ to: 'sms', password: secret })}`,
  });
  const failing = (email: string) => {
    const recipient = { email };
    throw new Error(`vendor refused ${recipient.email} at ${phone}`);
  };
  try {
    failing(userEmail);
  } catch (error) {
    reporter.capture(error, { job: 'billing.sync', job_id: 'abc', attempt: 2 });
  }
  await delivered.promise;
  // Nothing is left to send, so the flush the worker runs on shutdown reports success.
  expect(await reporter.flush(2_000)).toBe(true);

  const events = envelopes
    .flatMap((envelope) => envelope.split('\n'))
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((item) => 'exception' in item);
  expect(events).toHaveLength(1);
  const event = events[0] as {
    tags: Record<string, unknown>;
    environment: string;
    release: string;
    user?: unknown;
    server_name?: unknown;
    modules?: unknown;
    contexts?: Record<string, unknown>;
    breadcrumbs?: Array<{ category?: string; message?: string }>;
    exception: { values: Array<{ value: string }> };
  };
  expect(event.tags).toMatchObject({ job: 'billing.sync', job_id: 'abc', attempt: 2 });
  expect(event.environment).toBe('staging');
  expect(event.release).toBe(RELEASE);
  expect(event.user).toBeUndefined();
  // The message arrives with the address and the number replaced, and the console line sends
  // no breadcrumb (GAP-MOD00-74, GAP-MOD00-75).
  expect(event.exception.values[0]?.value).toBe(`vendor refused ${REDACTED} at ${REDACTED}`);
  // The one breadcrumb is the vendor one, with the secret inside its JSON replaced.
  expect(event.breadcrumbs).toMatchObject([
    { category: 'vendor', message: `sent {"to":"sms","password":${REDACTED}}` },
  ]);
  // Nothing about the machine: no host name, module list, device, system or locale.
  expect(event.server_name).toBeUndefined();
  expect(event.modules).toBeUndefined();
  expect(Object.keys(event.contexts ?? {}).sort()).toEqual(['runtime', 'trace']);
  // And the address is nowhere in what was sent.
  expect(envelopes.join('')).not.toContain(userEmail);
  // Nor the phone number or the secret (GAP-MOD00-75). Across the whole envelope, only runs a
  // random id cannot hold: the number as written, its digits, and its last seven digits.
  const sent = envelopes.join('');
  const digits = phone.replace(/\D/g, '');
  expect(sent).not.toContain(phone);
  expect(sent).not.toContain(digits);
  expect(sent).not.toContain(digits.slice(-7));
  expect(sent).not.toContain(secret);
  // A short piece of the number is checked only in the fields that carry data: a random event,
  // session, trace or span id, or a timestamp, can hold any four digits (the P-0170 flake).
  const data = stringsIn([
    (event as Record<string, unknown>).message,
    event.exception,
    (event as Record<string, unknown>).extra,
    event.contexts,
    event.breadcrumbs,
    event.user,
    event.tags,
  ]);
  expect(data.length).toBeGreaterThan(0);
  for (const value of data) {
    expect(value).not.toContain(digits.slice(-4));
    expect(value).not.toContain(secret);
  }
});

/** Keys whose values are random or clock-made, never data from the job. */
const GENERATED_KEYS = new Set([
  'event_id',
  'sid',
  'trace_id',
  'span_id',
  'parent_span_id',
  'timestamp',
  'start_timestamp',
]);

/** Every string value under `value`, skipping the generated keys. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) =>
      GENERATED_KEYS.has(key) ? [] : stringsIn(inner),
    );
  }
  return [];
}

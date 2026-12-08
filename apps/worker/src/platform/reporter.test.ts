import { afterAll, expect, test } from 'bun:test';
import * as Sentry from '@sentry/bun';
import { createSentryReporter, DATA_COLLECTION, noopReporter } from './reporter';

test('no DSN means no reporting', async () => {
  const reporter = createSentryReporter({ environment: 'local', release: '0.1.0' });
  expect(reporter).toBe(noopReporter);
  reporter.capture(new Error('ignored'), { job: 'a.b', job_id: '1', attempt: 0 });
  expect(await reporter.flush(10)).toBe(true);
});

// The settings themselves, written out: a change to any of them in `reporter.ts` fails here. The
// envelope cannot hold them (GAP-MOD00-73): under Bun, Sentry attaches no frame variables and no
// user to a worker error whether `stackFrameVariables` and `userInfo` are on or off, so the test
// below would pass with either switched on. The API's test
// (`apps/api/src/platform/observability/telemetry.test.ts`) holds its set to these same values,
// which is what keeps the two equal: an app may not import another app.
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

const envelopes: string[] = [];
afterAll(() => Sentry.close(100));

test('an error reaches Sentry with the job tags and nothing personal', async () => {
  // Resolved by the transport when the error's envelope arrives. The test waits for that, not for
  // a length of time: how long Sentry takes to build the event depends on how busy the machine is
  // (GAP-MOD00-72).
  const delivered = Promise.withResolvers<void>();
  const reporter = createSentryReporter({
    dsn: 'https://publickey@sentry.example.invalid/1',
    environment: 'staging',
    release: '1.2.3',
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
  // The client was started with those settings.
  const options = Sentry.getClient()?.getOptions();
  expect(options?.dataCollection).toEqual(DATA_COLLECTION);
  // Built at run time so the value is not in the source lines Sentry attaches as context.
  const userEmail = ['member', 'example.com'].join('@');
  // The address is held in a variable of the frame that throws, where frame variables would
  // pick it up if a runtime collected them.
  const failing = (email: string) => {
    const recipient = { email };
    if (recipient.email.length > 0) throw new Error('vendor unavailable');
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
  };
  expect(event.tags).toMatchObject({ job: 'billing.sync', job_id: 'abc', attempt: 2 });
  expect(event.environment).toBe('staging');
  expect(event.release).toBe('1.2.3');
  expect(event.user).toBeUndefined();
  // No frame variable and no user field carries the address.
  expect(envelopes.join('')).not.toContain(userEmail);
});

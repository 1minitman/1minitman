import { describe, expect, test } from 'bun:test';
import { driverCode, errorSummary, framesOnly, isQueryError } from './errors';
import { redactFields, redactText } from './log';
import { scrubSentryEvent } from './telemetry';

// P-0468: a failed query's text and parameters never reach a log line or a Sentry event, in the
// API or the worker. The query error is built as Drizzle builds it: the message is
// "Failed query: <sql>\nparams: <values>" and the driver's error is the cause.

const MARKER = 'p0468-marker-hunter2';

class PostgresError extends Error {
  override name = 'PostgresError';
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

class DrizzleQueryError extends Error {
  override name = 'DrizzleQueryError';
}

const failedQuery = () =>
  new DrizzleQueryError(
    `Failed query: insert into users (email, password_hash)\nvalues ($1, $2)\nparams: a@b.test,${MARKER}\nsecond line of a param`,
    { cause: new PostgresError(`duplicate key value (${MARKER})`, '23505') },
  );

describe('redactText: a failed query', () => {
  test('the query and every parameter are removed, a multi-line value included', () => {
    const out = redactText(failedQuery().message);
    expect(out).toBe('Failed query: [redacted]');
    expect(out).not.toContain(MARKER);
  });

  test('in a raw stack everything from the failed query on goes, frames included', () => {
    const stack = `DrizzleQueryError: Failed query: select $1\nparams: ${MARKER}\n    at queryWithCache (session.js:41:15)\n    at run (store.ts:9:3)`;
    expect(redactText(stack)).toBe('DrizzleQueryError: Failed query: [redacted]');
  });

  test('a parameter that looks like a stack frame does not end the scrub (reviewer probe, #452)', () => {
    const text = `Failed query: insert into messages (body) values ($1)\nparams: hi\n    at x (fake.ts:1:1)\n${MARKER}`;
    expect(redactText(text)).toBe('Failed query: [redacted]');
    expect(redactText(`before ${text}`)).toBe('before Failed query: [redacted]');
  });

  test('text without a failed query is left as it was', () => {
    expect(redactText('connection refused at port 5432')).toBe('connection refused at port 5432');
  });

  test('a field holding the error, its message or its stack is scrubbed', () => {
    const error = failedQuery();
    const out = JSON.stringify(
      redactFields({ error, message: error.message, stack: error.stack, nested: { e: error } }),
    );
    expect(out).not.toContain(MARKER);
  });

  test('a Sentry event carrying the error is scrubbed (message, exception value, breadcrumbs)', () => {
    const error = failedQuery();
    const event = {
      message: error.message,
      exception: { values: [{ type: 'DrizzleQueryError', value: error.message }] },
      breadcrumbs: [{ category: 'query', message: error.message }],
    };
    expect(JSON.stringify(scrubSentryEvent(event))).not.toContain(MARKER);
  });
});

describe('errorSummary', () => {
  test('a failed query: the driver code and the cause class, no message', () => {
    expect(errorSummary(failedQuery())).toEqual({
      name: 'DrizzleQueryError',
      driver: '23505',
      cause: 'PostgresError',
      query: true,
    });
  });

  test('a failed query found deeper in the chain counts too', () => {
    const wrapped = new Error('store failed', { cause: failedQuery() });
    expect(isQueryError(wrapped)).toBe(true);
    expect(errorSummary(wrapped)).toEqual({
      name: 'Error',
      driver: '23505',
      cause: 'PostgresError',
      query: true,
    });
    // Recognised by its message alone, whatever the class is called.
    expect(isQueryError(new Error('Failed query: select 1\nparams: x'))).toBe(true);
  });

  test('any other error keeps its message; a non-error is described by its type', () => {
    expect(errorSummary(new TypeError('bad input'))).toEqual({
      name: 'TypeError',
      message: 'bad input',
      query: false,
    });
    const refused = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    expect(errorSummary(refused)).toMatchObject({
      driver: 'ECONNREFUSED',
      message: 'connect failed',
    });
    expect(errorSummary('boom')).toEqual({ name: 'String', message: 'boom', query: false });
    expect(errorSummary({ cause: null })).toMatchObject({ name: 'object', query: false });
    expect(errorSummary(Object.create(null))).toMatchObject({ name: 'object', query: false });
    // An error class that keeps the generic name is named by its class.
    class WrappedError extends Error {}
    expect(errorSummary(new WrappedError('w')).name).toBe('WrappedError');
  });

  test('a cycle in the cause chain ends the walk', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(errorSummary(a)).toEqual({ name: 'Error', cause: 'Error', message: 'a', query: false });
  });
});

describe('a driver error quoting a value (postgres-js PostgresError)', () => {
  const quoted = () =>
    Object.assign(
      new PostgresError(`invalid input syntax for type integer: "${MARKER}"`, '22P02'),
      {
        detail: `Key (email)=(${MARKER}) already exists.`,
        where: `SQL function "f" statement 1: ${MARKER}`,
        hint: `try ${MARKER}`,
        severity: 'ERROR',
      },
    );

  test('on its own or as a cause: the code and the class only, no message, detail, where or hint', () => {
    expect(isQueryError(quoted())).toBe(true);
    expect(errorSummary(quoted())).toEqual({ name: 'PostgresError', driver: '22P02', query: true });
    const wrapped = new Error('store failed', { cause: quoted() });
    expect(errorSummary(wrapped)).toEqual({
      name: 'Error',
      driver: '22P02',
      cause: 'PostgresError',
      query: true,
    });
  });

  test('a field holding it, directly, nested or as a cause, writes no quoted value', () => {
    const fields = redactFields({
      error: quoted(),
      nested: { cause: new Error('store failed', { cause: quoted() }) },
    });
    expect(fields.error).toEqual({ name: 'PostgresError', driver: '22P02' });
    expect(JSON.stringify(fields)).not.toContain(MARKER);
  });
});

describe('the scrub is linear (CodeQL js/polynomial-redos)', () => {
  test('a second failed query is inside the first one’s redacted rest', () => {
    const text = `a Failed query: x\nparams: ${MARKER}\n    at f (a.ts:1:1)\nb Failed query: y\nparams: ${MARKER}`;
    expect(redactText(text)).toBe('a Failed query: [redacted]');
  });

  test('input shaped to make a backtracking pattern slow is handled at once', () => {
    const hostile = `Failed query:${'\n \t'.repeat(100_000)}${MARKER}`;
    const started = performance.now();
    expect(redactText(hostile)).toBe('Failed query: [redacted]');
    expect(performance.now() - started).toBeLessThan(500);
    const long = Object.assign(new Error(`Failed query: ${'\n  at '.repeat(100_000)}`), {});
    const begun = performance.now();
    expect(framesOnly(long)).not.toContain('Failed query');
    expect(performance.now() - begun).toBeLessThan(500);
  });
});

describe('driverCode and framesOnly', () => {
  test('the first code in the chain; none for codes of the wrong shape', () => {
    expect(driverCode(failedQuery())).toBe('23505');
    expect(driverCode(Object.assign(new Error('x'), { code: 'not a code!' }))).toBeUndefined();
    expect(driverCode(null)).toBeUndefined();
  });

  test('framesOnly cuts at the known header: genuine frames kept, a frame-shaped parameter not mistaken (reviewer probe, #452)', () => {
    const error = new Error(
      `Failed query: select $1\nparams: hi\n    at x (fake.ts:1:1)\n${MARKER}`,
    );
    error.stack = `Error: ${error.message}\n    at real (store.ts:9:3)\n    at run (send.ts:4:2)`;
    expect(framesOnly(error)).toBe('    at real (store.ts:9:3)\n    at run (send.ts:4:2)');
    // A real stack of a real error: its frames, never its message.
    const thrown = failedQuery();
    const frames = framesOnly(thrown);
    expect(frames).toBeDefined();
    expect(frames).not.toContain(MARKER);
    expect(frames!.trimStart().startsWith('at ')).toBe(true);
  });

  test('framesOnly drops a stack that does not start with the header, and a non-error', () => {
    const odd = new Error('message');
    odd.stack = `something else ${MARKER}\n    at a (b.ts:1:1)`;
    expect(framesOnly(odd)).toBeUndefined();
    const bare = new Error('');
    bare.stack = 'Error\n    at a (b.ts:1:1)';
    expect(framesOnly(bare)).toBe('    at a (b.ts:1:1)');
    const headerOnly = new Error('m');
    headerOnly.stack = 'Error: m';
    expect(framesOnly(headerOnly)).toBeUndefined();
    const noStack = new Error('m');
    noStack.stack = undefined as unknown as string;
    expect(framesOnly(noStack)).toBeUndefined();
    expect(framesOnly('a string')).toBeUndefined();
  });
});

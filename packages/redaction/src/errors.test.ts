import { describe, expect, test } from 'bun:test';
import { driverCode, errorSummary, framesOnly, frameStart, isQueryError } from './errors';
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

  test('in a stack the frames stay and the message line goes', () => {
    const stack = `DrizzleQueryError: Failed query: select $1\nparams: ${MARKER}\n    at queryWithCache (session.js:41:15)\n    at run (store.ts:9:3)`;
    const out = redactText(stack);
    expect(out).not.toContain(MARKER);
    expect(out).toContain('    at queryWithCache (session.js:41:15)\n    at run (store.ts:9:3)');
    expect(out.startsWith('DrizzleQueryError: Failed query: [redacted]\n')).toBe(true);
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

describe('the scan is linear (CodeQL js/polynomial-redos)', () => {
  test('two failed queries in one text: each scrubbed, the text between them kept', () => {
    const text = `a Failed query: x\nparams: ${MARKER}\n    at f (a.ts:1:1)\nb Failed query: y\nparams: ${MARKER}`;
    expect(redactText(text)).toBe(
      'a Failed query: [redacted]\n    at f (a.ts:1:1)\nb Failed query: [redacted]',
    );
  });

  test('frames: spaces or tabs then `at` and a space; nothing else ends a query', () => {
    expect(frameStart('x\n\tat y')).toBe(2);
    expect(frameStart('x\nat y')).toBe(-1);
    expect(frameStart('x\n  atlas y')).toBe(-1);
    expect(frameStart('x\n  at')).toBe(-1);
    expect(frameStart('x\n  at\ny')).toBe(2);
    expect(frameStart('x\n\n  at y')).toBe(3);
  });

  test('input shaped to make a backtracking pattern slow is handled at once', () => {
    const hostile = `Failed query:${'\n \t'.repeat(100_000)}${MARKER}`;
    const started = performance.now();
    const out = redactText(hostile);
    expect(performance.now() - started).toBeLessThan(500);
    expect(out).toBe('Failed query: [redacted]');
    const stack = `${'\n  '.repeat(100_000)}x`;
    const begun = performance.now();
    expect(framesOnly(stack)).toBeUndefined();
    expect(performance.now() - begun).toBeLessThan(500);
  });
});

describe('driverCode and framesOnly', () => {
  test('the first code in the chain; none for codes of the wrong shape', () => {
    expect(driverCode(failedQuery())).toBe('23505');
    expect(driverCode(Object.assign(new Error('x'), { code: 'not a code!' }))).toBeUndefined();
    expect(driverCode(null)).toBeUndefined();
  });

  test('a stack keeps only its frames', () => {
    expect(framesOnly(`E: Failed query: x\nparams: ${MARKER}\n    at a (b.ts:1:1)`)).toBe(
      '    at a (b.ts:1:1)',
    );
    expect(framesOnly('no frames here')).toBeUndefined();
    expect(framesOnly(undefined)).toBeUndefined();
  });
});

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createLogger } from '../logger';
import { requestContext } from './middleware';
import { errorHandler } from './problem';
import { createRouter } from './router';

// P-0468: a failed query whose parameter holds a marker reaches the API's error handler, and the
// marker appears in no log line: the handler logs the driver code and the cause's class, the stack
// keeps its frames only, and the logger's backstop scrubs the query from any other field.

const url = process.env.DATABASE_URL;
const MARKER = `p0468-${crypto.randomUUID().slice(0, 8)}-hunter2`;

const out = spyOn(console, 'log').mockImplementation(() => {});
const err = spyOn(console, 'error').mockImplementation(() => {});
afterEach(() => {
  out.mockClear();
  err.mockClear();
});
const written = () => [...out.mock.calls, ...err.mock.calls].map(([line]) => String(line));

describe.skipIf(!url)('a failed query in the API never logs its parameters (P-0468)', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: url!, surface: 'member', appEnv: 'local' });
  });
  afterAll(async () => {
    await database.close();
  });

  const failing = () => database.db.execute(sql`SELECT ${MARKER}::int AS n`);

  test('the error handler: 500, the code and the cause class, no marker anywhere', async () => {
    const logger = createLogger('debug', { service: 'api' });
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.get('/boom', async () => {
      await failing();
      return new Response('unreachable');
    });
    const res = await app.request('/v1/boom');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(MARKER);
    const lines = written();
    expect(lines.join('\n')).not.toContain(MARKER);
    const line = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.message === 'unhandled error');
    expect(line).toMatchObject({
      error: 'DrizzleQueryError',
      driver: '22P02',
      cause: 'PostgresError',
    });
    expect(String(line!.stack)).toMatch(/^\s+at /);
  });

  test('a driver error quoting the value (invalid input syntax), thrown bare: the code only', async () => {
    const raw = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      const error = await raw`SELECT ${MARKER}::int AS n`.then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(error!.name).toBe('PostgresError');
      expect(error!.message).toContain(MARKER);
      const logger = createLogger('debug', { service: 'api' });
      const app = createRouter().basePath('/v1');
      app.use('*', requestContext(logger));
      app.onError(errorHandler);
      app.get('/bare', () => {
        throw error!;
      });
      expect((await app.request('/v1/bare')).status).toBe(500);
      logger.error('store failed', { raw: error, wrapped: new Error('x', { cause: error }) });
      const lines = written();
      expect(lines.join('\n')).not.toContain(MARKER);
      const line = lines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((l) => l.message === 'unhandled error');
      expect(line).toMatchObject({ error: 'PostgresError', driver: '22P02' });
    } finally {
      await raw.end();
    }
  });

  test('any other logger path: the error, its message or its stack passed as fields', async () => {
    const logger = createLogger('debug', { service: 'api' });
    const error = await failing().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error!.message).toContain(MARKER);
    logger.error('store failed', { error: error!.message, stack: error!.stack, raw: error });
    logger.warn(`retrying after ${error!.message}`);
    expect(written().join('\n')).not.toContain(MARKER);
  });
});

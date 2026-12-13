import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { createLogger, errorLabel } from './logger';

// P-0468: in the worker, a failed query whose parameter holds a marker is labelled by its driver
// code (the whole cause chain walked), and the marker appears in no log line even when the error,
// its message or its stack is passed as a field.

const url = process.env.WORKER_DATABASE_URL;
const MARKER = `p0468-${crypto.randomUUID().slice(0, 8)}-hunter2`;

const out = spyOn(console, 'log').mockImplementation(() => {});
const err = spyOn(console, 'error').mockImplementation(() => {});
afterEach(() => {
  out.mockClear();
  err.mockClear();
});

describe.skipIf(!url)('a failed query in the worker never logs its parameters (P-0468)', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: url!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    await database.close();
  });

  test('errorLabel names the driver code; no field carries the marker', async () => {
    const error = await database.db.execute(sql`SELECT ${MARKER}::int AS n`).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error!.message).toContain(MARKER);
    expect(errorLabel(error)).toBe('22P02');
    expect(errorLabel(new Error('wrapped', { cause: error }))).toBe('22P02');
    const logger = createLogger('debug', { service: 'worker' });
    logger.error('job failed', { error: errorLabel(error), raw: error, stack: error!.stack });
    logger.error(`job failed: ${error!.message}`);
    const lines = [...out.mock.calls, ...err.mock.calls].map(([line]) => String(line));
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toContain(MARKER);
  });
});

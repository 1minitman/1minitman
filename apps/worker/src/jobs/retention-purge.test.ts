import { describe, expect, test } from 'bun:test';
import { recordingLogger, unusedDatabase } from '../platform/test-support';
import type { RetentionPart } from '../retention/parts';
import { createRetentionPurge } from './retention-purge';

const part = (name: string, run: RetentionPart['run']): RetentionPart => ({
  name,
  owner: 'MOD-04',
  run,
});

describe('retention.purge (TRX-207)', () => {
  test('runs every part in order and logs its counts', async () => {
    const order: string[] = [];
    const logger = recordingLogger();
    await createRetentionPurge([
      part('a', () => (order.push('a'), Promise.resolve({ assets: 2 }))),
      part('b', () => (order.push('b'), Promise.resolve({ rows: 0 }))),
    ]).handle({}, { database: unusedDatabase, logger });
    expect(order).toEqual(['a', 'b']);
    expect(logger.lines).toEqual([
      { level: 'info', message: 'retention.purge part done', fields: { part: 'a', assets: 2 } },
      { level: 'info', message: 'retention.purge part done', fields: { part: 'b', rows: 0 } },
    ]);
  });

  test('a failing part does not stop the others, and the job then fails for a retry', async () => {
    const order: string[] = [];
    const logger = recordingLogger();
    const job = createRetentionPurge([
      part('a', () => Promise.reject(new TypeError('object store down'))),
      part('b', () => (order.push('b'), Promise.resolve({}))),
    ]);
    await expect(job.handle({}, { database: unusedDatabase, logger })).rejects.toThrow(
      'retention.purge: parts failed: a (TypeError)',
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['b']);
    expect(logger.lines[0]).toMatchObject({
      level: 'error',
      fields: { part: 'a', error: 'TypeError' },
    });
  });

  test('logs and throws the error label, never the raw message (P-1320, P-1328)', async () => {
    const canary = 'canary.member@example.com +447700900123';
    const logger = recordingLogger();
    const driverError = Object.assign(new Error(`duplicate key value (${canary})`), {
      code: '23505',
    });
    const job = createRetentionPurge([
      part('driver', () => Promise.reject(new Error('failed query', { cause: driverError }))),
      part('plain', () => Promise.reject(new RangeError(`bad row ${canary}`))),
    ]);
    const thrown = await job.handle({}, { database: unusedDatabase, logger }).then(
      () => null,
      (error: unknown) => error,
    );
    // P-1328: the thrown error (what Sentry shows) names each failed part with its label only.
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(
      'retention.purge: parts failed: driver (23505), plain (RangeError)',
    );
    const reported = `${(thrown as Error).message}\n${(thrown as Error).stack ?? ''}`;
    expect(reported).not.toContain('canary.member@example.com');
    expect(reported).not.toContain('447700900123');
    expect((thrown as Error).cause).toBeUndefined();
    expect(logger.lines.map((line) => line.fields)).toEqual([
      { part: 'driver', error: '23505' },
      { part: 'plain', error: 'RangeError' },
    ]);
    const logged = JSON.stringify(logger.lines);
    expect(logged).not.toContain('canary.member@example.com');
    expect(logged).not.toContain('447700900123');
  });

  test('stops between parts once aborted', async () => {
    const order: string[] = [];
    const controller = new AbortController();
    await createRetentionPurge([
      part('a', () => (order.push('a'), controller.abort(), Promise.resolve({}))),
      part('b', () => (order.push('b'), Promise.resolve({}))),
    ]).handle(
      {},
      { database: unusedDatabase, logger: recordingLogger(), signal: controller.signal },
    );
    expect(order).toEqual(['a']);
  });

  test('P-1333 (GAP-MOD16-56): completes with the rows each part maps to its rules, summed per rule', async () => {
    const output = await createRetentionPurge([
      {
        ...part('a', () => Promise.resolve({ assets: 2, held: 7 })),
        rules: ['media_soft_deleted'],
        rowsByRule: (counts) => ({ media_soft_deleted: counts.assets ?? 0 }),
      },
      {
        ...part('b', () => Promise.resolve({ tickets: 4, votes: 3 })),
        rules: ['support', 'help_article_votes'],
        rowsByRule: (counts) => ({
          support: counts.tickets ?? 0,
          help_article_votes: counts.votes ?? 0,
        }),
      },
      {
        ...part('c', () => Promise.resolve({ more: 5 })),
        rules: ['media_soft_deleted'],
        rowsByRule: (counts) => ({ media_soft_deleted: counts.more ?? 0 }),
      },
    ]).handle({}, { database: unusedDatabase, logger: recordingLogger() });
    expect(output).toEqual({
      rows_affected: { media_soft_deleted: 7, support: 4, help_article_votes: 3 },
    });
  });

  test('P-1333: a part without rowsByRule contributes nothing, whatever its counts and rules', async () => {
    const output = await createRetentionPurge([
      { ...part('a', () => Promise.resolve({ rows: 9 })), rules: ['support'] },
      part('b', () => Promise.resolve({ rows: 4 })),
      {
        ...part('c', () => Promise.resolve({ rows: 2 })),
        rules: ['newsletter'],
        rowsByRule: () => ({ newsletter: 2 }),
      },
    ]).handle({}, { database: unusedDatabase, logger: recordingLogger() });
    expect(output).toEqual({ rows_affected: { newsletter: 2 } });
  });

  test('P-1333: a non-integer or negative value from rowsByRule is ignored', async () => {
    const output = await createRetentionPurge([
      {
        ...part('a', () => Promise.resolve({})),
        rules: ['a', 'b', 'c', 'd', 'e', 'f'],
        rowsByRule: () => ({
          a: 1.5,
          b: -1,
          c: Number.NaN,
          d: Number.POSITIVE_INFINITY,
          e: '3' as unknown as number,
          f: 0,
        }),
      },
      {
        ...part('b', () => Promise.resolve({})),
        rules: ['a'],
        rowsByRule: () => ({ a: 2 }),
      },
    ]).handle({}, { database: unusedDatabase, logger: recordingLogger() });
    expect(output).toEqual({ rows_affected: { a: 2, f: 0 } });
  });

  test('part names must be unique', () => {
    const noop = () => Promise.resolve({});
    expect(() => createRetentionPurge([part('a', noop), part('a', noop)])).toThrow('unique');
  });
});

import { describe, expect, test } from 'bun:test';
import { recordingLogger, unusedDatabase } from '../platform/test-support';
import type { RetentionPart } from '../retention/parts';
import { createRetentionPurge, rowsOf } from './retention-purge';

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

  test('P-1333 (GAP-MOD16-56): completes with the rows affected per registry rule, each part counted for every rule it enforces', async () => {
    const output = await createRetentionPurge([
      {
        ...part('a', () => Promise.resolve({ assets: 2, answers: 3 })),
        rules: ['media_soft_deleted'],
      },
      {
        ...part('b', () => Promise.resolve({ rows: 4 })),
        rules: ['support', 'media_soft_deleted'],
      },
      // A part with no rules counts for none; one that removed nothing reports 0.
      part('c', () => Promise.resolve({ rows: 9 })),
      { ...part('d', () => Promise.resolve({})), rules: ['newsletter'] },
    ]).handle({}, { database: unusedDatabase, logger: recordingLogger() });
    expect(output).toEqual({ rows_affected: { media_soft_deleted: 9, support: 4, newsletter: 0 } });
  });

  test('rowsOf adds every finite count and ignores the rest', () => {
    expect(rowsOf({ a: 2, b: 3 })).toBe(5);
    expect(rowsOf({ a: 2, note: 'x', bad: Number.NaN, n: null })).toBe(2);
    expect(rowsOf(undefined)).toBe(0);
    expect(rowsOf({})).toBe(0);
  });

  test('part names must be unique', () => {
    const noop = () => Promise.resolve({});
    expect(() => createRetentionPurge([part('a', noop), part('a', noop)])).toThrow('unique');
  });
});

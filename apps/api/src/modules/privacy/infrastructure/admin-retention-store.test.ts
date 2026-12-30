import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import {
  createAdminRetentionReads,
  RETENTION_CHECKS,
  rowsAffectedOf,
} from './admin-retention-store';

// The A36 Retention and Biometrics reads without a database (P-0704): a queue that cannot be read
// answers `runs_available` false and no runs, as A31 does; another error is not hidden; a filed
// NDPC registration is answered field by field.

/** A database whose every call answers from `answer`, in call order. */
const fake = (answer: (call: number) => unknown): Database => {
  let call = 0;
  return {
    db: {
      execute: () => {
        const n = (call += 1);
        try {
          return Promise.resolve(answer(n));
        } catch (error) {
          return Promise.reject(error);
        }
      },
    },
  } as unknown as Database;
};

const relationMissing = Object.assign(new Error('relation "pgboss.job" does not exist'), {
  cause: { code: '42P01' },
});

describe('the retention read', () => {
  test('a queue that cannot be read: runs_available false, every run and failure count null', async () => {
    const reads = createAdminRetentionReads(
      fake((n) => {
        if (n === 1) return [{ name: 'retention.purge', schedule: 'daily', cron: '30 3 * * *' }];
        if (n === 2 || n === 3) throw relationMissing;
        return [{ n: 0 }];
      }),
      () => new Date('2026-12-20T10:00:00Z'),
    );
    const read = await reads.retention();
    expect(read.runs_available).toBe(false);
    const jobs = read.rules.flatMap((rule) => rule.jobs);
    expect(jobs.every((job) => job.last_run === null && job.failures_7d === null)).toBe(true);
    const purge = jobs.find((job) => job.name === 'retention.purge')!;
    expect(purge).toMatchObject({ cron: '30 3 * * *', next_run: '2026-12-21T03:30:00.000Z' });
    expect(read.checks.map((c) => [c.id, c.result])).toEqual(
      RETENTION_CHECKS.map((c) => [c.id, 'pass']),
    );
  });

  test('any other error reading the queue is not hidden (review of #710)', async () => {
    // Only the two queue reads fail, with a code that is not a missing queue; everything else answers.
    const reads = createAdminRetentionReads(
      fake((n) => {
        if (n === 2 || n === 3) {
          throw Object.assign(new Error('internal error'), { cause: { code: 'XX000' } });
        }
        return n === 1 ? [] : [{ n: 0 }];
      }),
    );
    await expect(reads.retention()).rejects.toThrow('internal error');
  });
});

describe('rows affected (P-1333, GAP-MOD16-56)', () => {
  test("a completed run's stored count for the rule; null for anything else", () => {
    const done = { state: 'completed', output: { rows_affected: { support: 7, newsletter: 0 } } };
    expect(rowsAffectedOf(done, 'support')).toBe(7);
    expect(rowsAffectedOf(done, 'newsletter')).toBe(0);
    // Not counted by the run (a part that failed, or a job that records no counts yet).
    expect(rowsAffectedOf(done, 'messages')).toBeNull();
    expect(rowsAffectedOf({ state: 'completed', output: null }, 'support')).toBeNull();
    // A run that did not complete says nothing about rows.
    expect(rowsAffectedOf({ ...done, state: 'failed' }, 'support')).toBeNull();
    expect(rowsAffectedOf({ ...done, state: 'active' }, 'support')).toBeNull();
    // Only whole non-negative counts, and only the rule's own key.
    expect(
      rowsAffectedOf({ state: 'completed', output: { rows_affected: { support: -1 } } }, 'support'),
    ).toBeNull();
    expect(
      rowsAffectedOf(
        { state: 'completed', output: { rows_affected: { support: '3' } } },
        'support',
      ),
    ).toBeNull();
    expect(rowsAffectedOf(done, 'constructor')).toBeNull();
  });
});

describe('the biometrics read', () => {
  test('a filed NDPC registration is answered field by field; a non-text field is null', async () => {
    const reads = createAdminRetentionReads(
      fake(() => [
        {
          active: 3,
          deleted: 2,
          retained: 1,
          withdrawals: 2,
          completed: 1,
          awaiting: 4,
          ndpc: { reference: 'NDPC-SYNTHETIC-1', filed_at: '2026-12-01', tier: 7 },
        },
      ]),
    );
    expect(await reads.biometrics()).toEqual({
      templates: { active: 3, deleted: 2, retained_for_ban: 1 },
      withdrawals_30d: { total: 2, completed: 1 },
      sessions_awaiting_video_deletion: 4,
      ndpc_registration: { reference: 'NDPC-SYNTHETIC-1', filed_at: '2026-12-01', tier: null },
    });
  });
});

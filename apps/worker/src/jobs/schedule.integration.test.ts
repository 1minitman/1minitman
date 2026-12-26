import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl } from '../platform/test-database';
import { jobs } from './index';
import { pendingJobs } from './pending';

// P-1062 (TRX-838): the runner schedules a job only when its `worker_jobs` row is active and has a
// cron (platform/runner.ts); a row with neither cron nor a trigger elsewhere never runs.
// `intro.audio.purge` and `restrictions.expire` sat like that from the baseline until 0313 (P-1062). Every
// active row now has a cron, is started by an event (each named below with what starts it), or is
// a pending job with no handler yet. The lists cannot go stale.

/** Active jobs with no cron, each with what starts it instead. */
export const EVENT_DRIVEN: Readonly<Record<string, string>> = {
  'liveness.template': 'queued when a liveness check passes (verification)',
  'media.process': 'the processing row is the job: media/poller.ts takes it after upload complete',
  'media.transcribe': 'queued by media.process for a voice upload',
  'privacy_evidence.process': 'the processing row is the job, after its upload completes',
  'waitlist.notify_launch': 'on demand, an approved run-now from A29',
};

describe.skipIf(!databaseTestsReady || !migrationUrl)('worker job schedules (P-1062)', () => {
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  afterAll(async () => {
    await owner.end();
  });
  const pending = new Set(pendingJobs.map((job) => job.name));

  test('every active job has a cron, or is event-driven, or is pending with no handler yet', async () => {
    const rows = await owner<{ name: string }[]>`
      SELECT name FROM worker_jobs WHERE is_active AND cron IS NULL ORDER BY name`;
    const unscheduled = rows
      .map((row) => row.name)
      .filter((name) => !(name in EVENT_DRIVEN) && !pending.has(name));
    expect(unscheduled).toEqual([]);
  });

  test('the event-driven list names only active, handled jobs with no cron', async () => {
    const rows = await owner<{ name: string; cron: string | null; is_active: boolean }[]>`
      SELECT name, cron, is_active FROM worker_jobs WHERE name = ANY(${Object.keys(EVENT_DRIVEN)})`;
    const handled = new Set(jobs.map((job) => job.name));
    expect(
      Object.keys(EVENT_DRIVEN).filter(
        (name) =>
          !rows.some((row) => row.name === name && row.is_active && row.cron === null) ||
          (!handled.has(name) && name !== 'media.process' && name !== 'waitlist.notify_launch'),
      ),
    ).toEqual([]);
  });

  test('every active job with a cron has a handler, or is pending (review of #1025)', async () => {
    const rows = await owner<{ name: string }[]>`
      SELECT name FROM worker_jobs WHERE is_active AND cron IS NOT NULL ORDER BY name`;
    const handled = new Set(jobs.map((job) => job.name));
    expect(
      rows.map((row) => row.name).filter((name) => !handled.has(name) && !pending.has(name)),
    ).toEqual([]);
  });

  test('0313 schedules intro voice notes daily and expiring sanctions every 15 minutes', async () => {
    const rows = await owner<{ name: string; cron: string | null }[]>`
      SELECT name, cron FROM worker_jobs
       WHERE name IN ('intro.audio.purge', 'restrictions.expire')
       ORDER BY name`;
    expect([...rows]).toEqual([
      { name: 'intro.audio.purge', cron: '25 3 * * *' },
      { name: 'restrictions.expire', cron: '*/15 * * * *' },
    ]);
  });
});

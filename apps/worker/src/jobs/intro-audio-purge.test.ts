import { expect, test } from 'bun:test';
import { runAttempt } from '../platform/attempt';
import { defineJob } from '../platform/job';
import { catalogueRow, fakeDeps, recordingLogger, unusedDatabase } from '../platform/test-support';
import { createIntroAudioPurge } from './intro-audio-purge';
import { jobs } from './index';

// intro.audio.purge without media settings (MOD-08-WRK-02, TRX-269; GAP-MOD08-46): only this job
// is affected. The worker's job list builds without them (start-up reads no media setting), and the
// job itself is skipped in `local` and fails elsewhere, naming the settings, never their values.
// The database is never reached.

const missing = () => ({
  ok: false as const,
  missing: ['R2_BUCKET_QUARANTINE', 'R2_BUCKET_ORIGINALS'],
});

test('the job list builds without reading a media setting: the storage is read when a run starts', () => {
  expect(jobs.map((job) => job.name)).toContain('intro.audio.purge');
});

test('unset in local: skipped with a warning naming the settings; nothing is read', async () => {
  const logger = recordingLogger();
  await createIntroAudioPurge({ storage: missing, appEnv: 'local' }).handle(
    {},
    { database: unusedDatabase, logger },
  );
  expect(logger.lines).toEqual([
    {
      level: 'warn',
      message: 'intro.audio.purge skipped: not configured',
      fields: { missing: ['R2_BUCKET_QUARANTINE', 'R2_BUCKET_ORIGINALS'] },
    },
  ]);
});

test('unset outside local: this job fails, naming the settings, never their values', async () => {
  const logger = recordingLogger();
  await expect(
    createIntroAudioPurge({ storage: missing, appEnv: 'staging' }).handle(
      {},
      { database: unusedDatabase, logger },
    ),
  ).rejects.toThrow(
    'intro.audio.purge is not configured: set R2_BUCKET_QUARANTINE, R2_BUCKET_ORIGINALS',
  );
});

test('through the runner: this job’s attempt fails, and another job on the same worker still completes', async () => {
  const purge = createIntroAudioPurge({ storage: missing, appEnv: 'staging' });
  let ran = 0;
  const other = defineJob({
    name: 'test.other',
    handle: () => {
      ran += 1;
      return Promise.resolve();
    },
  });
  const { deps, logger } = fakeDeps([catalogueRow(purge.name), catalogueRow(other.name)]);
  const attempt = { id: 'job-1', data: {}, retryCount: 0, retryLimit: 2 };
  expect(await runAttempt(purge, attempt, deps)).toEqual({ status: 'failed', outcome: 'retry' });
  expect(await runAttempt(other, { ...attempt, id: 'job-2' }, deps)).toEqual({
    status: 'completed',
    outcome: 'done',
  });
  expect(ran).toBe(1);
  expect(JSON.stringify(logger.lines)).not.toContain('synthetic');
});

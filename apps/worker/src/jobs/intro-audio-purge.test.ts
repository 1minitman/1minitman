import { expect, test } from 'bun:test';
import { runAttempt } from '../platform/attempt';
import { defineJob } from '../platform/job';
import { catalogueRow, fakeDeps, recordingLogger, unusedDatabase } from '../platform/test-support';
import type { MediaBucket } from '../media/storage';
import { createIntroAudioPurge, purgeIntroBatch } from './intro-audio-purge';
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
  const output = await createIntroAudioPurge({ storage: missing, appEnv: 'local' }).handle(
    {},
    { database: unusedDatabase, logger },
  );
  // P-1336: nothing purged, so no rule is counted.
  expect(output).toEqual({ rows_affected: {} });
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

test('the variants bucket is called: a purge deletes the renditions as well as the upload (P-1054)', async () => {
  const deletes: string[] = [];
  const store = {
    delete: (bucket: MediaBucket, key: string) => {
      deletes.push(`${bucket}/${key}`);
      return Promise.resolve();
    },
  };
  const calls: string[] = [];
  const tx = Object.assign(
    (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      calls.push(text);
      if (text.includes('claim_intro_purge')) {
        return Promise.resolve([{ o_ids: ['m1'], o_storage_keys: ['u/a/m/upload'], o_held: 0 }]);
      }
      if (text.includes('FROM media_assets')) {
        return Promise.resolve([
          {
            variants: JSON.stringify({ review: { key: 'u/a/m/original.ogg', mime: 'audio/ogg' } }),
          },
        ]);
      }
      return Promise.resolve([{ o_messages: 1, o_media: 1 }]);
    },
    { array: (values: unknown[]) => values },
  );
  const outcome = await purgeIntroBatch(tx as never, store, 25);
  expect(deletes).toEqual([
    'quarantine/u/a/m/upload',
    'originals/u/a/m/upload',
    'variants/u/a/m/original.ogg',
  ]);
  expect(outcome).toMatchObject({ claimed: 1, messages: 1, media: 1, objects: 3 });
});

test('a run resolves with the intro messages it deleted, by registry rule (P-1336)', async () => {
  const store = { delete: () => Promise.resolve() };
  const tx = Object.assign(
    (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes('claim_intro_purge')) {
        return Promise.resolve([
          { o_ids: ['m1', 'm2'], o_storage_keys: ['u/a/m/upload'], o_held: 0 },
        ]);
      }
      if (text.includes('FROM media_assets')) return Promise.resolve([{ variants: null }]);
      return Promise.resolve([{ o_messages: 2, o_media: 1 }]);
    },
    { array: (values: unknown[]) => values },
  );
  const database = { sql: { begin: (run: (t: typeof tx) => unknown) => run(tx) } };
  const output = await createIntroAudioPurge({
    storage: () => ({ ok: true as const, store }),
    appEnv: 'staging',
  }).handle({}, { database: database as never, logger: recordingLogger() });
  expect(output).toEqual({ rows_affected: { intro_voice_notes: 2 } });
});

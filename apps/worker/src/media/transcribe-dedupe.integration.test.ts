import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sha256Hex } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import { PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { createMediaTranscribe, MEDIA_TRANSCRIBE_JOB } from '../jobs/media-transcribe';
import { queuePolicy } from '../platform/runner';
import { databaseTestsReady, migrationUrl, queueUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { MediaStorage } from './settings';
import { pollTranscriptions } from './transcribe-poller';
import type { Transcriber } from './transcriber';

// P-1025 (TRX-801): the transcription poller against a real pg-boss queue of the production
// policy (`standard`). A row waiting for its transcript is queued once however often the poller
// passes; while its job is active, a pass queues at most one more, and that one ends at the
// handler's guard without calling the vendor. The asset is this run's own: every assertion is
// about its key, since the suites share one queue database.

// P-1053: the handler hashes the recording before the vendor is called; since P-1054 it is the
// `review` rendition in the variants bucket, against the SHA-256 recorded with it.
const s3 = startLocalS3();
const RECORDING = new TextEncoder().encode('OggSdedup');
const target = {
  endpoint: s3.endpoint,
  credentials: { ...s3.credentials, region: 'auto' },
};
const storage = (): MediaStorage => ({
  ok: true,
  targets: {
    quarantine: { ...target, bucket: 'media-quarantine' },
    originals: { ...target, bucket: 'media-originals' },
    variants: { ...target, bucket: 'media-variants' },
  },
});

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'the transcription poller on a real queue (P-1025)',
  () => {
    let worker: Database;
    let boss: PgBoss;
    let started = false;
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const run = crypto.randomUUID().slice(0, 8);
    let member = '';
    let media = '';

    beforeAll(async () => {
      worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
      const [user] = await owner<{ id: string }[]>`
        INSERT INTO users (email, first_name, status, onboarding_step, locale)
        VALUES (${`dedupe.${run}@example.test`}, 'Synthetic', 'active', 10, 'en')
        RETURNING id::text AS id`;
      member = user!.id;
      const review = `u/${member}/${run}/original.ogg`;
      s3.seed('media-variants', review, RECORDING, 'audio/ogg');
      const variants = {
        review: {
          key: review,
          mime: 'audio/ogg',
          bytes: RECORDING.length,
          sha256: sha256Hex(RECORDING),
        },
      };
      const [asset] = await owner<{ id: string }[]>`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                                  moderation_status, sha256, variants)
        VALUES (${member}::uuid, 'chat_voice', ${`u/${member}/${run}/voice`}, 'audio/ogg',
                ${RECORDING.length}, 4000, 'active', 'approved',
                decode(${sha256Hex(RECORDING)}, 'hex'), ${JSON.stringify(variants)}::text::jsonb)
        RETURNING id::text AS id`;
      media = asset!.id;
      boss = new PgBoss({
        connectionString: queueUrl ?? '',
        createSchema: false,
        schedule: false,
        supervise: false,
      });
      await boss.start();
      started = true;
      // As the runner creates it: the production policy (`standard`), not a deduplicating one.
      if (!(await boss.getQueue(MEDIA_TRANSCRIBE_JOB))) {
        await boss.createQueue(
          MEDIA_TRANSCRIBE_JOB,
          queuePolicy({}, { retryLimit: 2, retryDelaySeconds: 1 }),
        );
      }
    });

    afterAll(async () => {
      if (started) {
        const ours = await boss.findJobs(MEDIA_TRANSCRIBE_JOB, { key: media });
        for (const job of ours) await boss.deleteJob(MEDIA_TRANSCRIBE_JOB, job.id);
        await boss.stop({ graceful: false, timeout: 2_000 });
      }
      await owner`DELETE FROM media_assets WHERE id = ${media}::uuid`;
      await owner`DELETE FROM users WHERE id = ${member}::uuid`;
      await owner.end();
      await worker.close();
      await s3.stop();
    });

    /** This asset's jobs that are waiting (not yet fetched). */
    const waiting = async () =>
      (await boss.findJobs(MEDIA_TRANSCRIBE_JOB, { key: media, queued: true })).length;

    test('two passes queue one job; while it is active one more at most; that one ends at the guard: the vendor is called once', async () => {
      const queue = await boss.getQueue(MEDIA_TRANSCRIBE_JOB);
      expect(queue?.policy).toBe('standard');
      let calls = 0;
      const transcriber: Transcriber = {
        name: 'counting',
        transcribe: () => {
          calls += 1;
          return Promise.resolve({ text: `hello ${calls}`, language: 'en' });
        },
      };
      const handler = createMediaTranscribe({ storage, transcriber, appEnv: 'test' });
      const context = () => ({ database: worker, logger: recordingLogger() });

      await pollTranscriptions({ database: worker, queue: boss, batchSize: 1000 });
      await pollTranscriptions({ database: worker, queue: boss, batchSize: 1000 });
      expect(await waiting()).toBe(1);

      // The job is taken (active); two more passes add one waiting job, not two.
      const fetched = await boss.fetch<{ media_id: string }>(MEDIA_TRANSCRIBE_JOB, {
        batchSize: 1000,
      });
      const first = fetched.find((job) => job.data.media_id === media);
      expect(first).toBeDefined();
      await pollTranscriptions({ database: worker, queue: boss, batchSize: 1000 });
      await pollTranscriptions({ database: worker, queue: boss, batchSize: 1000 });
      expect(await waiting()).toBe(1);

      // The active job transcribes; the one queued meanwhile ends at the guard.
      await handler.handle(first!.data, context());
      const again = (
        await boss.fetch<{ media_id: string }>(MEDIA_TRANSCRIBE_JOB, { batchSize: 1000 })
      ).find((job) => job.data.media_id === media);
      expect(again).toBeDefined();
      await handler.handle(again!.data, context());
      expect(calls).toBe(1);
      const [row] = await owner<{ transcript: string | null }[]>`
        SELECT transcript FROM media_assets WHERE id = ${media}::uuid`;
      expect(row!.transcript).toBe('hello 1');
      // Transcribed: no pass queues it again.
      await pollTranscriptions({ database: worker, queue: boss, batchSize: 1000 });
      expect(await waiting()).toBe(0);
    });
  },
);

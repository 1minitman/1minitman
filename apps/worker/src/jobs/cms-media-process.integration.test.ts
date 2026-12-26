import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sha256Hex } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { placeholderProviders } from '../media/placeholders';
import type { MediaProviders } from '../media/ports';
import type { MediaStorage } from '../media/settings';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger, recordingNotifier } from '../platform/test-support';
import {
  BACKOFF_MINUTES,
  cmsRenditionKey,
  createCmsMediaProcess,
  MAX_ATTEMPTS,
  signatureMatches,
} from './cms-media-process';

// `cms.media.process` (MOD-15-WRK-01b, P-0857; TRX-631) on PostgreSQL and a local S3: an image is
// re-encoded through the transcoder port (metadata stripped) into the variants bucket and marked
// processed; a video or PDF has its signature checked; a failure records a code and backs off, and
// the third gives up with one alert; production's placeholder fails closed; no storage, no work.

const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('cms.media.process on PostgreSQL and S3 (P-0857)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const s3 = startLocalS3();
  const made: string[] = [];
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const storage = (): MediaStorage => ({
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
  });
  // A JPEG with an APP1 (EXIF) segment, and the same without it.
  const JPEG = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9,
  ]);
  const STRIPPED = Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9]);
  const PDF = new TextEncoder().encode('%PDF-1.7 synthetic');
  const MP4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await owner`DELETE FROM media_library WHERE id = ANY(${made}::uuid[])`;
    await Promise.all([worker.close(), owner.end()]);
    await s3.stop();
  });

  /** A ready library item whose file is in quarantine (unless `file` is null). */
  const item = async (kind: string, mime: string, name: string, file: Uint8Array | null) => {
    const id = crypto.randomUUID();
    const key = `cms/${id}/${name}`;
    // With the SHA-256 the API's complete check recorded (P-1053: the job hashes against it).
    await owner`
      INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                 licence_ref, status, sha256)
      VALUES (${id}::uuid, ${key}, ${kind}, ${mime}, ${file?.length ?? 1}, 'alt.synthetic', 'owned',
              'LOG-1', 'ready', ${file ? sha256Hex(file) : null})`;
    made.push(id);
    if (file) s3.seed('media-quarantine', key, file, mime);
    return id;
  };
  const state = async (id: string) => {
    const [row] = await owner<
      {
        processed: boolean;
        attempts: number;
        last_error: string | null;
        waits: boolean;
        renditions: { key: string; mime: string; bytes: number }[];
      }[]
    >`
      SELECT processed_at IS NOT NULL AS processed, processing_attempts AS attempts, last_error,
             next_attempt_at > now() AS waits, renditions
        FROM media_library WHERE id = ${id}::uuid`;
    return row!;
  };
  const run = async (ids: string[], options: { providers?: MediaProviders } = {}) => {
    const notifier = recordingNotifier();
    await createCmsMediaProcess({
      storage,
      providers: () => options.providers ?? placeholderProviders('local'),
      notifier: () => notifier,
      onlyIds: ids,
    }).handle({}, { database: worker, logger: recordingLogger() });
    return notifier.failures;
  };
  /** Lets the back-off pass, as time would. */
  const due = (id: string) =>
    owner`UPDATE media_library SET next_attempt_at = now() - interval '1 second' WHERE id = ${id}::uuid`;

  test('an image is re-encoded (metadata stripped) into the variants bucket and marked processed; a repeat does nothing', async () => {
    const id = await item('image', 'image/jpeg', 'hero.jpg', JPEG);
    expect(await run([id])).toEqual([]);
    const row = await state(id);
    expect(row).toMatchObject({ processed: true, attempts: 1, last_error: null });
    expect(row.renditions).toEqual([
      { key: cmsRenditionKey(id, 'original.jpg'), mime: 'image/jpeg', bytes: STRIPPED.length },
    ]);
    expect(s3.objects.get(`media-variants/cms/${id}/original.jpg`)?.body).toEqual(STRIPPED);
    await run([id]);
    expect((await state(id)).attempts).toBe(1);
  });

  test('a video and a PDF have their signature checked: processed with no renditions; a wrong one gives up at once with one alert', async () => {
    const video = await item('video', 'video/mp4', 'clip.mp4', MP4);
    const pdf = await item('document', 'application/pdf', 'kit.pdf', PDF);
    const fake = await item('document', 'application/pdf', 'fake.pdf', JPEG);
    const alerts = await run([video, pdf, fake]);
    expect(await state(video)).toMatchObject({ processed: true, renditions: [] });
    expect(await state(pdf)).toMatchObject({ processed: true, renditions: [] });
    expect(await state(fake)).toMatchObject({
      processed: false,
      attempts: MAX_ATTEMPTS,
      last_error: 'signature_mismatch',
    });
    expect(alerts).toEqual([
      { job: 'cms.media.process', jobId: expect.stringContaining(fake), reason: 'run_failed' },
    ]);
  });

  // P-1053 (TRX-829): only the file the API's complete check hashed is processed.
  test('P-1053: a file replaced in quarantine after complete is hash_mismatch: not processed, nothing rendered, given up at once with one alert', async () => {
    const image = await item('image', 'image/jpeg', 'swap.jpg', JPEG);
    const pdf = await item('document', 'application/pdf', 'swap.pdf', PDF);
    s3.seed('media-quarantine', `cms/${image}/swap.jpg`, STRIPPED, 'image/jpeg');
    s3.seed(
      'media-quarantine',
      `cms/${pdf}/swap.pdf`,
      new TextEncoder().encode('%PDF-swapped'),
      'application/pdf',
    );
    const alerts = await run([image, pdf]);
    for (const id of [image, pdf]) {
      expect(await state(id)).toMatchObject({
        processed: false,
        attempts: MAX_ATTEMPTS,
        last_error: 'hash_mismatch',
        renditions: [],
      });
    }
    expect(s3.objects.has(`media-variants/${cmsRenditionKey(image, 'original.jpg')}`)).toBe(false);
    expect(alerts).toHaveLength(2);
  });

  test('the two waits are cms.media.retry_first_minutes and _second_minutes, read when the run starts (P-1008)', async () => {
    const id = await item('image', 'image/png', 'gone-again.png', null);
    const waitMinutes = async () => {
      const [row] = await owner<{ minutes: number }[]>`
        SELECT round(extract(epoch FROM next_attempt_at - now()) / 60)::int AS minutes
          FROM media_library WHERE id = ${id}::uuid`;
      return row!.minutes;
    };
    const set = (key: string, value: string) =>
      owner`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`;
    try {
      await set('cms.media.retry_first_minutes', '2');
      await set('cms.media.retry_second_minutes', '7');
      await run([id]);
      expect(await waitMinutes()).toBe(2);
      await due(id);
      await run([id]);
      expect(await waitMinutes()).toBe(7);
    } finally {
      await set('cms.media.retry_first_minutes', '5');
      await set('cms.media.retry_second_minutes', '20');
    }
  });

  test('a missing file backs off 5 then 20 minutes and gives up after the third attempt, alerting once', async () => {
    const id = await item('image', 'image/png', 'gone.png', null);
    expect(await run([id])).toEqual([]);
    expect(await state(id)).toMatchObject({
      attempts: 1,
      last_error: 'object_missing',
      waits: true,
    });
    // Still waiting: not taken.
    await run([id]);
    expect((await state(id)).attempts).toBe(1);
    await due(id);
    expect(await run([id])).toEqual([]);
    expect(await state(id)).toMatchObject({ attempts: 2, waits: true });
    await due(id);
    const alerts = await run([id]);
    expect(await state(id)).toMatchObject({ attempts: MAX_ATTEMPTS, last_error: 'object_missing' });
    expect(alerts).toHaveLength(1);
    await due(id);
    expect(await run([id])).toEqual([]);
    expect(BACKOFF_MINUTES).toEqual([5, 20]);
  });

  test('production: the placeholder transcoder refuses, so an image stays unprocessed (provider_unavailable)', async () => {
    const id = await item('illustration', 'image/png', 'art.png', Uint8Array.from([0x89, 0x50]));
    await run([id], { providers: placeholderProviders('production') });
    expect(await state(id)).toMatchObject({
      processed: false,
      attempts: 1,
      last_error: 'provider_unavailable',
    });
  });

  test('a transcoder that fails or returns nothing is transcode_failed', async () => {
    const id = await item('image', 'image/png', 'bad.png', Uint8Array.from([0x89, 0x50]));
    const failing = placeholderProviders('local');
    await run([id], {
      providers: {
        ...failing,
        transcoder: { process: () => Promise.reject(new Error('decoder crashed')) },
      },
    });
    expect((await state(id)).last_error).toBe('transcode_failed');
    await due(id);
    await run([id], {
      providers: {
        ...failing,
        transcoder: {
          process: () =>
            Promise.resolve({
              renditions: [],
              durationMs: null,
              colourFilterDetected: false,
              width: null,
              height: null,
            }),
        },
      },
    });
    expect(await state(id)).toMatchObject({ attempts: 2, last_error: 'transcode_failed' });
  });

  test('storage that does not answer is storage_failed, retried later', async () => {
    const id = await item('image', 'image/jpeg', 'down.jpg', JPEG);
    const down = {
      endpoint: 'http://127.0.0.1:9',
      credentials: { ...s3.credentials, region: 'auto' },
    };
    await createCmsMediaProcess({
      storage: () => ({
        ok: true,
        targets: {
          quarantine: { ...down, bucket: 'media-quarantine' },
          originals: { ...down, bucket: 'media-originals' },
          variants: { ...down, bucket: 'media-variants' },
        },
      }),
      providers: () => placeholderProviders('local'),
      notifier: () => recordingNotifier(),
      onlyIds: [id],
    }).handle({}, { database: worker, logger: recordingLogger() });
    expect(await state(id)).toMatchObject({
      processed: false,
      attempts: 1,
      last_error: 'storage_failed',
      waits: true,
    });
  });

  test('no storage configured: nothing is taken or counted', async () => {
    const id = await item('image', 'image/jpeg', 'wait.jpg', JPEG);
    const logger = recordingLogger();
    await createCmsMediaProcess({
      storage: () => ({ ok: false, missing: ['R2_ACCOUNT_ID'] }),
      providers: () => placeholderProviders('local'),
      notifier: () => recordingNotifier(),
      onlyIds: [id],
    }).handle({}, { database: worker, logger });
    expect(await state(id)).toMatchObject({ processed: false, attempts: 0 });
  });

  test('signatures: PDF and MP4 only', () => {
    expect(signatureMatches('application/pdf', PDF)).toBe(true);
    expect(signatureMatches('video/mp4', MP4)).toBe(true);
    expect(signatureMatches('video/mp4', MP4.slice(0, 8))).toBe(false);
    expect(signatureMatches('application/pdf', JPEG)).toBe(false);
    expect(signatureMatches('image/svg+xml', PDF)).toBe(false);
  });
});

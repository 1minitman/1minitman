import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sha256Hex } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { MediaStorage } from '../media/settings';
import type { Transcriber, TranscriptionRequest } from '../media/transcriber';
import { placeholderTranscriber } from '../media/transcriber';
import { pollTranscriptions } from '../media/transcribe-poller';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  createMediaTranscribe,
  MEDIA_TRANSCRIBE_JOB,
  TRANSCRIPTION_REFUSED,
} from './media-transcribe';

// media.transcribe and its poller on PostgreSQL as app_worker (MOD-04-WRK-02, rule 15; TRX-207).
// The abuse rule is this run's own (a run-unique keyword); every assertion is about this file's
// rows, since the suites share one database.

describe.skipIf(!databaseTestsReady || !migrationUrl)('media.transcribe', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const run = crypto.randomUUID().slice(0, 8);
  // P-1230: digits map one-to-one (0-9 to g-p) rather than being dropped, so the word keeps all
  // eight characters of the run.
  const WORD = `zq${run.replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)]!)}word`;
  let member: string;
  let ruleId: string;
  // P-1053: the job hashes the recording before the vendor reads it; since P-1054 that is the
  // `review` rendition in the variants bucket, against the SHA-256 recorded with it.
  const s3 = startLocalS3();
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
  /** A transcriber that says what it was given and answers a fixed text (or nothing). */
  const fixed = (text: string | null) => {
    const calls: TranscriptionRequest[] = [];
    const transcriber: Transcriber = {
      name: 'fixed',
      transcribe: (request) => {
        calls.push(request);
        return Promise.resolve(text === null ? null : { text, language: 'en' });
      },
    };
    return { transcriber, calls };
  };
  const job = (transcriber: Transcriber, appEnv = 'test', store = storage) =>
    createMediaTranscribe({ storage: store, transcriber, appEnv });
  const context = () => ({ database: worker, logger: recordingLogger() });

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step, locale)
      VALUES (${`transcribe.${run}@example.test`}, 'Synthetic', 'active', 10, 'en')
      RETURNING id::text AS id`;
    member = row!.id;
    const [rule] = await owner<{ id: string }[]>`
      INSERT INTO abuse_rules (key, kind, pattern, applies_to, action)
      VALUES (${`test_transcribe_${run}`}, 'keyword', ${WORD}, ARRAY['prompt_text'], 'flag')
      RETURNING id::text AS id`;
    ruleId = rule!.id;
  });
  afterAll(async () => {
    await owner`DELETE FROM abuse_rule_hits WHERE rule_id = ${ruleId}::uuid`;
    await owner`DELETE FROM abuse_rules WHERE id = ${ruleId}::uuid`;
    await owner`DELETE FROM users WHERE id = ${member}::uuid`;
    await owner.end();
    await worker.close();
    await s3.stop();
  });

  let n = 0;
  /** A voice prompt with its live answer. */
  const voice = async (values: { status?: string; kind?: string; deleted?: boolean } = {}) => {
    n += 1;
    const kind = values.kind ?? 'voice_prompt';
    // The raw upload's key, and the review rendition media.process stored with its SHA-256
    // (P-1054): the job reads the rendition, never quarantine.
    const upload = `u/${member}/${run}-${n}/voice`;
    const key = `u/${member}/${run}-${n}/original.ogg`;
    const recording = new TextEncoder().encode(`OggS${String(n).padStart(5, '0')}`);
    s3.seed('media-variants', key, recording, 'audio/ogg');
    const variants = {
      review: { key, mime: 'audio/ogg', bytes: recording.length, sha256: sha256Hex(recording) },
    };
    const [media] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                                moderation_status, deleted_at, sha256, variants)
      VALUES (${member}::uuid, ${kind}::media_kind_t, ${upload},
              'audio/ogg', ${recording.length}, 4000, ${values.status ?? 'active'}::media_status_t,
              'approved', ${values.deleted ? new Date() : null},
              decode(${sha256Hex(recording)}, 'hex'), ${JSON.stringify(variants)}::text::jsonb)
      RETURNING id::text AS id`;
    const [prompt] = await owner<
      { id: number }[]
    >`SELECT id FROM prompts ORDER BY id LIMIT 1 OFFSET ${(n - 1) % 3}`;
    let answer: string | null = null;
    if (kind === 'voice_prompt') {
      await owner`UPDATE prompt_answers SET removed_at = now() WHERE user_id = ${member}::uuid AND removed_at IS NULL`;
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms)
        VALUES (${member}::uuid, ${prompt!.id}, 1, 'voice', ${media!.id}::uuid, 4000)
        RETURNING id::text AS id`;
      answer = row!.id;
    }
    return { media: media!.id, answer, key, upload };
  };
  const answerOf = async (id: string) => {
    const [row] = await owner<
      { status: string; transcript: string | null; labels: Record<string, unknown> }[]
    >`
      SELECT moderation_status::text AS status, transcript, moderation_labels AS labels
        FROM prompt_answers WHERE id = ${id}::uuid`;
    return row!;
  };
  const mediaOf = async (id: string) => {
    const [row] = await owner<{ transcript: string | null; labels: Record<string, unknown> }[]>`
      SELECT transcript, moderation_labels AS labels FROM media_assets WHERE id = ${id}::uuid`;
    return row!;
  };
  const hits = async (answer: string) => {
    const [row] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM abuse_rule_hits WHERE rule_id = ${ruleId}::uuid
         AND subject_ref = ${answer}::uuid AND surface = 'prompt_text'`;
    return row!.n;
  };

  test('a clean transcript is stored on the asset and the answer, approves it, and a retry writes nothing more', async () => {
    const { media, answer } = await voice();
    const { transcriber, calls } = fixed('I love jollof and long walks');
    await job(transcriber).handle({ media_id: media }, context());
    expect(calls[0]).toMatchObject({
      source: { key: `u/${member}/${run}-${n}/original.ogg` },
      mimeType: 'audio/ogg',
      durationMs: 4000,
      languageHint: 'en',
    });
    expect(calls[0]!.source.target.bucket).toBe('media-variants');
    expect((await mediaOf(media)).transcript).toBe('I love jollof and long walks');
    expect(await answerOf(answer!)).toMatchObject({
      status: 'approved',
      transcript: 'I love jollof and long walks',
    });
    await owner`UPDATE prompt_answers SET moderation_status = 'pending' WHERE id = ${answer}::uuid`;
    await job(transcriber).handle({ media_id: media }, context());
    expect((await answerOf(answer!)).status).toBe('pending');
  });

  test('a transcript matching a prompt_text rule flags the answer with the rule key and one hit; a retry adds none', async () => {
    const { media, answer } = await voice();
    const { transcriber } = fixed(`call me, ${WORD} anytime`);
    await job(transcriber).handle({ media_id: media }, context());
    const row = await answerOf(answer!);
    expect(row.status).toBe('flagged');
    expect(row.labels).toMatchObject({
      transcript_rules: expect.arrayContaining([`test_transcribe_${run}`]),
    });
    expect(await hits(answer!)).toBe(1);
    await job(transcriber).handle({ media_id: media }, context());
    expect(await hits(answer!)).toBe(1);
  });

  test('two jobs that overlap on one asset: the first transcript is kept and its hit written once; the later job writes nothing (P-1025)', async () => {
    const { media, answer } = await voice();
    // The vendor answers this job only after another job for the same asset has finished: that
    // one stores its transcript (and its hit) while this one waits for the vendor.
    const overlapping: Transcriber = {
      name: 'overlapping',
      transcribe: async () => {
        await job(fixed(`first ${WORD}`).transcriber).handle({ media_id: media }, context());
        return { text: `second ${WORD}`, language: 'en' };
      },
    };
    await job(overlapping).handle({ media_id: media }, context());
    expect((await mediaOf(media)).transcript).toBe(`first ${WORD}`);
    expect((await answerOf(answer!)).transcript).toBe(`first ${WORD}`);
    expect(await hits(answer!)).toBe(1);
  });

  test('no transcript leaves the answer pending, marks the asset unavailable, and the poller stops sending it (GAP-MOD04-14)', async () => {
    const { media, answer } = await voice();
    await owner`UPDATE prompt_answers SET moderation_status = 'pending' WHERE id = ${answer}::uuid`;
    const sent: { name: string; data: unknown; key: unknown }[] = [];
    const queue = {
      upsert: (name: string, data: object, options?: { singletonKey?: string }) => {
        sent.push({ name, data, key: options?.singletonKey });
        return Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 });
      },
    } as never;
    await pollTranscriptions({ database: worker, queue, batchSize: 1000 });
    expect(sent).toContainEqual({
      name: MEDIA_TRANSCRIBE_JOB,
      data: { media_id: media },
      key: media,
    });
    await job(placeholderTranscriber('production')).handle({ media_id: media }, context());
    expect((await answerOf(answer!)).status).toBe('pending');
    expect((await mediaOf(media)).labels).toMatchObject({ transcription: 'unavailable' });
    sent.length = 0;
    await pollTranscriptions({ database: worker, queue, batchSize: 1000 });
    expect(sent.some((s) => (s.data as { media_id: string }).media_id === media)).toBe(false);
  });

  // P-1053 (TRX-829): the vendor never hears a file other than the one complete checked.
  test('P-1053: a recording replaced in quarantine after complete is never sent to the vendor: marked refused, the answer waits for a person, the poller stops', async () => {
    const { media, answer, key } = await voice();
    await owner`UPDATE prompt_answers SET moderation_status = 'pending' WHERE id = ${answer}::uuid`;
    // Since P-1054 the job reads the review rendition: the swapped object is that one.
    s3.seed('media-variants', key, new TextEncoder().encode('OggSswap!'), 'audio/ogg');
    const { transcriber, calls } = fixed('a swapped recording');
    const logger = recordingLogger();
    await job(transcriber).handle({ media_id: media }, { database: worker, logger });
    expect({
      calls: calls.length,
      media: await mediaOf(media),
      answer: (await answerOf(answer!)).status,
      logged: logger.lines.map((line) => [line.message, line.fields]),
    }).toEqual({
      calls: 0,
      media: { transcript: null, labels: { ...TRANSCRIPTION_REFUSED } },
      answer: 'pending',
      logged: [['media.transcribe refused: not the file that was checked', { media_id: media }]],
    });
    const ids: string[] = [];
    const queue = {
      upsert: (_name: string, data: { media_id: string }) => {
        ids.push(data.media_id);
        return Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 });
      },
    } as never;
    await pollTranscriptions({ database: worker, queue, batchSize: 1000 });
    expect(ids).not.toContain(media);
  });

  test('P-1053: a recording missing from quarantine fails the attempt without a call', async () => {
    const { media, key } = await voice();
    // Since P-1054 the job reads the review rendition: that object is the one missing.
    s3.objects.delete(`media-variants/${key}`);
    const { transcriber, calls } = fixed('anything');
    await expect(job(transcriber).handle({ media_id: media }, context())).rejects.toThrow(
      'not in the variants bucket',
    );
    expect(calls).toHaveLength(0);
  });

  // P-1054 (TRX-830, M1): the raw upload may already be gone from quarantine.
  test('transcribes from the review rendition, never quarantine', async () => {
    const { media, key, upload } = await voice();
    s3.seed(
      'media-quarantine',
      upload,
      new TextEncoder().encode('OggSraw-with-metadata'),
      'audio/ogg',
    );
    const { transcriber, calls } = fixed('from the rendition');
    await job(transcriber).handle({ media_id: media }, context());
    expect(calls).toHaveLength(1);
    expect(calls[0]!.source.target.bucket).toBe('media-variants');
    expect(calls[0]!.source.key).toBe(key);
    expect((await mediaOf(media)).transcript).toBe('from the rendition');
    // A rendition stored before P-1054 has no recorded hash: it is read as it is.
    const legacy = await voice();
    await owner`
      UPDATE media_assets SET variants = variants #- '{review,sha256}' WHERE id = ${legacy.media}::uuid`;
    s3.seed('media-variants', legacy.key, new TextEncoder().encode('OggSre-encoded'), 'audio/ogg');
    const second = fixed('legacy rendition');
    await job(second.transcriber).handle({ media_id: legacy.media }, context());
    expect(second.calls).toHaveLength(1);
    // No review rendition at all: the attempt fails without a call.
    const none = await voice();
    await owner`UPDATE media_assets SET variants = '{}'::jsonb WHERE id = ${none.media}::uuid`;
    const third = fixed('anything');
    await expect(
      job(third.transcriber).handle({ media_id: none.media }, context()),
    ).rejects.toThrow('no review rendition');
    expect(third.calls).toHaveLength(0);
  });

  test('a rule whose pattern does not compile is logged by key and skipped; the answer is still decided', async () => {
    const { media, answer } = await voice();
    await owner`UPDATE prompt_answers SET moderation_status = 'pending' WHERE id = ${answer}::uuid`;
    const key = `test_transcribe_bad_${run}`;
    await owner`INSERT INTO abuse_rules (key, kind, pattern, applies_to, action)
                VALUES (${key}, 'regex', '(', ARRAY['prompt_text'], 'flag')`;
    try {
      const logger = recordingLogger();
      await job(fixed('a clean voice answer').transcriber).handle(
        { media_id: media },
        { database: worker, logger },
      );
      expect(logger.lines).toContainEqual({
        level: 'warn',
        message: 'abuse rule pattern does not compile',
        fields: { rule: key },
      });
      expect((await answerOf(answer!)).status).toBe('approved');
    } finally {
      await owner`DELETE FROM abuse_rules WHERE key = ${key}`;
    }
  });

  test('the poller sends active voice prompts, intro and chat voice notes (P-0804) without a transcript only', async () => {
    const waiting = await voice();
    const intro = await voice({ kind: 'voice_intro' });
    const chatVoice = await voice({ kind: 'chat_voice' });
    const done = await voice();
    await owner`UPDATE media_assets SET transcript = 'done' WHERE id = ${done.media}::uuid`;
    const processing = await voice({ status: 'processing' });
    const deleted = await voice({ deleted: true });
    const image = await voice({ kind: 'chat_image' });
    const ids: string[] = [];
    const queue = {
      upsert: (_name: string, data: { media_id: string }) => {
        ids.push(data.media_id);
        return Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 });
      },
    } as never;
    await pollTranscriptions({ database: worker, queue, batchSize: 1000 });
    for (const sent of [waiting, intro, chatVoice]) expect(ids).toContain(sent.media);
    for (const skipped of [done, processing, deleted, image])
      expect(ids).not.toContain(skipped.media);
  });

  test('P-0804: an intro or chat voice note gets its transcript stored and nothing else: no rule runs here (it is checked at each send), no hit, no answer', async () => {
    const { transcriber, calls } = fixed('send me money on cashapp');
    for (const kind of ['voice_intro', 'chat_voice']) {
      const note = await voice({ kind });
      await job(transcriber).handle({ media_id: note.media }, context());
      expect(await mediaOf(note.media)).toMatchObject({ transcript: 'send me money on cashapp' });
      const [count] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM abuse_rule_hits WHERE subject_ref = ${note.media}::uuid`;
      expect(count!.n).toBe(0);
      const [status] = await owner<{ s: string }[]>`
        SELECT moderation_status::text AS s FROM media_assets WHERE id = ${note.media}::uuid`;
      expect(status!.s).toBe('approved');
    }
    expect(calls).toHaveLength(2);
  });

  test('an asset gone, deleted, not a voice recording or not active is skipped without a call', async () => {
    const { transcriber, calls } = fixed('anything');
    const deleted = await voice({ deleted: true });
    const processing = await voice({ status: 'processing' });
    const image = await voice({ kind: 'chat_image' });
    for (const id of [crypto.randomUUID(), deleted.media, processing.media, image.media]) {
      await job(transcriber).handle({ media_id: id }, context());
    }
    expect(calls).toHaveLength(0);
  });

  test('without storage settings: skipped in local, an error elsewhere; a bad payload is refused', async () => {
    const { media } = await voice();
    const missing = (): MediaStorage => ({ ok: false, missing: ['R2_ACCESS_KEY_ID'] });
    const { transcriber, calls } = fixed('anything');
    await job(transcriber, 'local', missing).handle({ media_id: media }, context());
    expect(calls).toHaveLength(0);
    await expect(
      job(transcriber, 'staging', missing).handle({ media_id: media }, context()),
    ).rejects.toThrow('R2_ACCESS_KEY_ID');
    expect(job(transcriber).payload!.safeParse({ mediaId: media }).success).toBe(false);
    expect(job(transcriber).payload!.safeParse({ media_id: media }).success).toBe(true);
  });
});

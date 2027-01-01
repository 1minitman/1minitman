import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { purgeCmsMedia } from '../retention/cms-media';
import {
  mediaRetentionPart,
  PURGE_BATCH,
  runMediaPurge,
  softDeleteDays,
  uploadTtlSeconds,
  variantKeys,
} from './purge';
import type { MediaStorage } from './settings';

// The media part of retention.purge on PostgreSQL and the local S3 double (MOD-04-WRK-02,
// TRX-207). The suites share one database, so every assertion is about this file's own rows; the
// purge may also take other suites' due rows, which is what it is for.

describe('variantKeys', () => {
  test('collects every key property, at any depth, and nothing else', () => {
    expect(
      variantKeys({
        review: { key: 'u/1/m/original.jpg', mime: 'image/jpeg', bytes: 48213 },
        avif_640: { key: 'u/1/m/640.avif', mime: 'image/avif', bytes: 900 },
        hls: { segments: [{ key: 'u/1/m/s0.ts' }, { key: 'u/1/m/s1.ts' }], playlist: 'x.m3u8' },
        note: 'not a key',
        empty: { key: '' },
      }),
    ).toEqual(['u/1/m/original.jpg', 'u/1/m/640.avif', 'u/1/m/s0.ts', 'u/1/m/s1.ts']);
    // P-1106: a photo's named sizes are keys like any other rendition.
    expect(
      variantKeys({
        review: { key: 'u/1/m/original.jpg' },
        avatar: { key: 'u/1/m/avatar.webp' },
        card: { key: 'u/1/m/card.avif' },
        full: { key: 'u/1/m/full.webp' },
        blurred: { key: 'u/1/m/blurred.jpg' },
      }),
    ).toEqual([
      'u/1/m/original.jpg',
      'u/1/m/avatar.webp',
      'u/1/m/card.avif',
      'u/1/m/full.webp',
      'u/1/m/blurred.jpg',
    ]);
    expect(variantKeys({})).toEqual([]);
    expect(variantKeys(null)).toEqual([]);
  });
});

describe.skipIf(!databaseTestsReady || !migrationUrl)('retention.purge media part', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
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
  const run = crypto.randomUUID().slice(0, 8);
  const NOW = new Date();
  const DAY = 24 * 60 * 60 * 1000;
  let member: string;
  let heldMember: string | null = null;
  let holdAdmin: string | null = null;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`purge.${run}@example.test`}, 'Synthetic', 'active', 10) RETURNING id::text AS id`;
    member = row!.id;
  });
  afterAll(async () => {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM appeal_evidence WHERE media_id IN
                 (SELECT id FROM media_assets WHERE user_id = ${member}::uuid)`;
      await tx`DELETE FROM appeals WHERE user_id = ${member}::uuid`;
    });
    await owner`DELETE FROM reports WHERE reporter_id = ${member}::uuid`;
    if (heldMember) {
      await owner`DELETE FROM legal_holds WHERE scope_id = ${heldMember}::uuid`;
      await owner`DELETE FROM users WHERE id = ${heldMember}::uuid`;
    }
    if (holdAdmin) await owner`DELETE FROM admin_users WHERE id = ${holdAdmin}::uuid`;
    await owner`DELETE FROM users WHERE id = ${member}::uuid`;
    await owner.end();
    await worker.close();
    await s3.stop();
  });

  let n = 0;
  const bytes = new TextEncoder().encode('synthetic');
  /** An asset with its objects in the double: the upload in quarantine, two renditions. */
  const asset = async (values: {
    kind?: string;
    status?: string;
    deletedDaysAgo?: number | null;
    purgeInDays?: number | null;
    createdHoursAgo?: number;
    /** Another member than the suite's (the legal hold test). */
    user?: string;
    /**
     * P-1054: the raw upload is still marked in quarantine (`raw_deleted_at` null). By default an
     * asset past quarantine is marked as `media.process` now leaves it, so the raw sweep skips it.
     */
    rawKept?: boolean;
    purgeReason?: string | null;
  }) => {
    n += 1;
    const user = values.user ?? member;
    const key = `u/${user}/${run}-${n}/upload`;
    const variants = {
      review: { key: `u/${user}/${run}-${n}/review.jpg`, mime: 'image/jpeg', bytes: 9 },
      w640: { key: `u/${user}/${run}-${n}/640.avif`, mime: 'image/avif', bytes: 9 },
    };
    const deleted =
      values.deletedDaysAgo === undefined || values.deletedDaysAgo === null
        ? null
        : new Date(NOW.getTime() - values.deletedDaysAgo * DAY);
    const purge =
      values.purgeInDays === undefined || values.purgeInDays === null
        ? null
        : new Date(NOW.getTime() + values.purgeInDays * DAY);
    const created = new Date(NOW.getTime() - (values.createdHoursAgo ?? 1) * 60 * 60 * 1000);
    const kind = values.kind ?? 'photo';
    const status = values.status ?? 'hidden';
    const rawDeleted = values.rawKept || status === 'quarantine' ? null : created;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                                variants, deleted_at, purge_after, created_at, raw_deleted_at,
                                purge_reason)
      VALUES (${user}::uuid, ${kind}::media_kind_t, ${key},
              ${kind === 'voice_prompt' ? 'audio/ogg' : 'image/jpeg'}, 9,
              ${kind === 'voice_prompt' ? 4000 : null},
              ${status}::media_status_t, ${JSON.stringify(variants)}::text::jsonb,
              ${deleted}, ${purge}, ${created}, ${rawDeleted}, ${values.purgeReason ?? null})
      RETURNING id::text AS id`;
    s3.seed('media-quarantine', key, bytes, 'image/jpeg');
    s3.seed('media-originals', key, bytes, 'image/jpeg');
    s3.seed('media-variants', variants.review.key, bytes, 'image/jpeg');
    s3.seed('media-variants', variants.w640.key, bytes, 'image/avif');
    return { id: row!.id, key, variantKeys: [variants.review.key, variants.w640.key] };
  };
  const has = (bucket: string, key: string) => s3.objects.has(`${bucket}/${key}`);
  const exists = async (id: string) =>
    (await owner`SELECT 1 FROM media_assets WHERE id = ${id}::uuid`).length === 1;
  const state = async (id: string) => {
    const [row] = await owner<{ status: string; deleted: boolean; purge_after: Date | null }[]>`
      SELECT status::text AS status, deleted_at IS NOT NULL AS deleted, purge_after
        FROM media_assets WHERE id = ${id}::uuid`;
    return row;
  };
  const purge = (now = NOW) =>
    runMediaPurge(
      { storage, appEnv: 'test', now: () => now },
      { database: worker, logger: recordingLogger() },
    );

  test('a soft-deleted asset past purge_after leaves R2 (upload and every rendition) and the database; one not yet due stays', async () => {
    const due = await asset({ deletedDaysAgo: 31, purgeInDays: -1 });
    const notYet = await asset({ deletedDaysAgo: 2, purgeInDays: 28 });
    // Due tomorrow: the cutoff is purge_after itself, not a day or two early.
    const tomorrow = await asset({ deletedDaysAgo: 29, purgeInDays: 1 });
    const result = await purge();
    expect(result!.assets).toBeGreaterThanOrEqual(1);
    expect(await exists(due.id)).toBe(false);
    expect(has('media-quarantine', due.key)).toBe(false);
    expect(has('media-originals', due.key)).toBe(false);
    expect(await exists(tomorrow.id)).toBe(true);
    expect(has('media-quarantine', tomorrow.key)).toBe(true);
    expect(has('media-originals', tomorrow.key)).toBe(true);
    for (const key of due.variantKeys) expect(has('media-variants', key)).toBe(false);
    expect(await exists(notYet.id)).toBe(true);
    expect(has('media-quarantine', notYet.key)).toBe(true);
    for (const key of notYet.variantKeys) expect(has('media-variants', key)).toBe(true);
  });

  // P-1258 (TRX-1032; GAP-MOD04-57): an evidence asset's clean copy is in the evidence bucket
  // once one is set, and may still be in `originals` (copied, never moved): both go; a profile
  // photo is deleted from `originals` only.
  test('with an evidence bucket: an evidence asset leaves it and the media originals; a photo only originals', async () => {
    const withBucket = (): MediaStorage => {
      const ready = storage();
      if (!ready.ok) throw new Error('expected storage');
      return {
        ...ready,
        evidence: {
          quarantine: target('media-quarantine'),
          originals: target('evidence'),
          previousOriginals: target('media-originals'),
        },
      };
    };
    const evidence = await asset({ kind: 'evidence', deletedDaysAgo: 31, purgeInDays: -1 });
    s3.seed('evidence', evidence.key, bytes, 'image/jpeg');
    const photo = await asset({ deletedDaysAgo: 31, purgeInDays: -1 });
    s3.seed('evidence', photo.key, bytes, 'image/jpeg');
    await runMediaPurge(
      { storage: withBucket, appEnv: 'test', now: () => NOW },
      { database: worker, logger: recordingLogger() },
    );
    expect(await exists(evidence.id)).toBe(false);
    expect(has('evidence', evidence.key)).toBe(false);
    expect(has('media-originals', evidence.key)).toBe(false);
    expect(has('media-quarantine', evidence.key)).toBe(false);
    expect(await exists(photo.id)).toBe(false);
    expect(has('media-originals', photo.key)).toBe(false);
    // A photo is never looked for in the evidence bucket.
    expect(has('evidence', photo.key)).toBe(true);
  });

  // P-1393 (TRX-1168; 0375): objects are deleted after the transaction that drops (or soft-deletes)
  // the row commits; one that fails stays listed in media_object_deletions for the retry. Storage
  // works for every other asset, so a run over the shared database touches only these objects.
  /**
   * Storage whose calls for keys containing `prefix` first record what is committed (`look`), and
   * fail (HTTP 500) when the key ends with one of `failing`.
   */
  const watchedStorage = (
    prefix: string,
    look: () => Promise<unknown>,
    seen: unknown[],
    failing: readonly string[] = [],
  ): (() => MediaStorage) => {
    const watching: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.includes(prefix)) return fetch(input, init);
        seen.push(await look());
        if (failing.some((end) => url.endsWith(end))) return new Response('', { status: 500 });
        return fetch(input, init);
      },
      { preconnect: () => {} },
    );
    const watched = (bucket: string) => ({ ...target(bucket), fetch: watching });
    return () => ({
      ok: true,
      targets: {
        quarantine: watched('media-quarantine'),
        originals: watched('media-originals'),
        variants: watched('media-variants'),
      },
    });
  };
  const listedUnder = (prefix: string) =>
    owner<{ id: string; bucket: string; source: string; attempts: number; key: string }[]>`
      SELECT id::text AS id, bucket, source, attempts, storage_key AS key
        FROM media_object_deletions WHERE storage_key LIKE ${`${prefix}%`} ORDER BY id`;

  test('P-1393: an asset’s objects go only once its row is gone and committed; a failed one stays listed and the retry deletes it', async () => {
    const due = await asset({ deletedDaysAgo: 31, purgeInDays: -1 });
    const prefix = due.key.replace(/upload$/, '');
    const seen: unknown[] = [];
    const look = async () => ({
      row: await exists(due.id),
      listed: (await listedUnder(prefix)).length,
    });
    try {
      const result = await runMediaPurge(
        {
          storage: watchedStorage(prefix, look, seen, ['review.jpg']),
          appEnv: 'test',
          now: () => NOW,
        },
        { database: worker, logger: recordingLogger() },
      );
      expect(result!.deletesFailed).toBe(1);
      // jsonb keeps object keys shortest first, so w640 goes before review: the last one fails.
      // Upload, original, two renditions: each after the commit, its own row listed until it went.
      expect(seen).toEqual([
        { row: false, listed: 4 },
        { row: false, listed: 3 },
        { row: false, listed: 2 },
        { row: false, listed: 1 },
      ]);
      const listed = await listedUnder(prefix);
      expect(
        listed.map(({ bucket, source, attempts, key }) => ({ bucket, source, attempts, key })),
      ).toEqual([
        { bucket: 'variants', source: 'media_purge', attempts: 1, key: due.variantKeys[0]! },
      ]);
      expect(has('media-quarantine', due.key)).toBe(false);
      expect(has('media-originals', due.key)).toBe(false);
      expect(has('media-variants', due.variantKeys[1]!)).toBe(false);
      expect(has('media-variants', due.variantKeys[0]!)).toBe(true);
      // The retry (the cms-media part) deletes it, and its row goes.
      const ready = storage();
      if (!ready.ok) throw new Error('expected storage');
      const retried = await purgeCmsMedia(worker, ready.targets, {
        onlyMediaIds: [],
        onlyDeletionIds: listed.map((row) => row.id),
        deleteTimeoutMs: 1_000,
      });
      expect([retried.retriedDeleted, retried.retryFailed]).toEqual([1, 0]);
      expect(has('media-variants', due.variantKeys[0]!)).toBe(false);
      expect([...(await listedUnder(prefix))]).toEqual([]);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key LIKE ${`${prefix}%`}`;
    }
  });

  test('P-1393: an abandoned upload is soft-deleted and committed before its object goes; a failed delete stays listed', async () => {
    const ttl = await uploadTtlSeconds(worker);
    const abandoned = await asset({ status: 'quarantine', createdHoursAgo: ttl / 3600 + 30 });
    const seen: unknown[] = [];
    const look = async () => ({
      status: (await state(abandoned.id))?.status,
      listed: (await listedUnder(abandoned.key)).length,
    });
    try {
      const result = await runMediaPurge(
        {
          storage: watchedStorage(abandoned.key, look, seen, ['upload']),
          appEnv: 'test',
          now: () => NOW,
        },
        { database: worker, logger: recordingLogger() },
      );
      expect(result!.deletesFailed).toBe(1);
      expect(seen).toEqual([{ status: 'deleted', listed: 1 }]);
      expect((await state(abandoned.id))?.status).toBe('deleted');
      expect(has('media-quarantine', abandoned.key)).toBe(true);
      const listed = await listedUnder(abandoned.key);
      expect(listed.map(({ bucket, source, attempts }) => ({ bucket, source, attempts }))).toEqual([
        { bucket: 'quarantine', source: 'media_upload_abandon', attempts: 1 },
      ]);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key = ${abandoned.key}`;
    }
  });

  test('a second run changes nothing (idempotent)', async () => {
    const due = await asset({ deletedDaysAgo: 40, purgeInDays: -10 });
    await purge();
    expect(await exists(due.id)).toBe(false);
    const again = await purge();
    expect(await exists(due.id)).toBe(false);
    expect(again).not.toBeNull();
  });

  test('an asset held as report or appeal evidence keeps its row and objects, and is counted as held (TRX-207)', async () => {
    const reported = await asset({ deletedDaysAgo: 31, purgeInDays: -1 });
    const appealed = await asset({ deletedDaysAgo: 31, purgeInDays: -1 });
    const [reason] = await owner<
      { key: string }[]
    >`SELECT key FROM report_reasons ORDER BY key LIMIT 1`;
    const [report] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, subject_type, context, reason_key, severity, sla_due_at)
      VALUES (${member}::uuid, 'media', 'spec_profile', ${reason!.key}, 3, now() + interval '1 day')
      RETURNING id::text AS id`;
    await owner`INSERT INTO report_evidence (report_id, kind, media_id)
                VALUES (${report!.id}::uuid, 'media', ${reported.id}::uuid)`;
    // An appeal needs a restriction or an action; foreign keys are skipped for this fixture only.
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const [appeal] = await tx<{ id: string }[]>`
        INSERT INTO appeals (user_id, restriction_id, text)
        VALUES (${member}::uuid, ${crypto.randomUUID()}::uuid, 'Synthetic appeal') RETURNING id::text AS id`;
      await tx`INSERT INTO appeal_evidence (appeal_id, media_id)
               VALUES (${appeal!.id}::uuid, ${appealed.id}::uuid)`;
    });
    const result = await purge();
    expect(result!.held).toBeGreaterThanOrEqual(2);
    for (const held of [reported, appealed]) {
      expect(await exists(held.id)).toBe(true);
      expect(has('media-quarantine', held.key)).toBe(true);
      for (const key of held.variantKeys) expect(has('media-variants', key)).toBe(true);
    }
  });

  test('an upload never completed is soft-deleted after the URL life plus 24 h, its quarantine object removed; newer ones and processing ones stay', async () => {
    const ttl = await uploadTtlSeconds(worker);
    const hours = ttl / 3600 + 24;
    const abandoned = await asset({ status: 'quarantine', createdHoursAgo: hours + 1 });
    const recent = await asset({ status: 'quarantine', createdHoursAgo: hours - 1 });
    const waiting = await asset({ status: 'processing', createdHoursAgo: hours + 48 });
    const result = await purge();
    expect(result!.abandoned).toBeGreaterThanOrEqual(1);
    const after = await state(abandoned.id);
    expect(after?.status).toBe('deleted');
    expect(after?.deleted).toBe(true);
    expect(Math.round((after!.purge_after!.getTime() - NOW.getTime()) / DAY)).toBe(30);
    expect(has('media-quarantine', abandoned.key)).toBe(false);
    expect((await state(recent.id))?.status).toBe('quarantine');
    expect(has('media-quarantine', recent.key)).toBe(true);
    expect((await state(waiting.id))?.status).toBe('processing');
    // 30 days later the soft-deleted row itself goes.
    await purge(new Date(NOW.getTime() + 31 * DAY));
    expect(await exists(abandoned.id)).toBe(false);
  });

  test('the abandon margin is media.upload.abandon_margin_hours, read when the run starts (P-1008)', async () => {
    const set = (value: string) =>
      owner`UPDATE remote_config SET value = ${value}::text::jsonb
             WHERE key = 'media.upload.abandon_margin_hours'`;
    const ttl = await uploadTtlSeconds(worker);
    // Six hours past the URL's life: kept under the coded 24-hour margin, abandoned under 2 hours.
    const old = await asset({ status: 'quarantine', createdHoursAgo: ttl / 3600 + 6 });
    await purge();
    expect((await state(old.id))?.status).toBe('quarantine');
    try {
      await set('2');
      await purge();
      expect((await state(old.id))?.status).toBe('deleted');
    } finally {
      await set('24');
    }
  });

  test('an abandoned upload is soft-deleted for media.soft_delete_days, as the API does (P-1000)', async () => {
    const [before] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'media.soft_delete_days'`;
    const set = (value: string) =>
      // `::text` first: postgres.js would JSON-encode a string bound straight to `jsonb`.
      owner`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = 'media.soft_delete_days'`;
    try {
      await set('12');
      expect(await softDeleteDays(worker)).toBe(12);
      const ttl = await uploadTtlSeconds(worker);
      const abandoned = await asset({ status: 'quarantine', createdHoursAgo: ttl / 3600 + 25 });
      await purge();
      const after = await state(abandoned.id);
      expect(after?.status).toBe('deleted');
      expect(Math.round((after!.purge_after!.getTime() - NOW.getTime()) / DAY)).toBe(12);
      // Unset, zero or not a whole number: the 30-day default.
      for (const value of ['null', '0', '2.5', '"x"']) {
        await set(value);
        expect(await softDeleteDays(worker)).toBe(30);
      }
    } finally {
      await set(JSON.stringify(before!.value));
    }
  });

  test('prompt answers removed more than 30 days ago go: a voice one with its asset, a text one alone; recent ones stay', async () => {
    const oldVoice = await asset({ kind: 'voice_prompt', status: 'active' });
    const newVoice = await asset({ kind: 'voice_prompt', status: 'active' });
    const [prompt] = await owner<{ id: number }[]>`SELECT id FROM prompts ORDER BY id LIMIT 1`;
    const answer = async (
      position: number,
      removedDaysAgo: number,
      media: string | null,
    ): Promise<string> => {
      const removed = new Date(NOW.getTime() - removedDaysAgo * DAY);
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, media_id,
                                    voice_duration_ms, removed_at)
        VALUES (${member}::uuid, ${prompt!.id}, ${position}, ${media ? 'voice' : 'text'},
                ${media ? null : 'Synthetic answer'}, ${media}::uuid, ${media ? 4000 : null},
                ${removed})
        RETURNING id::text AS id`;
      return row!.id;
    };
    const shared = await asset({ kind: 'voice_prompt', status: 'active' });
    const oldVoiceAnswer = await answer(1, 31, oldVoice.id);
    const oldText = await answer(2, 31, null);
    const newVoiceAnswer = await answer(3, 5, newVoice.id);
    // Removed 29 days ago: inside the 30 days, kept.
    const recentText = await answer(2, 29, null);
    // Removed long ago, but the same voice is on a live answer: the asset stays.
    const sharedRemoved = await answer(1, 45, shared.id);
    const [live] = await owner<{ id: string }[]>`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms)
      VALUES (${member}::uuid, ${prompt!.id}, 1, 'voice', ${shared.id}::uuid, 4000)
      RETURNING id::text AS id`;
    const result = await purge();
    expect(result!.voiceAnswers).toBeGreaterThanOrEqual(1);
    expect(result!.removedAnswers).toBeGreaterThanOrEqual(1);
    const left = async (id: string) =>
      (await owner`SELECT 1 FROM prompt_answers WHERE id = ${id}::uuid`).length === 1;
    expect(await exists(oldVoice.id)).toBe(false);
    expect(has('media-quarantine', oldVoice.key)).toBe(false);
    expect(await left(oldVoiceAnswer)).toBe(false);
    expect(await left(oldText)).toBe(false);
    expect(await exists(newVoice.id)).toBe(true);
    expect(await left(newVoiceAnswer)).toBe(true);
    expect(await left(recentText)).toBe(true);
    expect(await exists(shared.id)).toBe(true);
    expect(has('media-quarantine', shared.key)).toBe(true);
    // Its own row goes at 30 days all the same: only the recording is still in use.
    expect(await left(sharedRemoved)).toBe(false);
    expect(await left(live!.id)).toBe(true);
  });

  test('a long-removed voice answer whose recording is report evidence keeps its row and its asset (TRX-207)', async () => {
    const held = await asset({ kind: 'voice_prompt', status: 'active' });
    const [prompt] = await owner<{ id: number }[]>`SELECT id FROM prompts ORDER BY id LIMIT 1`;
    const [removed] = await owner<{ id: string }[]>`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms,
                                  removed_at)
      VALUES (${member}::uuid, ${prompt!.id}, 2, 'voice', ${held.id}::uuid, 4000,
              ${new Date(NOW.getTime() - 45 * DAY)})
      RETURNING id::text AS id`;
    const [reason] = await owner<
      { key: string }[]
    >`SELECT key FROM report_reasons ORDER BY key LIMIT 1`;
    const [report] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, subject_type, context, reason_key, severity, sla_due_at)
      VALUES (${member}::uuid, 'media', 'spec_profile', ${reason!.key}, 3, now() + interval '1 day')
      RETURNING id::text AS id`;
    await owner`INSERT INTO report_evidence (report_id, kind, media_id)
                VALUES (${report!.id}::uuid, 'media', ${held.id}::uuid)`;
    await purge();
    expect(await exists(held.id)).toBe(true);
    expect(has('media-quarantine', held.key)).toBe(true);
    expect((await owner`SELECT 1 FROM prompt_answers WHERE id = ${removed!.id}::uuid`).length).toBe(
      1,
    );
  });

  test('a member under a legal hold (pending approval included) keeps every asset, upload and removed answer until it is released (GAP-MOD10-90)', async () => {
    const [m] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`purge.held.${run}@example.test`}, 'Synthetic', 'active', 10) RETURNING id::text AS id`;
    heldMember = m!.id;
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`purge.hold.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    holdAdmin = a!.id;
    const ttl = await uploadTtlSeconds(worker);
    const due = await asset({ user: heldMember, deletedDaysAgo: 31, purgeInDays: -1 });
    const upload = await asset({
      user: heldMember,
      status: 'quarantine',
      createdHoursAgo: ttl / 3600 + 26,
    });
    const [prompt] = await owner<{ id: number }[]>`SELECT id FROM prompts ORDER BY id LIMIT 1`;
    const [text] = await owner<{ id: string }[]>`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, removed_at)
      VALUES (${heldMember}::uuid, ${prompt!.id}, 1, 'text', 'Synthetic answer',
              ${new Date(NOW.getTime() - 40 * DAY)})
      RETURNING id::text AS id`;
    const [hold] = await owner<{ id: string }[]>`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('user', ${heldMember}::uuid, 'Synthetic hold', ${holdAdmin}::uuid,
              now() + interval '30 days', 'pending_approval')
      RETURNING id::text AS id`;
    const answerKept = async () =>
      (await owner`SELECT 1 FROM prompt_answers WHERE id = ${text!.id}::uuid`).length === 1;

    const held = await purge();
    expect(held!.held).toBeGreaterThanOrEqual(1);
    expect(await exists(due.id)).toBe(true);
    expect(has('media-quarantine', due.key)).toBe(true);
    for (const key of due.variantKeys) expect(has('media-variants', key)).toBe(true);
    expect((await state(upload.id))?.status).toBe('quarantine');
    expect(has('media-quarantine', upload.key)).toBe(true);
    expect(await answerKept()).toBe(true);

    // Released: the next run purges what was due.
    await owner`
      UPDATE legal_holds SET status = 'released', released_at = now(), released_by = ${holdAdmin}::uuid
       WHERE id = ${hold!.id}::uuid`;
    await purge();
    expect(await exists(due.id)).toBe(false);
    expect(has('media-quarantine', due.key)).toBe(false);
    expect(has('media-originals', due.key)).toBe(false);
    for (const key of due.variantKeys) expect(has('media-variants', key)).toBe(false);
    expect((await state(upload.id))?.status).toBe('deleted');
    expect(has('media-quarantine', upload.key)).toBe(false);
    expect(await answerKept()).toBe(false);
  });

  test('without storage settings: skipped with a warning in local, an error elsewhere; the part reports counts', async () => {
    const missing = (): MediaStorage => ({ ok: false, missing: ['R2_ACCESS_KEY_ID'] });
    const logger = recordingLogger();
    expect(
      await runMediaPurge({ storage: missing, appEnv: 'local' }, { database: worker, logger }),
    ).toBeNull();
    expect(logger.lines[0]).toMatchObject({
      level: 'warn',
      fields: { missing: ['R2_ACCESS_KEY_ID'] },
    });
    await expect(
      runMediaPurge({ storage: missing, appEnv: 'staging' }, { database: worker, logger }),
    ).rejects.toThrow('R2_ACCESS_KEY_ID');
    const skipped = await mediaRetentionPart({ storage: missing, appEnv: 'local' }).run({
      database: worker,
      logger,
    });
    expect(skipped).toEqual({ skipped: 1 });
    const counted = await mediaRetentionPart({ storage, appEnv: 'test', now: () => NOW }).run({
      database: worker,
      logger,
    });
    expect(Object.keys(counted).sort()).toEqual([
      'abandoned',
      'assets',
      'deletesFailed',
      'flagged',
      'held',
      'rawUploads',
      'removedAnswers',
      'voiceAnswers',
    ]);
  });

  // P-1054 (TRX-830): rejected, hidden, unmatched, failed and released media; the wider holds; the
  // raw upload sweep.
  test('flagged media is purged after purge_after (objects, variants, row)', async () => {
    const due = await asset({
      status: 'rejected',
      purgeReason: 'moderation_rejected',
      purgeInDays: -1,
    });
    const unmatched = await asset({
      status: 'processing',
      purgeReason: 'face_no_match',
      purgeInDays: -1,
    });
    const notYet = await asset({
      status: 'hidden',
      purgeReason: 'moderation_hidden',
      purgeInDays: 5,
    });
    const result = await purge();
    expect(result!.flagged).toBeGreaterThanOrEqual(2);
    for (const gone of [due, unmatched]) {
      expect(await exists(gone.id)).toBe(false);
      expect(has('media-quarantine', gone.key)).toBe(false);
      expect(has('media-originals', gone.key)).toBe(false);
      for (const key of gone.variantKeys) expect(has('media-variants', key)).toBe(false);
    }
    expect(await exists(notYet.id)).toBe(true);
    for (const key of notYet.variantKeys) expect(has('media-variants', key)).toBe(true);
  });

  test('held by an age check, a report on the media or an open case: kept', async () => {
    const flagged = () =>
      asset({ status: 'rejected', purgeReason: 'moderation_rejected', purgeInDays: -1 });
    const ageChecked = await flagged();
    const reported = await flagged();
    const inReview = await flagged();
    const decided = await flagged();
    await owner`
      INSERT INTO age_verification_requests (user_id, status, decided_at, media_id, submitted_at)
      VALUES (${member}::uuid, 'passed', now(), ${ageChecked.id}::uuid, now())`;
    const [reason] = await owner<
      { key: string }[]
    >`SELECT key FROM report_reasons ORDER BY key LIMIT 1`;
    await owner`
      INSERT INTO reports (reporter_id, subject_type, subject_id, context, reason_key, severity, sla_due_at)
      VALUES (${member}::uuid, 'media', ${reported.id}::uuid, 'spec_profile', ${reason!.key}, 3,
              now() + interval '1 day')`;
    await owner`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, sla_due_at)
      VALUES ('face_mismatch_review', ${member}::uuid, 'media_assets', ${inReview.id}::uuid,
              now() + interval '1 day')`;
    // A case already decided holds nothing.
    await owner`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, sla_due_at,
                                    status, decided_at, decision)
      VALUES ('media_review', ${member}::uuid, 'media_assets', ${decided.id}::uuid,
              now() + interval '1 day', 'decided', now(), 'reject_media')`;
    const result = await purge();
    expect(result!.held).toBeGreaterThanOrEqual(3);
    for (const kept of [ageChecked, reported, inReview]) {
      expect(await exists(kept.id)).toBe(true);
      for (const key of kept.variantKeys) expect(has('media-variants', key)).toBe(true);
    }
    expect(await exists(decided.id)).toBe(false);
    await owner`DELETE FROM moderation_cases WHERE source_id IN (${inReview.id}::uuid, ${decided.id}::uuid)`;
  });

  test("a report about the media stops holding it once that report's evidence of it is frozen (P-1054 with P-1063)", async () => {
    const flagged = () =>
      asset({ status: 'rejected', purgeReason: 'moderation_rejected', purgeInDays: -1 });
    const settled = await flagged();
    const unsettled = await flagged();
    const [reason] = await owner<
      { key: string }[]
    >`SELECT key FROM report_reasons ORDER BY key LIMIT 1`;
    const reportAbout = async (mediaId: string, frozen: string | null | 'no evidence') => {
      const [report] = await owner<{ id: string }[]>`
        INSERT INTO reports (reporter_id, subject_type, subject_id, context, reason_key, severity, sla_due_at)
        VALUES (${member}::uuid, 'media', ${mediaId}::uuid, 'spec_profile', ${reason!.key}, 3,
                now() + interval '1 day')
        RETURNING id::text AS id`;
      if (frozen === 'no evidence') return;
      await owner`
        INSERT INTO report_evidence (report_id, kind, media_id, frozen_state, frozen_at)
        VALUES (${report!.id}::uuid, 'media', ${mediaId}::uuid, ${frozen},
                ${frozen === null ? null : new Date().toISOString()}::timestamptz)`;
    };
    // Settled by evidence.freeze ('source_missing' counts as settled, as 'copied' does).
    await reportAbout(settled.id, 'source_missing');
    // Not yet frozen: the evidence still needs the live asset.
    await reportAbout(unsettled.id, null);
    // Two reports about one media: B's evidence of it is frozen, but A has no evidence row, so A
    // still holds it (B's frozen copy releases only B's own hold).
    const crossed = await flagged();
    await reportAbout(crossed.id, 'no evidence');
    await reportAbout(crossed.id, 'source_missing');
    await purge();
    expect(await exists(settled.id)).toBe(false);
    expect(await exists(unsettled.id)).toBe(true);
    expect(await exists(crossed.id)).toBe(true);
  });

  test('the raw sweep never selects a held upload: a full batch of held ones does not stop it reaching an unheld one (P-1054)', async () => {
    // The release re-checks the hold, so only the sweep's own selection shows here: a held member's
    // raw uploads, a full batch of them and the oldest due, must not fill the batch and end the sweep.
    const [m] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`purge.rawbatch.${run}@example.test`}, 'Synthetic', 'active', 10) RETURNING id::text AS id`;
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`purge.rawbatch.${run}@example.com`}, 'Test Admin', 'rawbatch', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    try {
      await owner`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${m!.id}::uuid, 'Synthetic hold', ${a!.id}::uuid,
                now() + interval '30 days', 'pending_approval')`;
      const held: { id: string; key: string }[] = [];
      for (let i = 0; i < PURGE_BATCH; i += 1) {
        held.push(
          await asset({
            user: m!.id,
            kind: 'voice_prompt',
            status: 'active',
            rawKept: true,
            createdHoursAgo: 24 * 3650 + i,
          }),
        );
      }
      const unheld = await asset({ kind: 'voice_prompt', status: 'active', rawKept: true });
      await purge();
      expect(has('media-quarantine', unheld.key)).toBe(false);
      const [after] = await owner<{ raw_deleted: boolean }[]>`
        SELECT raw_deleted_at IS NOT NULL AS raw_deleted FROM media_assets WHERE id = ${unheld.id}::uuid`;
      expect(after!.raw_deleted).toBe(true);
      const [kept] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM media_assets
         WHERE user_id = ${m!.id}::uuid AND raw_deleted_at IS NULL`;
      expect(kept!.n).toBe(PURGE_BATCH);
      for (const h of held) expect(has('media-quarantine', h.key)).toBe(true);
    } finally {
      await owner`DELETE FROM legal_holds WHERE scope_id = ${m!.id}::uuid`;
      await owner`DELETE FROM users WHERE id = ${m!.id}::uuid`;
      await owner`DELETE FROM admin_users WHERE id = ${a!.id}::uuid`;
    }
  });

  test('the raw sweep deletes leftover raw uploads and skips held assets', async () => {
    const rawState = async (id: string) => {
      const [row] = await owner<{ raw_deleted: boolean }[]>`
        SELECT raw_deleted_at IS NOT NULL AS raw_deleted FROM media_assets WHERE id = ${id}::uuid`;
      return row?.raw_deleted;
    };
    // Active as a voice prompt: an active photo needs a face match and an approval (baseline CHECK).
    const settled = await asset({ kind: 'voice_prompt', status: 'active', rawKept: true });
    const rejected = await asset({ status: 'rejected', rawKept: true });
    const waiting = await asset({ status: 'processing', rawKept: true });
    const failed = await asset({ status: 'failed', rawKept: true });
    const [m] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`purge.raw.${run}@example.test`}, 'Synthetic', 'active', 10) RETURNING id::text AS id`;
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`purge.raw.${run}@example.com`}, 'Test Admin', 'raw', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    try {
      const held = await asset({
        user: m!.id,
        kind: 'voice_prompt',
        status: 'active',
        rawKept: true,
      });
      await owner`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${m!.id}::uuid, 'Synthetic hold', ${a!.id}::uuid,
                now() + interval '30 days', 'pending_approval')`;
      const result = await purge();
      expect(result!.rawUploads).toBeGreaterThanOrEqual(2);
      for (const gone of [settled, rejected]) {
        expect(has('media-quarantine', gone.key)).toBe(false);
        expect(await rawState(gone.id)).toBe(true);
        // Only the raw upload: the row and its renditions stay.
        expect(await exists(gone.id)).toBe(true);
        for (const key of gone.variantKeys) expect(has('media-variants', key)).toBe(true);
      }
      // Still waiting for the pipeline (moderation pending), failed (kept for its purge), held.
      for (const kept of [waiting, failed, held]) {
        expect(has('media-quarantine', kept.key)).toBe(true);
        expect(await rawState(kept.id)).toBe(false);
      }
    } finally {
      await owner`DELETE FROM legal_holds WHERE scope_id = ${m!.id}::uuid`;
      await owner`DELETE FROM users WHERE id = ${m!.id}::uuid`;
      await owner`DELETE FROM admin_users WHERE id = ${a!.id}::uuid`;
    }
  });
});

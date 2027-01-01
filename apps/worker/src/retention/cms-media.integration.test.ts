import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { MediaStorage, MediaTargets } from '../media/settings';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { SiteDeployUnavailableError, type SiteDeployer } from '../site/deployer';
import { fakeSiteDeployer } from '../site/deployer-fake.test-support';
import { withdrawStories } from '../jobs/stories-withdraw';
import {
  ABANDONED_UPLOAD_HOURS,
  CMS_ARCHIVED_MEDIA_DAYS_KEY,
  cmsArchivedMediaPart,
  parseCmsArchivedMediaDays,
  parseStoryWithdrawnMediaHours,
  purgeCmsMedia,
  siteMediaPrefix,
  STORY_WITHDRAWN_MEDIA_HOURS_KEY,
} from './cms-media';

// The CMS media part of retention.purge on PostgreSQL and S3, as app_worker (P-1070; TRX-846;
// migration 0319). Fixtures are written by the owner login with the workflow triggers off; every
// run is limited to this file's own library items (`onlyMediaIds`; the suites share a database);
// the keys are set only through withRemoteConfigForTest; members are removed under the shared lock.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe.skipIf(!databaseTestsReady || !migrationUrl)('retention.purge cms-media part', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const targets: MediaTargets = {
    quarantine: target('media-quarantine'),
    originals: target('media-originals'),
    variants: target('media-variants'),
  };
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const media: string[] = [];
  const stories: string[] = [];
  const blocks: string[] = [];
  const investorDocs: string[] = [];
  let admin = '';
  let n = 0;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p1070.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    admin = a!.id;
  });

  afterAll(async () => {
    const entities = [...stories, ...blocks, ...investorDocs];
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM content_revisions WHERE entity_id = ANY (${entities}::text[])`;
      await tx`DELETE FROM story_consents WHERE story_id = ANY (${lit(stories)}::uuid[])`;
      await tx`DELETE FROM stories WHERE id = ANY (${lit(stories)}::uuid[])`;
      await tx`DELETE FROM site_blocks WHERE id = ANY (${lit(blocks)}::uuid[])`;
      await tx`DELETE FROM investor_documents WHERE id = ANY (${lit(investorDocs)}::uuid[])`;
    });
    await owner`DELETE FROM media_library WHERE id = ANY (${lit(media)}::uuid[])`;
    if (users.length > 0) {
      await locked(async () => {
        await owner`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`;
        await owner`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
      });
    }
    if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
    await owner.end();
    await worker.close();
    await s3.stop();
  }, LOCK_WAIT_MS);

  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p1070.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  /** A library item, archived `archivedAgoMs` ago (null: not archived), with two renditions. */
  const item = async (archivedAgoMs: number | null) => {
    const id = crypto.randomUUID();
    const key = `cms/${id}/f.jpg`;
    const renditions = [`cms/${id}/w640.webp`, `cms/${id}/w1280.webp`];
    await owner`
      INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                 licence_ref, status, processed_at, renditions, archived_at)
      VALUES (${id}::uuid, ${key}, 'image', 'image/jpeg', 3, 'alt.synthetic', 'owned', 'LOG-1',
              'ready', now(),
              ${JSON.stringify(renditions.map((k) => ({ key: k, mime: 'image/webp', bytes: 3 })))}::text::jsonb,
              ${archivedAgoMs === null ? null : ago(archivedAgoMs)}::timestamptz)`;
    media.push(id);
    s3.seed('media-quarantine', key, Uint8Array.from([1, 2, 3]), 'image/jpeg');
    for (const k of renditions) s3.seed('media-variants', k, Uint8Array.from([4, 5]), 'image/webp');
    return { id, key, renditions };
  };

  /** Rows inserted with the workflow triggers off. */
  const replica = <T>(query: (tx: postgres.TransactionSql) => Promise<T>) =>
    owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return query(tx);
    }) as Promise<T>;

  /**
   * A story using `image` and `photos`. `withdrawnAgoMs`: the story itself marked withdrawn then;
   * `consentWithdrawnAgoMs`: only a partner's consent withdrawn then (stage 1's gaps), with
   * `userId` on that consent.
   */
  const story = async (over: {
    image?: string;
    photos?: string[];
    withdrawnAgoMs?: number;
    consentWithdrawnAgoMs?: number;
    userId?: string;
  }) => {
    const id = await replica(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO stories (slug, locale, title, body_md, status, image_id, photo_ids,
                             consent_scopes, consent_status, withdrawn_at)
        VALUES (${`p1070-${run}-${stories.length}`}, 'en', 'Synthetic', 'Body', 'draft',
                ${over.image ?? null}::uuid, ${lit(over.photos ?? [])}::uuid[], '{text,photos}',
                ${over.withdrawnAgoMs === undefined ? 'active' : 'withdrawn'},
                ${over.withdrawnAgoMs === undefined ? null : ago(over.withdrawnAgoMs)}::timestamptz)
        RETURNING id::text AS id`;
      await tx`
        INSERT INTO story_consents (story_id, partner_no, user_id, first_name, email_hash,
                                    confirmed_at, withdrawn_at)
        VALUES (${row!.id}::uuid, 1, ${over.userId ?? null}::uuid, 'Synthetic',
                sha256(${`p1070-${run}-${stories.length}`}::bytea), now() - interval '30 days',
                ${over.consentWithdrawnAgoMs === undefined ? null : ago(over.consentWithdrawnAgoMs)}::timestamptz)`;
      return row!.id;
    });
    stories.push(id);
    return id;
  };

  const state = async (file: { id: string; key: string; renditions: string[] }) => {
    const [row] = await owner<{ archived: boolean }[]>`
      SELECT archived_at IS NOT NULL AS archived FROM media_library WHERE id = ${file.id}::uuid`;
    return {
      row: row ? (row.archived ? 'archived' : 'active') : 'gone',
      original: s3.objects.has(`media-quarantine/${file.key}`),
      renditions: file.renditions.filter((k) => s3.objects.has(`media-variants/${k}`)).length,
    };
  };
  const KEPT = { row: 'archived', original: true, renditions: 2 };
  const GONE = { row: 'gone', original: false, renditions: 0 };

  const ZERO = {
    purgedWithdrawn: 0,
    purgedArchived: 0,
    archived: 0,
    held: 0,
    keptLive: 0,
    purgedAbandoned: 0,
    keptAttached: 0,
    retriedDeleted: 0,
    retryFailed: 0,
    deletesFailed: 0,
  };

  /** P-1393: the media_object_deletions rows listing these keys, by bucket. */
  const listedFor = async (keys: readonly string[]) =>
    owner<{ id: string; bucket: string; source: string; attempts: number }[]>`
      SELECT id::text AS id, bucket, source, attempts FROM media_object_deletions
       WHERE storage_key = ANY (${keys}::text[]) ORDER BY bucket, storage_key`;
  /** P-1393: the retry, limited to these listed rows. */
  const retryListed = (ids: readonly string[]) =>
    purgeCmsMedia(worker, targets, {
      onlyMediaIds: [],
      onlyDeletionIds: ids,
      batchSize: 10,
      deleteTimeoutMs: 1_000,
    });

  /**
   * GAP-MOD15-33: an upload left `status`, its upload URL issued `createdAgoMs` ago, with its
   * original in quarantine (none for a rejected one: the API deleted it) and no renditions.
   */
  const upload = async (status: 'uploading' | 'rejected' | 'ready', createdAgoMs: number) => {
    const id = crypto.randomUUID();
    const key = `cms/${id}/f.jpg`;
    await owner`
      INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                 licence_ref, status, created_at)
      VALUES (${id}::uuid, ${key}, 'image', 'image/jpeg', 3, 'alt.synthetic', 'owned', 'LOG-1',
              ${status}, ${ago(createdAgoMs)}::timestamptz)`;
    media.push(id);
    if (status !== 'rejected') {
      s3.seed('media-quarantine', key, Uint8Array.from([1, 2, 3]), 'image/jpeg');
    }
    return { id, key, renditions: [] as string[] };
  };
  const rowOf = async (id: string) =>
    (await owner`SELECT 1 FROM media_library WHERE id = ${id}::uuid`).length === 1;
  const MINUTE = 60_000;
  const purge = (
    scope: string[],
    days: number | null = null,
    over: MediaTargets = targets,
    site?: SiteDeployer,
  ) =>
    withRemoteConfigForTest(
      { [STORY_WITHDRAWN_MEDIA_HOURS_KEY]: 24, [CMS_ARCHIVED_MEDIA_DAYS_KEY]: days },
      () =>
        purgeCmsMedia(worker, over, {
          onlyMediaIds: scope,
          batchSize: 2,
          deleteTimeoutMs: 1_000,
          ...(site ? { site } : {}),
        }),
    );

  test('P-1070: a withdrawn story photo past 24 h is purged (original, renditions, row; image_id nulled); one within 24 h is kept; a second run changes nothing', async () => {
    const past = await item(0);
    const pastPhoto = await item(0);
    const recent = await item(0);
    const pastStory = await story({
      image: past.id,
      photos: [pastPhoto.id],
      withdrawnAgoMs: 25 * HOUR,
    });
    await story({ image: recent.id, withdrawnAgoMs: HOUR });
    const scope = [past.id, pastPhoto.id, recent.id];
    expect(await purge(scope)).toEqual({ ...ZERO, purgedWithdrawn: 2 });
    expect({
      past: await state(past),
      pastPhoto: await state(pastPhoto),
      recent: await state(recent),
    }).toEqual({ past: GONE, pastPhoto: GONE, recent: KEPT });
    const [row] = await owner<{ image: string | null }[]>`
      SELECT image_id::text AS image FROM stories WHERE id = ${pastStory}::uuid`;
    expect(row!.image).toBeNull();
    // A second run finds nothing more.
    expect(await purge(scope)).toEqual(ZERO);
    expect(await state(recent)).toEqual(KEPT);
  });

  test('P-1187: a promoted photo an editor dropped from photo_ids is still the story’s: stories.withdraw archives it and the purge deletes it within 24 h; one of an active story stays', async () => {
    const dropped = await item(null);
    const control = await item(null);
    // A partner withdrew 30 h ago; the story itself is not marked yet (stories.withdraw does it).
    const withdrawn = await story({ photos: [], consentWithdrawnAgoMs: 30 * HOUR });
    const active = await story({ photos: [] });
    for (const [file, storyId] of [
      [dropped, withdrawn],
      [control, active],
    ] as const) {
      await owner`
        UPDATE media_library SET source_upload_id = ${crypto.randomUUID()}::uuid,
               source_story_id = ${storyId}::uuid
         WHERE id = ${file.id}::uuid`;
    }
    expect(await withdrawStories(worker, { onlyIds: [withdrawn, active] })).toEqual({
      stories: 1,
      unpublished: 0,
    });
    expect({ dropped: await state(dropped), control: await state(control) }).toEqual({
      dropped: KEPT,
      control: { row: 'active', original: true, renditions: 2 },
    });
    expect(await purge([dropped.id, control.id])).toEqual({ ...ZERO, purgedWithdrawn: 1 });
    expect({ dropped: await state(dropped), control: await state(control) }).toEqual({
      dropped: GONE,
      control: { row: 'active', original: true, renditions: 2 },
    });
  });

  test('P-1070: a photo stage 1 left unarchived (only a partner withdrew) is found and archived, then purged once due', async () => {
    const notDue = await item(null);
    const due = await item(null);
    await story({ photos: [notDue.id], consentWithdrawnAgoMs: HOUR });
    await story({ photos: [due.id], consentWithdrawnAgoMs: 30 * HOUR });
    expect(await purge([notDue.id, due.id])).toEqual({ ...ZERO, archived: 2, purgedWithdrawn: 1 });
    expect({ notDue: await state(notDue), due: await state(due) }).toEqual({
      notDue: KEPT,
      due: GONE,
    });
  });

  test('P-1070: a legal hold on a story partner keeps a due photo, counted as held', async () => {
    const userId = await member();
    const file = await item(0);
    await story({ image: file.id, withdrawnAgoMs: 48 * HOUR, userId });
    await owner`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('user', ${userId}::uuid, 'Synthetic hold for P-1070', ${admin}::uuid,
              now() + interval '30 days', 'live')`;
    expect(await purge([file.id])).toEqual({ ...ZERO, held: 1 });
    expect(await state(file)).toEqual(KEPT);
  });

  test('P-1070: an archived item is kept while retention.cms_archived_media_days is unset; once set and past it, purged', async () => {
    const file = await item(40 * 24 * HOUR);
    const fresh = await item(10 * 24 * HOUR);
    expect(await purge([file.id, fresh.id], null)).toEqual(ZERO);
    expect(await state(file)).toEqual(KEPT);
    expect(await purge([file.id, fresh.id], 30)).toEqual({ ...ZERO, purgedArchived: 1 });
    expect({ file: await state(file), fresh: await state(fresh) }).toEqual({
      file: GONE,
      fresh: KEPT,
    });
  });

  test('P-1070: an archived item still named in a live published snapshot is kept, counted as kept live', async () => {
    const file = await item(400 * 24 * HOUR);
    const revision = crypto.randomUUID();
    const blockId = await replica(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO site_blocks (key, locale, kind, content, status, live_revision_id)
        VALUES (${`p1070_${run}_live`}, 'en', 'rich_text', '{}'::jsonb, 'draft', ${revision}::uuid)
        RETURNING id::text AS id`;
      await tx`
        INSERT INTO content_revisions (id, entity_type, entity_id, version, kind, status, data)
        VALUES (${revision}::uuid, 'site_blocks', ${row!.id}, 1, 'publish', 'published',
                ${JSON.stringify({ content: { image: file.id } })}::text::jsonb)`;
      return row!.id;
    });
    blocks.push(blockId);
    expect(await purge([file.id], 30)).toEqual({ ...ZERO, keptLive: 1 });
    expect(await state(file)).toEqual(KEPT);
  });

  test('P-1070: an archived item behind an investor document is never purged', async () => {
    const file = await item(400 * 24 * HOUR);
    const attachment = await item(400 * 24 * HOUR);
    const docs = await owner<{ id: string }[]>`
      INSERT INTO investor_documents (title, kind, file_id, attachment_ids)
      VALUES ('Synthetic', 'update', ${file.id}::uuid, '{}'),
             ('Synthetic', 'update', NULL, ${lit([attachment.id])}::uuid[])
      RETURNING id::text AS id`;
    investorDocs.push(...docs.map((d) => d.id));
    expect(await purge([file.id, attachment.id], 30)).toEqual(ZERO);
    expect({ file: await state(file), attachment: await state(attachment) }).toEqual({
      file: KEPT,
      attachment: KEPT,
    });
  });

  // P-1393 (TRX-1168; 0375): the objects are deleted after the item's transaction commits; a
  // delete that fails no longer keeps the row, it lists the object for the retry.
  test('P-1393: the objects are deleted only once the row is gone and committed, each still listed until it goes', async () => {
    const file = await item(0);
    await story({ image: file.id, withdrawnAgoMs: 48 * HOUR });
    const seen: { row: boolean; listed: number }[] = [];
    // Each storage call first looks, from another connection, at what is committed.
    const watching: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push({
          row: await rowOf(file.id),
          listed: (await listedFor([file.key, ...file.renditions])).length,
        });
        return fetch(input, init);
      },
      { preconnect: () => {} },
    );
    const watched = (bucket: string) => ({ ...target(bucket), fetch: watching });
    expect(
      await purge([file.id], null, {
        quarantine: watched('media-quarantine'),
        originals: watched('media-originals'),
        variants: watched('media-variants'),
      }),
    ).toEqual({ ...ZERO, purgedWithdrawn: 1 });
    expect(seen).toEqual([
      { row: false, listed: 3 },
      { row: false, listed: 2 },
      { row: false, listed: 1 },
    ]);
    expect(await state(file)).toEqual(GONE);
    expect([...(await listedFor([file.key, ...file.renditions]))]).toEqual([]);
  });

  test('P-1393: a storage delete failure lists the objects (row gone, not retried in the same run); the retry deletes them', async () => {
    const file = await item(0);
    await story({ image: file.id, withdrawnAgoMs: 48 * HOUR });
    const unreachable = { ...target('media-quarantine'), endpoint: 'http://127.0.0.1:9' };
    const broken: MediaTargets = {
      quarantine: unreachable,
      originals: unreachable,
      variants: unreachable,
    };
    const keys = [file.key, ...file.renditions];
    try {
      // Listed before the run, so the run's retry has them in scope: the purge lists them again
      // (kept, one row per object), fails each once, and its retry leaves them for the next run.
      const early = await owner<{ id: string }[]>`
        INSERT INTO media_object_deletions (bucket, storage_key, source)
        SELECT 'variants', k, 'cms_media_purge' FROM unnest(${file.renditions}::text[]) AS k
        UNION ALL SELECT 'quarantine', ${file.key}, 'cms_media_purge'
        RETURNING id::text AS id`;
      const down = await withRemoteConfigForTest(
        { [STORY_WITHDRAWN_MEDIA_HOURS_KEY]: 24, [CMS_ARCHIVED_MEDIA_DAYS_KEY]: null },
        () =>
          purgeCmsMedia(worker, broken, {
            onlyMediaIds: [file.id],
            onlyDeletionIds: early.map((row) => row.id),
            batchSize: 2,
            deleteTimeoutMs: 1_000,
          }),
      );
      expect(down).toEqual({ ...ZERO, purgedWithdrawn: 1, deletesFailed: 3 });
      const listed = await listedFor(keys);
      expect(listed.map(({ bucket, source, attempts }) => ({ bucket, source, attempts }))).toEqual([
        { bucket: 'quarantine', source: 'cms_media_purge', attempts: 1 },
        { bucket: 'variants', source: 'cms_media_purge', attempts: 1 },
        { bucket: 'variants', source: 'cms_media_purge', attempts: 1 },
      ]);
      expect(await state(file)).toEqual({ row: 'gone', original: true, renditions: 2 });
      // With storage back, the retry deletes them and their rows.
      const up = await retryListed(listed.map((row) => row.id));
      expect([up.retriedDeleted, up.retryFailed]).toEqual([3, 0]);
      expect(await state(file)).toEqual(GONE);
      expect([...(await listedFor(keys))]).toEqual([]);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key = ANY (${keys}::text[])`;
    }
  });

  test('P-1394 (0373): a listed object is deleted and its row goes; a failure counts an attempt and keeps the row', async () => {
    const id = crypto.randomUUID();
    const key = `cms/${id}/story-photo-1.jpg`;
    const variant = `cms/${id}/w640.webp`;
    s3.seed('media-quarantine', key, Uint8Array.from([1]), 'image/jpeg');
    s3.seed('media-variants', variant, Uint8Array.from([2]), 'image/webp');
    const listed = await owner<{ id: string }[]>`
      INSERT INTO media_object_deletions (bucket, storage_key, source)
      VALUES ('quarantine', ${key}, 'story_photo_unpromote'),
             ('variants', ${variant}, 'story_photo_unpromote')
      RETURNING id::text AS id`;
    const ids = listed.map((row) => row.id);
    const rows = async () =>
      owner<{ attempts: number; tried: boolean }[]>`
        SELECT attempts, last_attempt_at IS NOT NULL AS tried FROM media_object_deletions
         WHERE id = ANY (${lit(ids)}::uuid[]) ORDER BY bucket`;
    const retry = (over: MediaTargets = targets) =>
      withRemoteConfigForTest(
        { [STORY_WITHDRAWN_MEDIA_HOURS_KEY]: 24, [CMS_ARCHIVED_MEDIA_DAYS_KEY]: null },
        () =>
          purgeCmsMedia(worker, over, {
            onlyMediaIds: [],
            onlyDeletionIds: ids,
            batchSize: 10,
            deleteTimeoutMs: 1_000,
          }),
      );
    try {
      // Storage unreachable: each delete fails, is counted, and its row stays with one attempt.
      const unreachable = { ...target('media-quarantine'), endpoint: 'http://127.0.0.1:9' };
      const down = await retry({
        quarantine: unreachable,
        originals: unreachable,
        variants: unreachable,
      });
      expect([down.retriedDeleted, down.retryFailed]).toEqual([0, 2]);
      expect([...(await rows())]).toEqual([
        { attempts: 1, tried: true },
        { attempts: 1, tried: true },
      ]);
      expect(s3.objects.has(`media-quarantine/${key}`)).toBe(true);
      // Storage back: both objects go, and so do their rows.
      const up = await retry();
      expect([up.retriedDeleted, up.retryFailed]).toEqual([2, 0]);
      expect([...(await rows())]).toEqual([]);
      expect(s3.objects.has(`media-quarantine/${key}`)).toBe(false);
      expect(s3.objects.has(`media-variants/${variant}`)).toBe(false);
      // A test scope without deletion ids retries none (the suites share the table).
      expect((await purge([])).retriedDeleted).toBe(0);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE id = ANY (${lit(ids)}::uuid[])`;
    }
  });

  test('GAP-MOD15-34: the website CDN copy is purged by the item prefix before the row; the placeholder skips it; an unavailable host keeps the row', async () => {
    expect(siteMediaPrefix('abc')).toBe('/cms/abc/');
    const file = await item(0);
    await story({ image: file.id, withdrawnAgoMs: 48 * HOUR });
    // The host cannot be reached: the row, its objects and the list are untouched (P-1393: the
    // purge runs before the item's transaction), and the item waits for the next run.
    const down = fakeSiteDeployer();
    down.failNext('purge', new SiteDeployUnavailableError('unreachable'));
    await expect(purge([file.id], null, targets, down.deployer)).rejects.toBeInstanceOf(
      SiteDeployUnavailableError,
    );
    expect(await state(file)).toEqual(KEPT);
    expect([...(await listedFor([file.key, ...file.renditions]))]).toEqual([]);
    // Back: the CDN copy is purged by prefix, then the row goes.
    const fake = fakeSiteDeployer();
    const site: SiteDeployer = {
      ...fake.deployer,
      purge: async (target, signal) => {
        expect((await state(file)).row).toBe('archived');
        return fake.deployer.purge(target, signal);
      },
    };
    expect(await purge([file.id], null, targets, site)).toEqual({ ...ZERO, purgedWithdrawn: 1 });
    expect(fake.calls).toEqual([`purge-prefix /cms/${file.id}/`]);
    expect(await state(file)).toEqual(GONE);
    // The placeholder (no CDN copy without MOD-15-OPS-01): skipped, the purge goes on.
    const other = await item(0);
    await story({ image: other.id, withdrawnAgoMs: 48 * HOUR });
    const part = cmsArchivedMediaPart({
      storage: () => ({ ok: true, targets }),
      appEnv: 'production',
      site: () => fakeSiteDeployer({ placeholder: true }).deployer,
      options: { onlyMediaIds: [other.id] },
    });
    expect(
      await withRemoteConfigForTest({ [STORY_WITHDRAWN_MEDIA_HOURS_KEY]: 24 }, () =>
        part.run({ database: worker, logger: recordingLogger() }),
      ),
    ).toEqual({ ...ZERO, purgedWithdrawn: 1 });
    expect(await state(other)).toEqual(GONE);
  });

  test('GAP-MOD15-33: an upload left uploading or rejected is kept at 23 h 59 and purged (original and row) past 24 h; a ready item is never; a second run changes nothing', async () => {
    expect(ABANDONED_UPLOAD_HOURS).toBe(24);
    const uploadingKept = await upload('uploading', 24 * HOUR - MINUTE);
    const rejectedKept = await upload('rejected', 24 * HOUR - MINUTE);
    const uploadingDue = await upload('uploading', 24 * HOUR + MINUTE);
    const rejectedDue = await upload('rejected', 24 * HOUR + MINUTE);
    const ready = await upload('ready', 30 * 24 * HOUR);
    const scope = [uploadingKept.id, rejectedKept.id, uploadingDue.id, rejectedDue.id, ready.id];
    // The site deployer is never called for an upload that was never ready.
    const fake = fakeSiteDeployer();
    expect(await purge(scope, null, targets, fake.deployer)).toEqual({
      ...ZERO,
      purgedAbandoned: 2,
    });
    expect(fake.calls).toEqual([]);
    expect({
      uploadingKept: await rowOf(uploadingKept.id),
      rejectedKept: await rowOf(rejectedKept.id),
      uploadingDue: await rowOf(uploadingDue.id),
      rejectedDue: await rowOf(rejectedDue.id),
      ready: await rowOf(ready.id),
      keptOriginal: s3.objects.has(`media-quarantine/${uploadingKept.key}`),
      dueOriginal: s3.objects.has(`media-quarantine/${uploadingDue.key}`),
      readyOriginal: s3.objects.has(`media-quarantine/${ready.key}`),
    }).toEqual({
      uploadingKept: true,
      rejectedKept: true,
      uploadingDue: false,
      rejectedDue: false,
      ready: true,
      keptOriginal: true,
      dueOriginal: false,
      readyOriginal: true,
    });
    expect(await purge(scope)).toEqual(ZERO);
  });

  test('GAP-MOD15-33: an abandoned upload named by any content, draft or live snapshot, is never purged, counted as kept attached', async () => {
    const inDraftBlock = await upload('uploading', 48 * HOUR);
    const inDraftStory = await upload('rejected', 48 * HOUR);
    const inInvestorDoc = await upload('uploading', 48 * HOUR);
    const inSnapshot = await upload('uploading', 48 * HOUR);
    const revision = crypto.randomUUID();
    const blockIds = await replica(async (tx) => {
      const draft = await tx<{ id: string }[]>`
        INSERT INTO site_blocks (key, locale, kind, content, status)
        VALUES (${`p1180_${run}_draft`}, 'en', 'rich_text',
                ${JSON.stringify({ image: inDraftBlock.id })}::text::jsonb, 'draft')
        RETURNING id::text AS id`;
      const live = await tx<{ id: string }[]>`
        INSERT INTO site_blocks (key, locale, kind, content, status, live_revision_id)
        VALUES (${`p1180_${run}_live`}, 'en', 'rich_text', '{}'::jsonb, 'draft', ${revision}::uuid)
        RETURNING id::text AS id`;
      await tx`
        INSERT INTO content_revisions (id, entity_type, entity_id, version, kind, status, data)
        VALUES (${revision}::uuid, 'site_blocks', ${live[0]!.id}, 1, 'publish', 'published',
                ${JSON.stringify({ content: { image: inSnapshot.id } })}::text::jsonb)`;
      return [draft[0]!.id, live[0]!.id];
    });
    blocks.push(...blockIds);
    await story({ image: inDraftStory.id });
    const [doc] = await owner<{ id: string }[]>`
      INSERT INTO investor_documents (title, kind, file_id, attachment_ids)
      VALUES ('Synthetic', 'update', NULL, ${lit([inInvestorDoc.id])}::uuid[])
      RETURNING id::text AS id`;
    investorDocs.push(doc!.id);
    const scope = [inDraftBlock.id, inDraftStory.id, inInvestorDoc.id, inSnapshot.id];
    expect(await purge(scope)).toEqual({ ...ZERO, keptAttached: 4 });
    expect(await Promise.all(scope.map(rowOf))).toEqual([true, true, true, true]);
    expect(s3.objects.has(`media-quarantine/${inDraftBlock.key}`)).toBe(true);
  });

  test('GAP-MOD15-33 with P-1393: a storage delete failure purges an abandoned upload and lists its original; the retry deletes it', async () => {
    const file = await upload('uploading', 48 * HOUR);
    const unreachable = { ...target('media-quarantine'), endpoint: 'http://127.0.0.1:9' };
    const broken: MediaTargets = {
      quarantine: unreachable,
      originals: unreachable,
      variants: unreachable,
    };
    try {
      expect(await purge([file.id], null, broken)).toEqual({
        ...ZERO,
        purgedAbandoned: 1,
        deletesFailed: 1,
      });
      expect(await rowOf(file.id)).toBe(false);
      expect(s3.objects.has(`media-quarantine/${file.key}`)).toBe(true);
      const listed = await listedFor([file.key]);
      expect(listed.map(({ bucket, attempts }) => ({ bucket, attempts }))).toEqual([
        { bucket: 'quarantine', attempts: 1 },
      ]);
      // With storage back, the retry deletes it.
      expect((await retryListed(listed.map((row) => row.id))).retriedDeleted).toBe(1);
      expect(s3.objects.has(`media-quarantine/${file.key}`)).toBe(false);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key = ${file.key}`;
    }
  });

  test('the keys: the hours fall back to 24 and are clamped; the days stay unset unless a number', () => {
    expect([
      parseStoryWithdrawnMediaHours('x'),
      parseStoryWithdrawnMediaHours(null),
      parseStoryWithdrawnMediaHours(0),
      parseStoryWithdrawnMediaHours(9999),
    ]).toEqual([24, 24, 1, 720]);
    expect([
      parseCmsArchivedMediaDays(null),
      parseCmsArchivedMediaDays('x'),
      parseCmsArchivedMediaDays(1),
      parseCmsArchivedMediaDays(99999),
      parseCmsArchivedMediaDays(90),
    ]).toEqual([null, null, 30, 3650, 90]);
  });

  test('the part: storage missing is skipped in local and fails elsewhere; with storage it reports counts', async () => {
    const file = await item(0);
    await story({ image: file.id, withdrawnAgoMs: 48 * HOUR });
    const missing = (): MediaStorage => ({ ok: false, missing: ['R2_ACCOUNT_ID'] });
    const context = { database: worker, logger: recordingLogger() };
    expect(await cmsArchivedMediaPart({ storage: missing, appEnv: 'local' }).run(context)).toEqual({
      skipped: 1,
    });
    await expect(
      cmsArchivedMediaPart({ storage: missing, appEnv: 'staging' }).run(context),
    ).rejects.toThrow('R2_ACCOUNT_ID');
    const part = cmsArchivedMediaPart({
      storage: () => ({ ok: true, targets }),
      appEnv: 'local',
      options: { onlyMediaIds: [file.id] },
    });
    expect(part.rules).toEqual(['cms_archived_media']);
    expect(
      await withRemoteConfigForTest({ [STORY_WITHDRAWN_MEDIA_HOURS_KEY]: 24 }, () =>
        part.run(context),
      ),
    ).toEqual({ ...ZERO, purgedWithdrawn: 1 });
    expect(await state(file)).toEqual(GONE);
  });
});

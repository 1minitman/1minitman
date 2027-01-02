import { holdFixture } from '../platform/test-holds';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type Database } from '@1minitman/db';
import { getObjectBytes } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { ExportStorage } from '../exports/settings';
import type { MediaStorage } from '../media/settings';
import {
  databaseTestsReady,
  locked,
  LOCK_WAIT_MS,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  claimMemberExport,
  createExportBuild,
  MEMBER_EXPORT_LEASE_MS,
  memberExportKey,
} from './export-build';
import {
  createExportsPurge,
  EXPORT_ORPHAN_GRACE_MS,
  exportIdOfKey,
  sweepExportOrphans,
} from './exports-purge';

// export.build and exports.purge on PostgreSQL with an S3 double (MOD-16-WRK-01, P-0691; TRX-468;
// MOD-16 rules 11 and 12). Fixtures are written by the owner login; each test works on its own
// members, and members are removed under the shared lock. The archive is opened with `unzip`, a
// reader independent of the one that wrote it.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;

describe.skipIf(!databaseTestsReady || !migrationUrl)('member data exports', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const exportsStorage = (): ExportStorage => ({ ok: true, target: target('exports') });
  const media = (): MediaStorage => ({
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
  });
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const dirs: string[] = [];
  let n = 0;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });

  const announcements: string[] = [];
  afterAll(async () => {
    if (users.length > 0) {
      await locked(async () => {
        await owner`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
      });
    }
    if (announcements.length > 0) {
      await owner`DELETE FROM in_app_announcements WHERE id = ANY (${lit(announcements)}::uuid[])`;
    }
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    await owner.end();
    await worker.close();
    await s3.stop();
  }, LOCK_WAIT_MS);

  const member = async (status = 'active') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p0691.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', ${status}::account_status_t, 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  /** This file's export rows: the job claims among them only (P-1460). */
  const exportIds: string[] = [];
  const exportRow = async (userId: string, status = 'requested', daysAgo = 0) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO data_export_requests (user_id, status, requested_on, requested_at)
      VALUES (${userId}::uuid, ${status}::export_status_t, CURRENT_DATE - ${daysAgo}::int,
              now() - make_interval(days => ${daysAgo}::int))
      RETURNING id::text AS id`;
    exportIds.push(row!.id);
    return row!.id;
  };

  const rowOf = async (id: string) =>
    (
      await owner<
        {
          status: string;
          storage_key: string | null;
          error: string | null;
          link_days: number | null;
          bytes: string | null;
        }[]
      >`
        SELECT status::text AS status, storage_key, error, bytes::text AS bytes,
               round(extract(epoch FROM link_expires_at - ready_at) / 86400)::int AS link_days
          FROM data_export_requests WHERE id = ${id}::uuid`
    )[0] ?? null;

  const build = (deps: Partial<Parameters<typeof createExportBuild>[0]> = {}) => {
    const logger = recordingLogger();
    return createExportBuild({ storage: exportsStorage, media, onlyIds: [...exportIds], ...deps })
      .handle({}, { database: worker, logger })
      .then(() => logger);
  };

  const unzip = async (bytes: Uint8Array) => {
    const dir = await mkdtemp(join(tmpdir(), 'p0691-'));
    dirs.push(dir);
    const path = join(dir, 'export.zip');
    await writeFile(path, bytes);
    const read = (name: string) => Bun.spawnSync(['unzip', '-p', path, name]).stdout.toString();
    return {
      list: Bun.spawnSync(['unzip', '-l', path]).stdout.toString(),
      tested: Bun.spawnSync(['unzip', '-t', path]).exitCode,
      read,
      raw: (name: string) => new Uint8Array(Bun.spawnSync(['unzip', '-p', path, name]).stdout),
    };
  };

  test('onlyIds claims only those rows; without it the oldest claimable row goes (P-1460)', async () => {
    const older = await exportRow(await member());
    const newer = await exportRow(await member());
    const now = new Date();
    expect((await claimMemberExport(worker, now, [newer]))?.id).toBe(newer);
    // The default is the job's: the oldest claimable row of the whole table. `older` dates from
    // -infinity, before any row another suite can leave.
    await owner`UPDATE data_export_requests SET requested_at = '-infinity' WHERE id = ${older}::uuid`;
    expect((await claimMemberExport(worker, now))?.id).toBe(older);
    await owner`DELETE FROM data_export_requests WHERE id IN (${older}::uuid, ${newer}::uuid)`;
  });

  test("rule 12: a member's archive: every file, opened by an independent reader; the other person only as a pseudonym", async () => {
    const me = await member();
    const other = await member();
    const [low, high] = [me, other].sort() as [string, string];
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${me}::uuid, 'Ada', DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    await owner`
      INSERT INTO devices (user_id, fingerprint_hash, platform, model)
      VALUES (${me}::uuid, decode(repeat('ab', 32), 'hex'), 'ios', 'Synthetic phone')`;
    const photoKey = `u/${me}/${run}/photo`;
    const photo = new Uint8Array(4096).map((_, i) => (i * 13) % 256);
    // P-1055: as media.process leaves a photo: the clean `review` rendition in `variants`, and
    // nothing in `originals` (the raw upload is only ever in quarantine).
    const reviewKey = `u/${me}/${run}/original.jpg`;
    const variants = JSON.stringify({
      review: { key: reviewKey, mime: 'image/jpeg', bytes: photo.length },
    });
    const [asset] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${me}::uuid, 'photo', ${photoKey}, 'image/jpeg', ${photo.length}, 'active',
              'not_required', 'approved', ${variants}::text::jsonb)
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${me}::uuid, ${asset!.id}::uuid, 'photo', 1, true)`;
    s3.seed('media-variants', reviewKey, photo, 'image/jpeg');
    s3.seed('media-quarantine', photoKey, new Uint8Array([0xff, 0xd8, 0xff, 0xe1]), 'image/jpeg');
    const [match] = await owner<{ id: string }[]>`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${low}::uuid, ${high}::uuid, 'match', now() + interval '1 day')
      RETURNING id::text AS id`;
    const [chat] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${low}::uuid, ${high}::uuid, ${match!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO messages (conversation_id, sender_id, body, created_at)
      VALUES (${chat!.id}::uuid, ${me}::uuid, 'Hello from me', now() - interval '3 minutes'),
             (${chat!.id}::uuid, ${other}::uuid, 'Hello back', now() - interval '2 minutes')`;
    await owner`
      INSERT INTO messages (conversation_id, sender_id, body, deleted_at, created_at)
      VALUES (${chat!.id}::uuid, ${other}::uuid, 'Taken back', now(), now() - interval '1 minute')`;
    await owner`
      INSERT INTO reactions (actor_id, target_id, kind, surface, client_reaction_id)
      VALUES (${other}::uuid, ${me}::uuid, 'like', 'for_you', ${crypto.randomUUID()}::uuid),
             (${me}::uuid, ${other}::uuid, 'like', 'for_you', ${crypto.randomUUID()}::uuid)`;
    // P-0832 (GAP-MOD11-62): an announcement the member dismissed is in their archive.
    const [notice] = await owner<{ id: string }[]>`
      INSERT INTO in_app_announcements (title_key, body_key, placement, starts_at)
      VALUES ('test.p0832.title', 'test.p0832.body', '{home_banner}', now() - interval '1 day')
      RETURNING id::text AS id`;
    announcements.push(notice!.id);
    await owner`INSERT INTO announcement_dismissals (user_id, announcement_id)
                VALUES (${me}::uuid, ${notice!.id}::uuid)`;
    const id = await exportRow(me);

    const logger = await build();
    const row = (await rowOf(id))!;
    expect(row).toMatchObject({ status: 'ready', storage_key: memberExportKey(id), error: null });
    expect(row.link_days).toBe(7);
    const bytes = await getObjectBytes(target('exports'), memberExportKey(id));
    expect(bytes).not.toBeNull();
    expect(Number(row.bytes)).toBe(bytes!.length);

    const zip = await unzip(bytes!);
    expect(zip.tested).toBe(0);
    for (const name of [
      'profile.json',
      'photos.json',
      `photos/1-${asset!.id}.jpg`,
      'matches.json',
      'messages.json',
      'payments.json',
      'README.txt',
    ]) {
      expect(zip.list).toContain(name);
    }
    expect(zip.raw(`photos/1-${asset!.id}.jpg`)).toEqual(photo);

    const profile = JSON.parse(zip.read('profile.json')) as {
      account: { id: string };
      profile: { nickname: string };
      devices: unknown[];
      announcement_dismissals: { announcement_id: string }[];
    };
    expect(profile.announcement_dismissals.map((d) => d.announcement_id)).toEqual([notice!.id]);
    expect(profile.account.id).toBe(me);
    expect(profile.profile.nickname).toBe('Ada');
    expect(profile.devices).toEqual([
      expect.objectContaining({ platform: 'ios', model: 'Synthetic phone' }),
    ]);
    const matches = JSON.parse(zip.read('matches.json')) as {
      matches: unknown[];
      reactions_given: unknown[];
      liked_you_count: number;
    };
    expect(matches.matches).toEqual([expect.objectContaining({ with: 'person-1' })]);
    expect(matches.reactions_given).toEqual([
      expect.objectContaining({ target: 'person-1', kind: 'like' }),
    ]);
    expect(matches.liked_you_count).toBe(1);
    const messages = JSON.parse(zip.read('messages.json')) as {
      conversations: { with: string; messages: { sender: string; body: string | null }[] }[];
    };
    expect(messages.conversations[0]!.with).toBe('person-1');
    expect(
      messages.conversations[0]!.messages.map((m: { sender: string; body: string | null }) => [
        m.sender,
        m.body,
      ]),
    ).toEqual([
      ['me', 'Hello from me'],
      ['person-1', 'Hello back'],
      ['person-1', null],
    ]);

    // Rule 12 and the security exclusions: never the other member, an object key or a hash.
    const everything = [
      'profile.json',
      'photos.json',
      'matches.json',
      'messages.json',
      'payments.json',
      'README.txt',
    ]
      .map((name) => zip.read(name))
      .join('\n');
    expect(everything).not.toContain(other);
    expect(everything).not.toContain(photoKey);
    expect(everything).not.toContain(reviewKey);
    expect(everything).not.toContain('fingerprint');
    expect(everything).not.toContain('Taken back');

    // Counts only in the log.
    const logged = JSON.stringify(logger.lines);
    expect(logged).not.toContain(me);
    expect(logged).not.toContain(memberExportKey(id));
  });

  test('a block is told only to the blocker: the member blocked reads an unmatch (MOD-09 rule 12)', async () => {
    const blocker = await member();
    const blocked = await member();
    const [low, high] = [blocker, blocked].sort() as [string, string];
    const [match] = await owner<{ id: string }[]>`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${low}::uuid, ${high}::uuid, 'match', now() + interval '1 day')
      RETURNING id::text AS id`;
    const [chat] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${low}::uuid, ${high}::uuid, ${match!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`;
    // As block finalize (0106) leaves them: the block, the match ended by the blocker, the chat closed.
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface, undo_until)
                VALUES (${blocker}::uuid, ${blocked}::uuid, 'chat_actions', now() - interval '1 minute')`;
    await owner`UPDATE matches SET status = 'blocked', ended_at = now(), ended_by = ${blocker}::uuid,
                  ended_reason = 'block' WHERE id = ${match!.id}::uuid`;
    await owner`UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'blocked'
                WHERE id = ${chat!.id}::uuid`;
    const ofBlocker = await exportRow(blocker);
    const ofBlocked = await exportRow(blocked);
    for (let i = 0; i < 4; i += 1) await build();
    const read = async (id: string) => {
      const zip = await unzip((await getObjectBytes(target('exports'), memberExportKey(id)))!);
      return {
        matches: JSON.parse(zip.read('matches.json')) as {
          matches: { status: string; ended_reason: string; ended_by: string }[];
        },
        messages: JSON.parse(zip.read('messages.json')) as {
          conversations: { closed_reason: string }[];
        },
      };
    };
    const blockerView = await read(ofBlocker);
    expect(blockerView.matches.matches[0]).toMatchObject({
      status: 'blocked',
      ended_reason: 'block',
      ended_by: 'me',
    });
    expect(blockerView.messages.conversations[0]).toMatchObject({ closed_reason: 'blocked' });
    const blockedView = await read(ofBlocked);
    expect(blockedView.matches.matches[0]).toMatchObject({
      status: 'unmatched',
      ended_reason: 'unmatch',
      ended_by: 'person-1',
    });
    expect(blockedView.messages.conversations[0]).toMatchObject({ closed_reason: 'unmatched' });
    expect(JSON.stringify(blockedView)).not.toContain('block');
  });

  test('an erased member is never exported; a held request is never built', async () => {
    const erased = await member('deleted');
    const gone = await exportRow(erased);
    const waiting = await member();
    const held = await exportRow(waiting, 'held');
    await build();
    await build();
    expect(await rowOf(gone)).toMatchObject({
      status: 'failed',
      error: 'member_erased',
      storage_key: null,
    });
    expect(await rowOf(held)).toMatchObject({ status: 'held', storage_key: null });
  });

  test('a stale claim is taken over; a fresh one is left alone', async () => {
    const stale = await exportRow(await member());
    const fresh = await exportRow(await member());
    await owner`UPDATE data_export_requests SET status = 'building',
                  claimed_at = now() - make_interval(secs => ${MEMBER_EXPORT_LEASE_MS / 1000 + 60}::int)
                WHERE id = ${stale}::uuid`;
    await owner`UPDATE data_export_requests SET status = 'building', claimed_at = now()
                WHERE id = ${fresh}::uuid`;
    for (let i = 0; i < 3; i += 1) await build();
    expect(await rowOf(stale)).toMatchObject({ status: 'ready', error: null });
    expect((await rowOf(fresh))!.status).toBe('building');
  });

  test('a failed build is retried by the admin retry and builds again over the same key', async () => {
    const id = await exportRow(await member());
    await build({ storage: () => ({ ok: false, missing: ['R2_BUCKET_EXPORTS'] }) });
    expect(await rowOf(id)).toMatchObject({ status: 'failed', error: 'storage_not_configured' });
    // The console's retry (admin-export-store.ts): failed → requested, error cleared.
    await owner`UPDATE data_export_requests SET status = 'requested', error = NULL WHERE id = ${id}::uuid`;
    for (let i = 0; i < 3 && (await rowOf(id))!.status !== 'ready'; i += 1) await build();
    expect(await rowOf(id)).toMatchObject({ status: 'ready', storage_key: memberExportKey(id) });
  });

  test('exports.purge: an expired link loses its file; a 30-day-old row goes; a second run changes nothing', async () => {
    const me = await member();
    const expiring = await exportRow(me, 'requested', 2);
    for (let i = 0; i < 5 && (await rowOf(expiring))!.status !== 'ready'; i += 1) await build();
    expect(await rowOf(expiring)).toMatchObject({ status: 'ready', error: null });
    await owner`UPDATE data_export_requests SET ready_at = now() - interval '8 days',
                  link_expires_at = now() - interval '1 day' WHERE id = ${expiring}::uuid`;
    const old = await exportRow(me, 'failed', 31);
    const purge = () =>
      createExportsPurge({ storage: exportsStorage, appEnv: 'test' }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
    await purge();
    expect(await rowOf(expiring)).toMatchObject({ status: 'expired', storage_key: null });
    expect(await getObjectBytes(target('exports'), memberExportKey(expiring))).toBeNull();
    expect(await rowOf(old)).toBeNull();
    await purge();
    expect(await rowOf(expiring)).toMatchObject({ status: 'expired', storage_key: null });
  });

  test('P-1058: under a legal hold the file still goes at link expiry, but the 30-day-old row stays', async () => {
    const holds = holdFixture();
    try {
      const held = await member();
      const free = await member();
      await holds.hold('user', held);
      const expiring = await exportRow(held, 'requested', 2);
      for (let i = 0; i < 5 && (await rowOf(expiring))!.status !== 'ready'; i += 1) await build();
      expect(await rowOf(expiring)).toMatchObject({ status: 'ready' });
      await owner`UPDATE data_export_requests SET ready_at = now() - interval '8 days',
                    link_expires_at = now() - interval '1 day' WHERE id = ${expiring}::uuid`;
      const heldOld = await exportRow(held, 'failed', 31);
      const freeOld = await exportRow(free, 'failed', 31);
      await createExportsPurge({ storage: exportsStorage, appEnv: 'test' }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      // The link is a security control: the archive goes even under a hold (coordinator ruling).
      expect(await rowOf(expiring)).toMatchObject({ status: 'expired', storage_key: null });
      expect(await getObjectBytes(target('exports'), memberExportKey(expiring))).toBeNull();
      expect(await rowOf(heldOld)).not.toBeNull();
      expect(await rowOf(freeOld)).toBeNull();
    } finally {
      await holds.cleanup();
    }
  });

  // ---- the orphan sweep (P-0709, TRX-487; GAP-MOD16-50; coordinator rulings of 20 Dec 2026) -----

  const aged = new Date(Date.now() - EXPORT_ORPHAN_GRACE_MS - 60_000);
  const archive = (bucket: string, key: string, at: Date) =>
    s3.seed(bucket, key, new Uint8Array([1, 2, 3]), 'application/zip', at);
  const stored = (bucket: string, key: string) => s3.objects.has(`${bucket}/${key}`);

  test('orphans: an archive no row names, older than a day, goes; a fresh one, one with a row and a malformed key stay', async () => {
    const bucket = 'exports-orphans';
    const orphan = memberExportKey(crypto.randomUUID());
    const fresh = memberExportKey(crypto.randomUUID());
    const me = await member();
    const rowed = memberExportKey(await exportRow(me, 'failed', 2));
    archive(bucket, orphan, aged);
    archive(bucket, fresh, new Date());
    archive(bucket, rowed, aged);
    archive(bucket, 'data-exports/notes.txt', aged);
    archive(bucket, 'data-exports/NOT-A-UUID.zip', aged);

    const counts = await sweepExportOrphans(worker, target(bucket), new Date());
    expect(counts).toEqual({
      scanned: 5,
      deleted: 1,
      kept: 2,
      malformed: 2,
      listFailed: 0,
      deleteFailed: 0,
    });
    expect(stored(bucket, orphan)).toBe(false);
    for (const key of [fresh, rowed, 'data-exports/notes.txt', 'data-exports/NOT-A-UUID.zip']) {
      expect(stored(bucket, key)).toBe(true);
    }
  });

  test('orphans: a key outside data-exports/ that the store returns anyway is never deleted', async () => {
    const bucket = 'exports-outside';
    const outside = `admin-exports/${crypto.randomUUID()}.zip`;
    const lookalike = `data-exportsX/${crypto.randomUUID()}.zip`;
    archive(bucket, outside, aged);
    archive(bucket, lookalike, aged);
    // A store that answers keys outside the prefix anyway: they are added to its real listing.
    const extra = [outside, lookalike]
      .map(
        (key) =>
          `<Contents><Key>${key}</Key><LastModified>${aged.toISOString()}</LastModified></Contents>`,
      )
      .join('');
    const ignoresPrefix = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.searchParams.get('list-type') !== '2') return res;
      const xml = (await res.text()).replace('</ListBucketResult>', `${extra}</ListBucketResult>`);
      return new Response(xml, { status: res.status, headers: res.headers });
    }) as unknown as typeof fetch;
    const counts = await sweepExportOrphans(
      worker,
      { ...target(bucket), fetch: ignoresPrefix },
      new Date(),
    );
    expect(counts.deleted).toBe(0);
    expect(stored(bucket, outside)).toBe(true);
    expect(stored(bucket, lookalike)).toBe(true);
    expect(exportIdOfKey(outside)).toBeNull();
    expect(exportIdOfKey(lookalike)).toBeNull();
  });

  test('orphans: a refused or timed-out listing is counted and logged; the earlier stages still finish and the job does not throw', async () => {
    const me = await member();
    const old = await exportRow(me, 'failed', 31);
    const refuseList = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.searchParams.get('list-type') === '2'
        ? Promise.resolve(new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }))
        : fetch(input, init);
    }) as unknown as typeof fetch;
    const timeOut = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.searchParams.get('list-type') === '2'
        ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
        : fetch(input, init);
    }) as unknown as typeof fetch;
    for (const failing of [refuseList, timeOut]) {
      const logger = recordingLogger();
      await createExportsPurge({
        storage: () => ({ ok: true, target: { ...target('exports'), fetch: failing } }),
        appEnv: 'test',
      }).handle({}, { database: worker, logger });
      const warned = logger.lines.find((line) => line.message.includes('orphan sweep incomplete'));
      expect(warned?.fields).toMatchObject({ listFailed: 1, deleted: 0 });
      // Counts only: no key, so no export id, in any line.
      expect(JSON.stringify(logger.lines)).not.toContain('data-exports/');
    }
    expect(await rowOf(old)).toBeNull();
  });

  // Review of #685: the job itself runs the sweep, with a grace of about a day.
  test('exports.purge runs the sweep: no row and over a day old goes; no row and an hour old, and a row with an old archive, stay', async () => {
    const hour = new Date(Date.now() - 60 * 60_000);
    const dayAndMore = new Date(Date.now() - 25 * 60 * 60_000);
    const orphan = memberExportKey(crypto.randomUUID());
    const young = memberExportKey(crypto.randomUUID());
    const me = await member();
    const rowed = memberExportKey(await exportRow(me, 'failed', 2));
    const temp = `data-exports/${crypto.randomUUID()}.tmp`;
    archive('exports', orphan, dayAndMore);
    archive('exports', young, hour);
    archive('exports', rowed, dayAndMore);
    archive('exports', temp, dayAndMore);
    const logger = recordingLogger();
    await createExportsPurge({ storage: exportsStorage, appEnv: 'test' }).handle(
      {},
      { database: worker, logger },
    );
    expect(stored('exports', orphan)).toBe(false);
    expect(stored('exports', young)).toBe(true);
    expect(stored('exports', rowed)).toBe(true);
    // Not `{export id}.zip`: never touched.
    expect(stored('exports', temp)).toBe(true);
    expect(exportIdOfKey(temp)).toBeNull();
    expect(JSON.stringify(logger.lines)).not.toContain('data-exports/');
  });

  test('orphans: a refused delete is counted, not thrown, and the object stays for the next run', async () => {
    const bucket = 'exports-refused';
    const orphan = memberExportKey(crypto.randomUUID());
    archive(bucket, orphan, aged);
    const refuseDelete = ((input: string | URL | Request, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'DELETE'
        ? Promise.resolve(new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }))
        : fetch(input, init)) as unknown as typeof fetch;
    const counts = await sweepExportOrphans(
      worker,
      { ...target(bucket), fetch: refuseDelete },
      new Date(),
    );
    expect(counts).toMatchObject({ scanned: 1, deleted: 0, deleteFailed: 1, listFailed: 0 });
    expect(stored(bucket, orphan)).toBe(true);
  });

  test('orphans: every page is read, and the continuation token is decoded (a key with & on a page edge)', async () => {
    const bucket = 'exports-pages';
    // `&` sorts before every hex digit; as an escaped token (`&amp;b`) it would sort before itself,
    // so an undecoded token reads the same page again and again.
    const edge = 'data-exports/&b.zip';
    const orphans = [crypto.randomUUID(), crypto.randomUUID()].map(memberExportKey);
    archive(bucket, edge, aged);
    for (const key of orphans) archive(bucket, key, aged);
    const counts = await sweepExportOrphans(worker, target(bucket), new Date(), undefined, 1);
    expect(counts).toEqual({
      scanned: 3,
      deleted: 2,
      kept: 0,
      malformed: 1,
      listFailed: 0,
      deleteFailed: 0,
    });
    for (const key of orphans) expect(stored(bucket, key)).toBe(false);
    expect(stored(bucket, edge)).toBe(true);
  });
});

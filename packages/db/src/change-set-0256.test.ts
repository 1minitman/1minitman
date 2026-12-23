import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0256_pending_upgrade_media.sql (P-0886, TRX-661; TRX-068; GAP-MOD10-13,
// GAP-MOD04-02): media an upgrade flow takes above the current cap is hidden `pending_upgrade`
// until now + `media.pending_upgrade_days`; a grant that raises the role shows it again up to the
// new limits, after what a lapse hid, and once nothing waits clears the member's pending_upgrade
// removed-slot hides; no other hide moves. Fixtures are committed by the owner and deleted at the
// end; grants run as the worker login in a transaction that is rolled back.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const open = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = open(urls.owner);
const worker = open(urls.worker);
type Sql = postgres.TransactionSql;

const made: string[] = [];

afterAll(async () => {
  if (made.length > 0) {
    await owner.begin(async (tx) => {
      await tx`DELETE FROM profile_media_removed_hides WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM profile_media WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM media_assets WHERE user_id = ANY(${made}::uuid[])`;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM role_history WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM entitlement_grants WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    });
  }
  await Promise.all([owner.end(), worker.end()]);
});

class Rollback extends Error {}
const rolledBack = async <T>(sql: postgres.Sql, fn: (tx: Sql) => PromiseLike<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await sql.begin(async (tx) => {
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** A verified member (ACTIVE, free), committed by the owner. */
const member = async () => {
  const id = crypto.randomUUID();
  made.push(id);
  await owner`INSERT INTO users (id, email, first_name, status, role, is_verified, verified_at)
              VALUES (${id}, ${`m0256-${id}@example.invalid`}, 'Synthetic', 'active',
                      'ACTIVE'::member_role_t, true, now())`;
  await owner`INSERT INTO entitlement_grants (user_id, source, grants_verified)
              VALUES (${id}, 'badge', true)`;
  return id;
};

/** `count` photo slots from position 1 (photo 1 is the main), committed; their ids in order. */
const photos = async (userId: string, count: number) => {
  const ids: string[] = [];
  for (let position = 1; position <= count; position += 1) {
    const [asset] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, upgrade_plan)
      VALUES (${userId}, 'photo', ${`t0256/${crypto.randomUUID()}`}, 'image/jpeg', 100,
              ${position > 1 ? 'premium' : null}::plan_t)
      RETURNING id::text`;
    await owner`INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
                VALUES (${userId}, ${asset!.id}, 'photo', ${position}, ${position === 1})`;
    ids.push(asset!.id);
  }
  return ids;
};

const limitOf = async (role: string, key: string): Promise<number | null> => {
  const [row] = await owner<{ value: unknown }[]>`
    SELECT value FROM role_entitlements WHERE role = ${role}::member_role_t AND entitlement_key = ${key}`;
  return (row?.value ?? null) as number | null;
};

const hide = (sql: postgres.Sql | Sql, userId: string, mediaId: string) =>
  sql`SELECT hide_pending_upgrade(${userId}::uuid, ${mediaId}::uuid)`;

const grant = (tx: Sql, userId: string, plan: string) =>
  tx`SELECT grant_entitlement(${userId}::uuid, 'subscription'::grant_source_t, NULL, ${plan}::plan_t,
                              NULL, NULL, 'test_grant', 'system'::actor_kind_t, NULL)`;

const mediaOf = (sql: postgres.Sql | Sql, userId: string) =>
  sql<{ id: string; reason: string | null; days: number | null }[]>`
    SELECT media_id::text AS id, hidden_reason AS reason,
           round(extract(epoch FROM hidden_until - now()) / 86400)::int AS days
      FROM profile_media WHERE user_id = ${userId} ORDER BY kind, position`;

const pendingIds = (rows: { id: string; reason: string | null }[]) =>
  rows.filter((r) => r.reason === 'pending_upgrade').map((r) => r.id);

describe.skipIf(!ready)('migration 0256: media an upgrade flow takes waits for the plan', () => {
  test('media.pending_upgrade_days: 30 days proposed, 1..365, private; media_assets.upgrade_plan only premium or gold, on a photo or clip', async () => {
    const [key] = await owner<
      { value: unknown; min: string; max: string; pub: boolean; ref: string }[]
    >`
      SELECT value, min_value::text AS min, max_value::text AS max, is_public AS pub,
             source_ref AS ref
        FROM remote_config WHERE key = 'media.pending_upgrade_days'`;
    expect([key!.value, Number(key!.min), Number(key!.max), key!.pub]).toEqual([30, 1, 365, false]);
    expect(key!.ref).toContain('GAP-MOD10-104');
    const id = await member();
    const refused = async (kind: string, plan: string) => {
      try {
        await owner`INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, upgrade_plan)
                    VALUES (${id}, ${kind}::media_kind_t, ${`t0256/${crypto.randomUUID()}`},
                            'audio/ogg', 100, ${plan}::plan_t)`;
        return false;
      } catch (error) {
        return (
          (error as { constraint_name?: string }).constraint_name === 'ck_media_assets_upgrade_plan'
        );
      }
    };
    expect([await refused('voice_prompt', 'premium'), await refused('photo', 'free')]).toEqual([
      true,
      true,
    ]);
  });

  test('hide_pending_upgrade: a visible extra waits 30 days (the key when set); the main photo and another hide never move', async () => {
    const id = await member();
    const ids = await photos(id, 4);
    await owner`UPDATE profile_media SET hidden_reason = 'moderation' WHERE media_id = ${ids[3]!}`;
    for (const media of ids) await hide(owner, id, media);
    expect((await mediaOf(owner, id)).map((r) => [r.reason, r.days])).toEqual([
      [null, null],
      ['pending_upgrade', 30],
      ['pending_upgrade', 30],
      ['moderation', null],
    ]);
    // Run again, it changes nothing; the key, when set, is the wait.
    await hide(owner, id, ids[1]!);
    const [before] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'media.pending_upgrade_days'`;
    await owner`UPDATE remote_config SET value = '7'::jsonb WHERE key = 'media.pending_upgrade_days'`;
    try {
      const later = await member();
      const more = await photos(later, 2);
      await hide(owner, later, more[1]!);
      expect((await mediaOf(owner, later))[1]!.days).toBe(7);
    } finally {
      await owner`UPDATE remote_config SET value = ${owner.json(before!.value as postgres.JSONValue)}
                   WHERE key = 'media.pending_upgrade_days'`;
    }
  });

  test('a grant shows what waits up to the new limits, after a lapse’s hides; with nothing left waiting the removed-slot hides go', async () => {
    const freePhotos = (await limitOf('ACTIVE', 'media.photos_max'))!;
    const premiumPhotos = (await limitOf('CLASSIC', 'media.photos_max'))!;
    // Room for one more under Premium than the waiting extras need.
    const id = await member();
    const ids = await photos(id, premiumPhotos);
    for (const media of ids.slice(freePhotos)) await hide(owner, id, media);
    const removed = ids[ids.length - 1]!;
    await owner`DELETE FROM profile_media WHERE media_id = ${removed}`;
    await owner`INSERT INTO profile_media_removed_hides (media_id, user_id, hidden_reason, hidden_until)
                VALUES (${removed}, ${id}, 'pending_upgrade', now() + interval '30 days')`;
    const result = await rolledBack(worker, async (tx) => {
      await grant(tx, id, 'premium');
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM profile_media_removed_hides WHERE user_id = ${id}`;
      return { waiting: pendingIds(await mediaOf(tx, id)), removedHides: left!.n };
    });
    expect(result).toEqual({ waiting: [], removedHides: 0 });
  });

  test('a grant below the target plan shows only up to its limits; what still waits keeps its removed-slot hides; a moderation hide never moves', async () => {
    const freePhotos = (await limitOf('ACTIVE', 'media.photos_max'))!;
    const premiumPhotos = (await limitOf('CLASSIC', 'media.photos_max'))!;
    const id = await member();
    const ids = await photos(id, premiumPhotos + 2);
    for (const media of ids.slice(freePhotos)) await hide(owner, id, media);
    const moderated = ids[freePhotos]!;
    await owner`UPDATE profile_media SET hidden_reason = 'moderation', hidden_until = NULL
                 WHERE media_id = ${moderated}`;
    await owner`INSERT INTO profile_media_removed_hides (media_id, user_id, hidden_reason, hidden_until)
                SELECT id, ${id}, 'pending_upgrade', now() + interval '30 days'
                  FROM media_assets WHERE user_id = ${id} LIMIT 1`;
    const result = await rolledBack(worker, async (tx) => {
      await grant(tx, id, 'premium');
      const rows = await mediaOf(tx, id);
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM profile_media_removed_hides WHERE user_id = ${id}`;
      return {
        visible: rows.filter((r) => r.reason === null).length,
        moderation: rows.filter((r) => r.reason === 'moderation').map((r) => r.id),
        waiting: pendingIds(rows),
        removedHides: left!.n,
      };
    });
    // Premium's limit counts visible slots; the moderation hide neither moves nor counts.
    expect(result.visible).toBe(premiumPhotos);
    expect(result.moderation).toEqual([moderated]);
    expect(result.waiting).toEqual(ids.slice(premiumPhotos + 1));
    expect(result.removedHides).toBe(1);
  });

  test('refresh_member_role calls restore_pending_upgrade after restore_plan_lapsed; the grants: hide to the member API only, restore to no login', async () => {
    const [source] = await owner<{ body: string }[]>`
      SELECT prosrc AS body FROM pg_proc WHERE proname = 'refresh_member_role'`;
    const body = source!.body;
    expect(body.indexOf('restore_pending_upgrade')).toBeGreaterThan(
      body.indexOf('restore_plan_lapsed'),
    );
    const can = async (login: string, fn: string) =>
      (
        await owner<{ ok: boolean }[]>`
          SELECT has_function_privilege(${login}, ${fn}, 'EXECUTE') AS ok`
      )[0]!.ok;
    expect([
      await can('app_api', 'hide_pending_upgrade(uuid, uuid)'),
      await can('app_worker', 'hide_pending_upgrade(uuid, uuid)'),
      await can('app_api', 'restore_pending_upgrade(uuid, member_role_t)'),
      await can('public', 'restore_pending_upgrade(uuid, member_role_t)'),
    ]).toEqual([true, false, false, false]);
  });
});

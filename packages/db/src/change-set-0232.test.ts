import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0232_plan_lapse_hide_and_restore.sql (P-0820, TRX-595, GAP-MOD10-66): MOD-10
// rules 10 and 11 in the database. A plan drop, through any revoke, hides the photos and clips and
// makes read-only the conversations above the new role's limits, keeping the saved BL6 choice or
// the defaults (lowest position; most recent activity); the main photo always stays. A grant that
// raises the role again, from any source, shows them again up to the new limits. Fixtures are
// committed by the owner and deleted at the end; every grant runs as the worker login (an admin comp
// as the admin login) in a transaction that is rolled back.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const open = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = open(urls.owner);
const logins = { admin: open(urls.admin), worker: open(urls.worker) };
type Sql = postgres.TransactionSql;

const made: string[] = [];
let adminId = '';

afterAll(async () => {
  if (made.length > 0) {
    await owner.begin(async (tx) => {
      await tx`DELETE FROM conversation_participants WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM conversations WHERE user_a = ANY(${made}::uuid[]) OR user_b = ANY(${made}::uuid[])`;
      await tx`DELETE FROM lapse_choices WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM profile_media WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM media_assets WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM subscriptions WHERE user_id = ANY(${made}::uuid[])`;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM role_history WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM entitlement_grants WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    });
  }
  if (adminId) await owner`DELETE FROM admin_users WHERE id = ${adminId}`;
  await Promise.all([owner.end(), ...Object.values(logins).map((l) => l.end())]);
});

class Rollback extends Error {}

/** Runs `fn` on `sql` in a transaction that is rolled back; its value. */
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
              VALUES (${id}, ${`m0232-${id}@example.invalid`}, 'Synthetic', 'active',
                      'ACTIVE'::member_role_t, true, now())`;
  await owner`INSERT INTO entitlement_grants (user_id, source, grants_verified)
              VALUES (${id}, 'badge', true)`;
  return id;
};

/** `count` slots of `kind` from position 1 (photo 1 is the main), committed; their ids in order. */
const slots = async (userId: string, kind: 'photo' | 'clip', count: number) => {
  const ids: string[] = [];
  for (let position = 1; position <= count; position += 1) {
    const [asset] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms)
      VALUES (${userId}, ${kind}::media_kind_t, ${`t0232/${crypto.randomUUID()}`},
              ${kind === 'photo' ? 'image/jpeg' : 'video/mp4'}, 100,
              ${kind === 'clip' ? 1000 : null})
      RETURNING id::text`;
    await owner`INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
                VALUES (${userId}, ${asset!.id}, ${kind}::media_kind_t, ${position},
                        ${kind === 'photo' && position === 1})`;
    ids.push(asset!.id);
  }
  return ids;
};

/** `count` slot-holding conversations, the first the most recently active; their ids in order. */
const conversations = async (userId: string, count: number) => {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const other = await member();
    const [a, b] = [userId, other].sort();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, last_message_at)
      VALUES ('direct_spec', ${a!}, ${b!}, now() - make_interval(hours => ${i + 1}))
      RETURNING id::text`;
    for (const who of [userId, other]) {
      await owner`INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
                  VALUES (${row!.id}, ${who}, true, now())`;
    }
    ids.push(row!.id);
  }
  return ids;
};

const limitOf = async (role: string, key: string): Promise<number | null> => {
  const [row] = await owner<{ value: unknown }[]>`
    SELECT value FROM role_entitlements WHERE role = ${role}::member_role_t AND entitlement_key = ${key}`;
  return (row?.value ?? null) as number | null;
};

const grant = (tx: Sql, userId: string, source: string, plan: string, admin?: string) =>
  tx<{ id: string }[]>`
    SELECT grant_entitlement(${userId}::uuid, ${source}::grant_source_t, NULL, ${plan}::plan_t,
                             NULL, NULL, 'test_grant',
                             ${admin ? 'admin' : 'system'}::actor_kind_t, ${admin ?? null}::uuid)::text AS id`;

const revoke = (tx: Sql, grantId: string) =>
  tx`SELECT revoke_entitlement(${grantId}::uuid, 'expired')`;

const mediaOf = (tx: Sql, userId: string) =>
  tx<{ id: string; reason: string | null; until: Date | null }[]>`
    SELECT media_id::text AS id, hidden_reason AS reason, hidden_until AS until
      FROM profile_media WHERE user_id = ${userId} ORDER BY kind, position`;

const readOnlyOf = async (tx: Sql, userId: string) =>
  Object.fromEntries(
    (
      await tx<{ id: string; reason: string | null }[]>`
        SELECT conversation_id::text AS id, read_only_reason AS reason
          FROM conversation_participants WHERE user_id = ${userId}`
    ).map((r) => [r.id, r.reason]),
  );

const hiddenIds = (rows: { id: string; reason: string | null }[]) =>
  rows.filter((r) => r.reason === 'plan_lapsed').map((r) => r.id);

describe.skipIf(!ready)('migration 0232: a lapse hides, a grant shows again (rules 10, 11)', () => {
  test('rule 11: without a choice the defaults: the lowest positions and the most recent conversations stay; the main photo always', async () => {
    const id = await member();
    const photosMax = (await limitOf('ACTIVE', 'media.photos_max'))!;
    const clipsMax = (await limitOf('ACTIVE', 'media.clips_max'))!;
    const chatMax = (await limitOf('ACTIVE', 'chat.open_conversations'))!;
    const photos = await slots(id, 'photo', photosMax + 2);
    const clips = await slots(id, 'clip', clipsMax + 1);
    const convs = await conversations(id, chatMax + 2);
    const result = await rolledBack(logins.worker, async (tx) => {
      const [g] = await grant(tx, id, 'subscription', 'gold');
      const beforeLapse = hiddenIds(await mediaOf(tx, id));
      await revoke(tx, g!.id);
      const media = await mediaOf(tx, id);
      const [days] = await tx<{ days: number }[]>`
        SELECT (value #>> '{}')::int AS days FROM remote_config WHERE key = 'lapse.hide_extras_days'`;
      return { beforeLapse, media, days: days!.days, convs: await readOnlyOf(tx, id) };
    });
    expect(result.beforeLapse).toEqual([]);
    expect(hiddenIds(result.media).sort()).toEqual(
      [...clips.slice(clipsMax), ...photos.slice(photosMax)].sort(),
    );
    expect(result.media.find((m) => m.id === photos[0])!.reason).toBeNull();
    const until = result.media.find((m) => m.reason === 'plan_lapsed')!.until!;
    const expected = Date.now() + result.days * 86_400_000;
    expect(Math.abs(new Date(until).getTime() - expected)).toBeLessThan(120_000);
    expect(convs.map((c) => result.convs[c])).toEqual(
      convs.map((_, i) => (i < chatMax ? null : 'plan_lapsed')),
    );
  });

  test('rule 11: conversations: the most recently active stay open; a grant opens the most recent first', async () => {
    const id = await member();
    const convs = await conversations(id, 3);
    const result = await rolledBack(owner, async (tx) => {
      // One open conversation on the free plan for this test, so the order shows.
      await tx`UPDATE role_entitlements SET value = '1'::jsonb
                WHERE role = 'ACTIVE' AND entitlement_key = 'chat.open_conversations'`;
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      const lapsed = await readOnlyOf(tx, id);
      await tx`UPDATE role_entitlements SET value = '2'::jsonb
                WHERE role = 'ACTIVE' AND entitlement_key = 'chat.open_conversations'`;
      await tx`SELECT restore_plan_lapsed(${id}::uuid, 'ACTIVE'::member_role_t)`;
      return { lapsed, restored: await readOnlyOf(tx, id) };
    });
    expect(convs.map((c) => result.lapsed[c])).toEqual([null, 'plan_lapsed', 'plan_lapsed']);
    expect(convs.map((c) => result.restored[c])).toEqual([null, null, 'plan_lapsed']);
  });

  test('rule 11: a grant shows again only up to the limit: the limited rows are taken once, never rescanned (#786 CI)', async () => {
    // CI once opened every lapsed conversation where the limit left room for one: as a FROM
    // subquery, `LIMIT … FOR UPDATE` may be rescanned per row on a generic plan (plpgsql's after
    // a few calls), skipping the rows the statement already changed. Forced here, every run.
    const id = await member();
    const clips = await slots(id, 'clip', 3);
    const convs = await conversations(id, 3);
    const result = await rolledBack(owner, async (tx) => {
      await tx`SET LOCAL plan_cache_mode = force_generic_plan`;
      const setLimits = (n: number) => tx`
        UPDATE role_entitlements SET value = to_jsonb(${n}::int)
         WHERE role = 'ACTIVE' AND entitlement_key IN ('chat.open_conversations', 'media.clips_max')`;
      await setLimits(1);
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      await setLimits(2);
      await tx`SELECT restore_plan_lapsed(${id}::uuid, 'ACTIVE'::member_role_t)`;
      const media = Object.fromEntries((await mediaOf(tx, id)).map((m) => [m.id, m.reason]));
      return { media, convs: await readOnlyOf(tx, id) };
    });
    expect(clips.map((c) => result.media[c])).toEqual([null, null, 'plan_lapsed']);
    expect(convs.map((c) => result.convs[c])).toEqual([null, null, 'plan_lapsed']);
    // The plan that rescans needs other statistics than this database's, so the shape is pinned
    // too: both limited, locked selections run once, in a materialized CTE, never as FROM (…).
    const [fn] = await owner<{ body: string }[]>`
      SELECT pg_get_functiondef('restore_plan_lapsed(uuid, member_role_t)'::regprocedure) AS body`;
    expect(fn!.body.match(/WITH back AS MATERIALIZED \(/g)?.length).toBe(2);
    expect(fn!.body).not.toMatch(/FROM \(SELECT[^;]*LIMIT v_free/);
  });

  test('rule 10: a saved BL6 choice is kept as chosen, hidden for the key period from the lapse (P-1378); the partner is never made read-only', async () => {
    const id = await member();
    const photosMax = (await limitOf('ACTIVE', 'media.photos_max'))!;
    const chatMax = (await limitOf('ACTIVE', 'chat.open_conversations'))!;
    const photos = await slots(id, 'photo', photosMax + 2);
    const convs = await conversations(id, chatMax + 1);
    // Keep the main and the last photo; keep the oldest conversation (if the free plan has any).
    const keptPhotos = [photos[0]!, photos.at(-1)!];
    const keptConvs = chatMax > 0 ? [convs.at(-1)!] : [];
    const hideUntil = new Date(Date.now() + 30 * 86_400_000);
    const result = await rolledBack(logins.worker, async (tx) => {
      const [g] = await grant(tx, id, 'subscription', 'gold');
      const [sub] = await tx<{ id: string }[]>`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end)
        SELECT ${id}, 'gold', p.id, p.provider, ${`t0232-${id}`}, 'lapsed', now() - interval '30 days', now()
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.plan_code = 'gold' ORDER BY p.provider, p.version LIMIT 1
        RETURNING id::text`;
      await tx`
        INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, kept_media_ids,
                                   kept_conversation_ids, hide_until, saved_at)
        VALUES (${id}, ${sub!.id}, 'gold', 'ACTIVE', ${keptPhotos}::uuid[], ${keptConvs}::uuid[],
                ${hideUntil}, now())`;
      await revoke(tx, g!.id);
      const media = await mediaOf(tx, id);
      const [partner] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conversation_participants
         WHERE conversation_id = ANY(${convs}::uuid[]) AND user_id <> ${id}
           AND read_only_reason IS NOT NULL`;
      return { media, convs: await readOnlyOf(tx, id), partner: partner!.n };
    });
    expect(hiddenIds(result.media).sort()).toEqual(
      photos.filter((p) => !keptPhotos.includes(p)).sort(),
    );
    // P-1378 (TRX-1153, migration 0370): the hide runs lapse.hide_extras_days (seeded 90) from the
    // lapse, not to the choice's own hide_until; the choice is re-stamped to the same end.
    const until = result.media.find((m) => m.reason === 'plan_lapsed')!.until!;
    expect(new Date(until).getTime()).toBeGreaterThan(hideUntil.getTime());
    expect(Math.abs(new Date(until).getTime() - (Date.now() + 90 * 86_400_000))).toBeLessThan(
      120_000,
    );
    expect(convs.filter((c) => result.convs[c] === null)).toEqual(keptConvs);
    expect(result.partner).toBe(0);
  });

  test('rule 10: a saved choice that leaves out the main photo still keeps it; the photos not chosen are hidden', async () => {
    // The member API refuses such a choice ('The main photo is always kept', member-plan-choices),
    // but apply_plan_lapse() is a definer and holds the rule itself (reviewer, #786).
    const id = await member();
    const photos = await slots(id, 'photo', 3);
    const kept = [photos[2]!];
    const media = await rolledBack(owner, async (tx) => {
      const [sub] = await tx<{ id: string }[]>`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end)
        SELECT ${id}, 'gold', p.id, p.provider, ${`t0232m-${id}`}, 'lapsed', now() - interval '30 days', now()
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.plan_code = 'gold' ORDER BY p.provider, p.version LIMIT 1
        RETURNING id::text`;
      await tx`
        INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, kept_media_ids,
                                   hide_until, saved_at)
        VALUES (${id}, ${sub!.id}, 'gold', 'ACTIVE', ${kept}::uuid[],
                now() + interval '30 days', now())`;
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return mediaOf(tx, id);
    });
    const reasonOf = (mediaId: string) => media.find((m) => m.id === mediaId)!.reason;
    expect(photos.map(reasonOf)).toEqual([null, 'plan_lapsed', null]);
  });

  test('rule 10: another reason is never touched: a moderation hide stays and does not count; a restricted read-only stays', async () => {
    const id = await member();
    const photosMax = (await limitOf('ACTIVE', 'media.photos_max'))!;
    const photos = await slots(id, 'photo', photosMax + 1);
    await owner`UPDATE profile_media SET hidden_reason = 'moderation'
                 WHERE user_id = ${id} AND media_id = ${photos[1]!}`;
    const convs = await conversations(id, 1);
    await owner`UPDATE conversation_participants SET read_only_reason = 'restricted'
                 WHERE user_id = ${id} AND conversation_id = ${convs[0]!}`;
    const result = await rolledBack(logins.worker, async (tx) => {
      const [g] = await grant(tx, id, 'subscription', 'gold');
      await revoke(tx, g!.id);
      return { media: await mediaOf(tx, id), convs: await readOnlyOf(tx, id) };
    });
    // photosMax + 1 slots, one hidden by moderation: the visible ones fit, so nothing is hidden.
    expect(hiddenIds(result.media)).toEqual([]);
    expect(result.media.find((m) => m.id === photos[1])!.reason).toBe('moderation');
    expect(result.convs[convs[0]!]).toBe('restricted');
  });

  test('rule 10: applied twice it changes nothing more; a role change without a plan drop hides nothing', async () => {
    const id = await member();
    const photosMax = (await limitOf('ACTIVE', 'media.photos_max'))!;
    await slots(id, 'photo', photosMax + 1);
    const twice = await rolledBack(owner, async (tx) => {
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      const first = await mediaOf(tx, id);
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return { first, second: await mediaOf(tx, id) };
    });
    expect(hiddenIds(twice.first)).toHaveLength(1);
    expect(twice.second).toEqual(twice.first);
    // A role change with no plan drop (BASIC to ACTIVE, free throughout) hides nothing, even over
    // the new role's limits.
    const roleOnly = await rolledBack(owner, async (tx) => {
      await tx`UPDATE users SET role = 'BASIC', is_verified = false, verified_at = NULL WHERE id = ${id}`;
      await tx`UPDATE users SET is_verified = true, verified_at = now() WHERE id = ${id}`;
      await tx`SELECT refresh_member_role(${id}::uuid, 'test_verified')`;
      const [user] = await tx<{ role: string; plan: string }[]>`
        SELECT role::text, plan::text FROM users WHERE id = ${id}`;
      return { user, media: await mediaOf(tx, id) };
    });
    expect(roleOnly.user).toEqual({ role: 'ACTIVE', plan: 'free' });
    expect(hiddenIds(roleOnly.media)).toEqual([]);
  });

  test('rule 10: with lapse.hide_extras_days missing the extras are still hidden, with no end (never purged)', async () => {
    const id = await member();
    const photosMax = (await limitOf('ACTIVE', 'media.photos_max'))!;
    const photos = await slots(id, 'photo', photosMax + 1);
    const media = await rolledBack(owner, async (tx) => {
      await tx`DELETE FROM remote_config WHERE key = 'lapse.hide_extras_days'`;
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return mediaOf(tx, id);
    });
    expect(media.filter((m) => m.reason === 'plan_lapsed')).toEqual([
      { id: photos.at(-1)!, reason: 'plan_lapsed', until: null },
    ]);
  });

  test('verification lost while paying (a badge revoked, consent withdrawn): the basic limits apply, undated and with the defaults; verification back shows them again', async () => {
    const id = await member();
    const basicPhotos = (await limitOf('BASIC', 'media.photos_max'))!;
    const photos = await slots(id, 'photo', basicPhotos + 2);
    const result = await rolledBack(owner, async (tx) => {
      await grant(tx, id, 'subscription', 'gold');
      // A BL6 choice saved for a billing lapse is not used for a verification drop.
      const [sub] = await tx<{ id: string }[]>`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end)
        SELECT ${id}, 'gold', p.id, p.provider, ${`t0232v-${id}`}, 'active', now() - interval '1 day',
               now() + interval '29 days'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.plan_code = 'gold' ORDER BY p.provider, p.version LIMIT 1
        RETURNING id::text`;
      await tx`
        INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, kept_media_ids,
                                   hide_until, saved_at)
        VALUES (${id}, ${sub!.id}, 'gold', 'ACTIVE', ${[photos[0]!, photos.at(-1)!]}::uuid[],
                now() + interval '30 days', now())`;
      await tx`UPDATE users SET role = 'BASIC', is_verified = false, verified_at = NULL WHERE id = ${id}`;
      await tx`SELECT refresh_member_role(${id}::uuid, 'test_unverified')`;
      const [user] = await tx<{ role: string; plan: string }[]>`
        SELECT role::text, plan::text FROM users WHERE id = ${id}`;
      const lost = await mediaOf(tx, id);
      await tx`UPDATE users SET is_verified = true, verified_at = now() WHERE id = ${id}`;
      await tx`SELECT refresh_member_role(${id}::uuid, 'test_verified')`;
      return { user, lost, back: hiddenIds(await mediaOf(tx, id)) };
    });
    expect(result.user).toEqual({ role: 'BASIC', plan: 'free' });
    expect(result.lost.filter((m) => m.reason === 'plan_lapsed')).toEqual(
      photos.slice(basicPhotos).map((p) => ({ id: p, reason: 'plan_lapsed', until: null })),
    );
    expect(result.back).toEqual([]);
  });

  test('a downgrade (gold to premium, still verified) is billing: the BL6 hide is dated', async () => {
    const id = await member();
    const premiumPhotos = (await limitOf('CLASSIC', 'media.photos_max'))!;
    const photos = await slots(id, 'photo', premiumPhotos + 1);
    const media = await rolledBack(logins.worker, async (tx) => {
      await grant(tx, id, 'subscription', 'premium');
      const [gold] = await grant(tx, id, 'subscription', 'gold');
      await revoke(tx, gold!.id);
      return mediaOf(tx, id);
    });
    const hidden = media.filter((m) => m.reason === 'plan_lapsed');
    expect(hidden.map((m) => m.id)).toEqual(photos.slice(premiumPhotos));
    expect(hidden[0]!.until).not.toBeNull();
  });

  test('a grant from any source shows them again up to its limits: a re-subscription, an admin comp, a trial', async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name)
      VALUES (${`a0232-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
      RETURNING id::text`;
    adminId = row!.id;
    const premiumPhotos = (await limitOf('CLASSIC', 'media.photos_max'))!;
    const freePhotos = (await limitOf('ACTIVE', 'media.photos_max'))!;
    for (const [source, plan, login] of [
      ['subscription', 'gold', 'worker'],
      ['admin_comp', 'premium', 'admin'],
      ['trial', 'premium', 'worker'],
    ] as const) {
      const id = await member();
      const photos = await slots(id, 'photo', premiumPhotos + 1);
      const result = await rolledBack(logins[login], async (tx) => {
        const admin = login === 'admin' ? adminId : undefined;
        const [g] = await grant(tx, id, admin ? 'admin_comp' : 'subscription', 'gold', admin);
        await revoke(tx, g!.id);
        const lapsed = hiddenIds(await mediaOf(tx, id));
        await grant(tx, id, source, plan, admin);
        return { lapsed, back: hiddenIds(await mediaOf(tx, id)) };
      });
      expect(result.lapsed).toEqual(photos.slice(freePhotos));
      // Gold has room for all; Premium shows the lowest positions up to its limit.
      const limit = plan === 'gold' ? photos.length : premiumPhotos;
      expect(result.back).toEqual(photos.slice(limit));
    }
  });

  test('the restore costs two index probes when nothing was hidden by a lapse: no media lock is taken', async () => {
    const [indexes] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_indexes
       WHERE indexname IN ('idx_profile_media_plan_lapsed', 'idx_cp_plan_lapsed')
         AND indexdef LIKE '%plan_lapsed%'`;
    expect(indexes!.n).toBe(2);
    const id = await member();
    const photosMax = (await limitOf('ACTIVE', 'media.photos_max'))!;
    await slots(id, 'photo', photosMax + 1);
    const locks = (tx: Sql) => tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks
       WHERE locktype = 'advisory' AND pid = pg_backend_pid()`;
    const result = await rolledBack(owner, async (tx) => {
      await tx`SELECT restore_plan_lapsed(${id}::uuid, 'SUPER'::member_role_t)`;
      const [none] = await locks(tx);
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return { none: none!.n };
    });
    expect(result.none).toBe(0);
    const taken = await rolledBack(owner, async (tx) => {
      await tx`UPDATE profile_media SET hidden_reason = 'plan_lapsed'
                WHERE user_id = ${id} AND NOT is_main AND position = 2 AND kind = 'photo'`;
      await tx`SELECT restore_plan_lapsed(${id}::uuid, 'SUPER'::member_role_t)`;
      const [n] = await locks(tx);
      return n!.n;
    });
    expect(taken).toBe(1);
  });

  test('both functions are definers called only through refresh_member_role: no app login may call them', async () => {
    for (const fn of [
      'apply_plan_lapse(uuid, plan_t, member_role_t)',
      'restore_plan_lapsed(uuid, member_role_t)',
    ]) {
      const [row] = await owner<{ definer: boolean; path: string[] | null }[]>`
        SELECT p.prosecdef AS definer, p.proconfig AS path FROM pg_proc p
         WHERE p.oid = ${fn}::regprocedure`;
      expect(row!.definer).toBe(true);
      expect(row!.path).toEqual(['search_path=public, pg_temp']);
      for (const login of ['app_api', 'app_admin_api', 'app_worker']) {
        const [can] = await owner<{ ok: boolean }[]>`
          SELECT has_function_privilege(${login}, ${fn}, 'EXECUTE') AS ok`;
        expect(can!.ok).toBe(false);
      }
    }
  });
});

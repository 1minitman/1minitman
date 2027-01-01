import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0372_lapse_choice_current_subscription.sql (P-1398, TRX-1173; closes
// GAP-MOD10-127): a lapse keeps the latest BL6 choice saved for the lapsing subscription's current
// period, however early, and ignores one from an earlier subscription or period. Fixtures are committed by the owner and deleted at the end; each lapse runs in a
// transaction that is rolled back, so now() is the lapse.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
type Sql = postgres.TransactionSql;
const made: string[] = [];

afterAll(async () => {
  if (made.length > 0) {
    await owner.begin(async (tx) => {
      await tx`DELETE FROM lapse_choices WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM profile_media WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM media_assets WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM subscriptions WHERE user_id = ANY(${made}::uuid[])`;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM entitlement_grants WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    });
  }
  await owner.end();
});

class Rollback extends Error {}
const rolledBack = async <T>(fn: (tx: Sql) => PromiseLike<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** ACTIVE's photo limit plus two: a lapse to ACTIVE always hides some. */
const overLimit = async () => {
  const [row] = await owner<{ value: number }[]>`
    SELECT value FROM role_entitlements
     WHERE role = 'ACTIVE'::member_role_t AND entitlement_key = 'media.photos_max'`;
  return Number(row!.value) + 2;
};

/** A verified free member with `photos` photo slots (the first the main); its id and photo ids. */
const memberWithPhotos = async (photos?: number) => {
  photos ??= await overLimit();
  const id = crypto.randomUUID();
  made.push(id);
  await owner`INSERT INTO users (id, email, first_name, status, role, is_verified, verified_at)
              VALUES (${id}, ${`m0372-${id}@example.invalid`}, 'Synthetic', 'active',
                      'ACTIVE'::member_role_t, true, now())`;
  const ids: string[] = [];
  for (let position = 1; position <= photos; position += 1) {
    const [asset] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes)
      VALUES (${id}, 'photo', ${`t0372/${crypto.randomUUID()}`}, 'image/jpeg', 100)
      RETURNING id::text`;
    await owner`INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
                VALUES (${id}, ${asset!.id}, 'photo', ${position}, ${position === 1})`;
    ids.push(asset!.id);
  }
  return { id, photos: ids };
};

/** A Gold subscription whose period ran from `startDaysAgo` to `endDaysAgo`, lapsed. */
const gold = async (tx: Sql, userId: string, startDaysAgo: number, endDaysAgo = 0) =>
  (
    await tx<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      SELECT ${userId}, 'gold', p.id, p.provider, ${`t0372-${crypto.randomUUID()}`}, 'lapsed',
             now() - make_interval(days => ${startDaysAgo}), now() - make_interval(days => ${endDaysAgo})
        FROM prices p JOIN products pr ON pr.id = p.product_id
       WHERE pr.plan_code = 'gold' ORDER BY p.provider, p.version LIMIT 1
      RETURNING id::text`
  )[0]!.id;

/** A BL6 choice saved `savedDaysAgo` for `subId`, as P-0514 writes it (hide_until save + 90 days). */
const choose = async (
  tx: Sql,
  userId: string,
  subId: string,
  savedDaysAgo: number,
  kept: string[],
) =>
  (
    await tx<{ id: string }[]>`
      INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, kept_media_ids,
                                 hide_until, saved_at, created_at)
      VALUES (${userId}, ${subId}, 'gold', 'ACTIVE', ${kept}::uuid[],
              now() - make_interval(days => ${savedDaysAgo}) + interval '90 days',
              now() - make_interval(days => ${savedDaysAgo}),
              now() - make_interval(days => ${savedDaysAgo}))
      RETURNING id::text`
  )[0]!.id;

const withKey = async (tx: Sql, days: number | null) => {
  await tx`UPDATE remote_config SET value = ${tx.json(days)}
            WHERE key = 'lapse.hide_extras_days'`;
};

/** The lapse, then the hidden photos, their end in days from the lapse, and each choice's stamp. */
const lapse = async (tx: Sql, userId: string) => {
  await tx`SELECT apply_plan_lapse(${userId}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
  const hidden = await tx<{ id: string; days: number | null }[]>`
    SELECT media_id::text AS id,
           round(extract(epoch FROM hidden_until - now()) / 86400)::int AS days
      FROM profile_media WHERE user_id = ${userId} AND hidden_reason = 'plan_lapsed'
     ORDER BY media_id`;
  const choices = await tx<{ id: string; days: number; stamped: boolean }[]>`
    SELECT id::text AS id, round(extract(epoch FROM hide_until - now()) / 86400)::int AS days,
           created_at = now() AS stamped
      FROM lapse_choices WHERE user_id = ${userId} ORDER BY id`;
  return {
    hidden: hidden.map((h) => h.id).sort(),
    ends: [...new Set(hidden.map((h) => h.days))],
    choices: choices.map((c) => ({ ...c })),
  };
};

/** The photos a lapse with no choice hides: all but the main and the first ones up to the limit. */
const defaults = async (photos: string[]) => {
  const limit = (await overLimit()) - 2;
  return photos.slice(Math.max(limit, 1)).sort();
};

describe.skipIf(!ready)('0372 · the lapse keeps the current choice, however early', () => {
  test('a yearly choice saved 200 days before the lapse is honoured and re-stamped', async () => {
    const { id, photos } = await memberWithPhotos();
    const kept = [photos[0]!, photos.at(-1)!];
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 90);
      const sub = await gold(tx, id, 365);
      const choice = await choose(tx, id, sub, 200, kept);
      return { choice, ...(await lapse(tx, id)) };
    });
    // Before 0372 its hide_until (110 days before the lapse) kept it out: the defaults, which hide
    // the last photo.
    expect(seen.hidden).toEqual(photos.filter((p) => !kept.includes(p)).sort());
    expect(seen.ends).toEqual([90]);
    expect(seen.choices).toEqual([{ id: seen.choice, days: 90, stamped: true }]);
  });

  test('a choice from an earlier subscription is ignored and left as it was', async () => {
    const { id, photos } = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 90);
      const before = await gold(tx, id, 430, 400);
      const old = await choose(tx, id, before, 410, [photos[0]!, photos.at(-1)!]);
      await gold(tx, id, 30);
      return { old, ...(await lapse(tx, id)) };
    });
    expect(seen.hidden).toEqual(await defaults(photos));
    expect(seen.choices).toEqual([{ id: seen.old, days: -320, stamped: false }]);
  });

  test('a choice from an earlier period of the same subscription is ignored', async () => {
    const { id, photos } = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 90);
      const sub = await gold(tx, id, 30);
      await choose(tx, id, sub, 60, [photos[0]!, photos.at(-1)!]);
      return lapse(tx, id);
    });
    expect(seen.hidden).toEqual(await defaults(photos));
    expect(seen.choices.map((c) => c.stamped)).toEqual([false]);
  });

  test('the latest of two saves in the period is the one kept', async () => {
    const { id, photos } = await memberWithPhotos();
    const latest = [photos[0]!, photos.at(-1)!];
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 90);
      const sub = await gold(tx, id, 365);
      await choose(tx, id, sub, 200, [photos[0]!, photos.at(-2)!]);
      const chosen = await choose(tx, id, sub, 150, latest);
      return { chosen, ...(await lapse(tx, id)) };
    });
    expect(seen.hidden).toEqual(photos.filter((p) => !latest.includes(p)).sort());
    expect(seen.choices.filter((c) => c.stamped).map((c) => c.id)).toEqual([seen.chosen]);
  });

  test('missing key with an early choice: the extras are hidden with no end, never one in the past', async () => {
    const { id, photos } = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await tx`DELETE FROM remote_config WHERE key = 'lapse.hide_extras_days'`;
      const sub = await gold(tx, id, 365);
      await choose(tx, id, sub, 200, [photos[0]!, photos.at(-1)!]);
      return lapse(tx, id);
    });
    expect(seen.hidden.length).toBeGreaterThan(0);
    expect(seen.ends).toEqual([null]);
  });
});

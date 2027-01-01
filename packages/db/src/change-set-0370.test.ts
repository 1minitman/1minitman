import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0370_lapse_hide_from_lapse.sql (P-1378, TRX-1153; closes GAP-MOD10-43): a lapse
// hides the extras for `lapse.hide_extras_days` from the lapse, with or without a saved BL6 choice;
// a saved choice is re-stamped at the lapse so the lapse_choices CHECK holds; the period is capped
// at 90 days. Fixtures are committed by the owner and deleted at the end; each lapse runs in a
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
              VALUES (${id}, ${`m0370-${id}@example.invalid`}, 'Synthetic', 'active',
                      'ACTIVE'::member_role_t, true, now())`;
  const ids: string[] = [];
  for (let position = 1; position <= photos; position += 1) {
    const [asset] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes)
      VALUES (${id}, 'photo', ${`t0370/${crypto.randomUUID()}`}, 'image/jpeg', 100)
      RETURNING id::text`;
    await owner`INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
                VALUES (${id}, ${asset!.id}, 'photo', ${position}, ${position === 1})`;
    ids.push(asset!.id);
  }
  return { id, photos: ids };
};

/** A lapsed Gold subscription and, if `savedDaysAgo` is given, a BL6 choice saved then. */
const lapsedGold = async (tx: Sql, userId: string, savedDaysAgo?: number, kept: string[] = []) => {
  const [sub] = await tx<{ id: string }[]>`
    INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                               status, current_period_start, current_period_end)
    SELECT ${userId}, 'gold', p.id, p.provider, ${`t0370-${crypto.randomUUID()}`}, 'lapsed',
           now() - interval '120 days', now()
      FROM prices p JOIN products pr ON pr.id = p.product_id
     WHERE pr.plan_code = 'gold' ORDER BY p.provider, p.version LIMIT 1
    RETURNING id::text`;
  if (savedDaysAgo === undefined) return null;
  // As P-0514 writes it: hide_until 90 days from the save, the CHECK's ceiling.
  const [choice] = await tx<{ id: string }[]>`
    INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, kept_media_ids,
                               hide_until, saved_at, created_at)
    VALUES (${userId}, ${sub!.id}, 'gold', 'ACTIVE', ${kept}::uuid[],
            now() - make_interval(days => ${savedDaysAgo}) + interval '90 days',
            now() - make_interval(days => ${savedDaysAgo}),
            now() - make_interval(days => ${savedDaysAgo}))
    RETURNING id::text`;
  return choice!.id;
};

/** Whole days from the lapse (now()) to each hidden photo's end, and to the choice's. */
const daysAfterLapse = async (tx: Sql, userId: string) => {
  const media = await tx<{ days: number | null }[]>`
    SELECT round(extract(epoch FROM hidden_until - now()) / 86400)::int AS days
      FROM profile_media WHERE user_id = ${userId} AND hidden_reason = 'plan_lapsed'`;
  const choices = await tx<{ days: number; stamped: boolean }[]>`
    SELECT round(extract(epoch FROM hide_until - now()) / 86400)::int AS days,
           created_at = now() AS stamped
      FROM lapse_choices WHERE user_id = ${userId}`;
  return { media: [...new Set(media.map((m) => m.days))], choices: choices.map((c) => ({ ...c })) };
};

const withKey = async (tx: Sql, days: number | null) => {
  // As a JSON number (a string here would read as JSON text and be ignored, as the key's own
  // check would refuse it).
  await tx`UPDATE remote_config SET value = ${tx.json(days)}
            WHERE key = 'lapse.hide_extras_days'`;
};

describe.skipIf(!ready)('0370 · the lapse hide runs from the lapse', () => {
  test('a choice saved 80 days before the lapse still hides for the full key period from the lapse', async () => {
    const { id, photos } = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 90);
      await lapsedGold(tx, id, 80, [photos[0]!]);
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return daysAfterLapse(tx, id);
    });
    // Before 0370 the hide ended 10 days after the lapse, with the choice's own hide_until.
    expect(seen.media).toEqual([90]);
    expect(seen.choices).toEqual([{ days: 90, stamped: true }]);
  });

  test('the re-stamped choice passes the CHECK, and a second lapse call adds no row', async () => {
    const { id, photos } = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 90);
      const choice = await lapsedGold(tx, id, 89, [photos[0]!]);
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      const [check] = await tx<{ holds: boolean; rows: number; same: boolean }[]>`
        SELECT bool_and(hide_until <= created_at + interval '90 days') AS holds,
               count(*)::int AS rows, bool_and(id = ${choice}::uuid) AS same
          FROM lapse_choices WHERE user_id = ${id}`;
      return { ...check! };
    });
    expect(seen).toEqual({ holds: true, rows: 1, same: true });
  });

  test('a key above 90 is capped at 90, with a choice and without one', async () => {
    const chosen = await memberWithPhotos();
    const plain = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 120);
      await lapsedGold(tx, chosen.id, 10, [chosen.photos[0]!]);
      await tx`SELECT apply_plan_lapse(${chosen.id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      await lapsedGold(tx, plain.id);
      await tx`SELECT apply_plan_lapse(${plain.id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return {
        chosen: await daysAfterLapse(tx, chosen.id),
        plain: await daysAfterLapse(tx, plain.id),
      };
    });
    expect(seen.chosen.media).toEqual([90]);
    expect(seen.chosen.choices).toEqual([{ days: 90, stamped: true }]);
    expect(seen.plain.media).toEqual([90]);
  });

  test('without a choice nothing else changes: the key period from the lapse, no choice row', async () => {
    const { id } = await memberWithPhotos();
    const seen = await rolledBack(async (tx) => {
      await withKey(tx, 30);
      await lapsedGold(tx, id);
      await tx`SELECT apply_plan_lapse(${id}::uuid, 'gold'::plan_t, 'ACTIVE'::member_role_t)`;
      return daysAfterLapse(tx, id);
    });
    expect(seen.media).toEqual([30]);
    expect(seen.choices).toEqual([]);
  });
  test('lapse_hide_end is the one formula: from + the key held to 1..90 days, null without the key; app_api may call it', async () => {
    const seen = await rolledBack(async (tx) => {
      const at = '2027-01-10T00:00:00.000Z';
      const end = async () =>
        (await tx<{ end: Date | null }[]>`SELECT lapse_hide_end(${at}::timestamptz) AS "end"`)[0]!
          .end;
      await withKey(tx, 30);
      const thirty = await end();
      await withKey(tx, 365);
      const capped = await end();
      // Review of #1312: 0 or a negative value never ends the hide at once.
      await withKey(tx, 0);
      const zero = await end();
      await withKey(tx, -5);
      const negative = await end();
      await tx`DELETE FROM remote_config WHERE key = 'lapse.hide_extras_days'`;
      const missing = await end();
      const [grant] = await tx<{ api: boolean; definer: boolean }[]>`
        SELECT has_function_privilege('app_api', 'lapse_hide_end(timestamptz)', 'EXECUTE') AS api,
               (SELECT prosecdef FROM pg_proc WHERE oid = 'lapse_hide_end(timestamptz)'::regprocedure)
                 AS definer`;
      return { thirty, capped, zero, negative, missing, ...grant! };
    });
    expect(seen.thirty?.toISOString()).toBe('2027-02-09T00:00:00.000Z');
    expect(seen.capped?.toISOString()).toBe('2027-04-10T00:00:00.000Z');
    expect(seen.zero?.toISOString()).toBe('2027-01-11T00:00:00.000Z');
    expect(seen.negative?.toISOString()).toBe('2027-01-11T00:00:00.000Z');
    expect(seen.missing).toBeNull();
    expect([seen.api, seen.definer]).toEqual([true, true]);
  });
});

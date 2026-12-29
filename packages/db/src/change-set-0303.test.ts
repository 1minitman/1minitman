import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0303_profile_privacy_settings.sql (P-1034, TRX-810; ADR-0064) on a real
// database: discovery.incognito is Gold (SUPER) only; set_profile_privacy() is the member's one
// write of show_distance and incognito (0007 actor guard; Incognito on needs the key, off never
// does; NULL leaves a column; no profile is P0002), and app_api still cannot UPDATE either column.
// The deck side (Incognito only while entitled) is in change-set-0194.test.ts. Each case runs in an
// owner transaction rolled back at the end; the calls run as app_api with app.user_id set.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** One statement as app_api with app.user_id = `as`: its rows, or "SQLSTATE hint". */
const call = async (tx: Tx, as: string, query: string, params: unknown[]) => {
  await tx`SAVEPOINT c`;
  try {
    await tx`SELECT set_config('app.user_id', ${as}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    const rows = await tx.unsafe(query, params as never[]);
    await tx`RESET ROLE`;
    await tx`RELEASE SAVEPOINT c`;
    return [...rows] as unknown as Record<string, unknown>[];
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    const e = error as { code?: string; hint?: string };
    return `${e.code}${e.hint ? ` ${e.hint}` : ''}`;
  }
};

const member = async (tx: Tx, role: string, withProfile = true) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, country, status, onboarding_step, role, is_verified,
                       verified_at)
    VALUES (${`priv.${run}.${n}@example.test`}, 'Synthetic', 'NG', 'active', 10,
            ${role}::member_role_t, true, now())
    RETURNING id::text AS id`;
  if (withProfile) {
    await tx`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${`Priv ${'abcdefghijklmnop'[n % 16]}`}, DATE '1995-01-01', 'man', 'women',
              'long_term')`;
  }
  return row!.id;
};

const SET =
  'SELECT o_show_distance, o_incognito FROM set_profile_privacy($1::uuid, $2::boolean, $3::boolean)';

afterAll(() => owner.end());

describe.skipIf(!ready)('migration 0303: D17 Incognito and distance', () => {
  test('discovery.incognito is a bool for SUPER (Gold) only', async () => {
    const [key] = await owner<{ type: string }[]>`
      SELECT value_type AS type FROM entitlements WHERE key = 'discovery.incognito'`;
    expect(key?.type).toBe('bool');
    const roles = await owner<{ role: string; value: unknown }[]>`
      SELECT role::text AS role, value FROM role_entitlements
       WHERE entitlement_key = 'discovery.incognito' ORDER BY role::text`;
    expect(Object.fromEntries(roles.map((r) => [r.role, r.value]))).toEqual({
      ACTIVE: false,
      BASIC: false,
      CLASSIC: false,
      PENDING_REVIEW: false,
      SUPER: true,
    });
  });

  test('Gold sets Incognito; anyone sets distance and turns Incognito off; NULL leaves a column', async () => {
    const result = await rolledBack(async (tx) => {
      const gold = await member(tx, 'SUPER');
      const premium = await member(tx, 'CLASSIC');
      const onGold = await call(tx, gold, SET, [gold, null, true]);
      const offDistance = await call(tx, gold, SET, [gold, false, null]);
      const refused = await call(tx, premium, SET, [premium, null, true]);
      const premiumDistance = await call(tx, premium, SET, [premium, false, false]);
      // A lapsed member whose stored Incognito is on may still turn it off.
      await tx`UPDATE profiles SET incognito = true WHERE user_id = ${premium}`;
      const lapsedOff = await call(tx, premium, SET, [premium, null, false]);
      return { onGold, offDistance, refused, premiumDistance, lapsedOff };
    });
    expect(result.onGold).toEqual([{ o_show_distance: true, o_incognito: true }]);
    expect(result.offDistance).toEqual([{ o_show_distance: false, o_incognito: true }]);
    expect(result.refused).toBe('42501 discovery.incognito');
    expect(result.premiumDistance).toEqual([{ o_show_distance: false, o_incognito: false }]);
    expect(result.lapsedOff).toEqual([{ o_show_distance: false, o_incognito: false }]);
  });

  test('another member, no profile, and a direct UPDATE are refused', async () => {
    const result = await rolledBack(async (tx) => {
      const gold = await member(tx, 'SUPER');
      const other = await member(tx, 'SUPER');
      const bare = await member(tx, 'SUPER', false);
      return {
        actor: await call(tx, gold, SET, [other, false, null]),
        noProfile: await call(tx, bare, SET, [bare, false, null]),
        direct: await call(tx, gold, 'UPDATE profiles SET incognito = true WHERE user_id = $1', [
          gold,
        ]),
      };
    });
    expect(result.actor).toBe('42501');
    expect(result.noProfile).toBe('P0002');
    expect(result.direct).toBe('42501');
  });
});

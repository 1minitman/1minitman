import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady, TEST_COUNTRY_CODES } from './test-env';

// Proves migration 0365_share_emergency_number.sql (P-1366, TRX-1141, GAP-MOD13-14): LG5's
// `meetup_share_view()` adds the emergency number where help is needed, the venue's country (the
// sharing member's when the venue has no city), with that country's code and whether the number is
// verified (rule 21: null and false with none; false for a number no admin confirmed), shown
// whatever the check-in state, with the grants it had. From 0299's function, then a second run,
// which changes nothing. Rows are seeded in an owner transaction that is always rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

const migration = readFileSync(
  new URL('../migrations/0365_share_emergency_number.sql', import.meta.url),
  'utf8',
);
/** 0299's `meetup_share_view()`: its section 4, verbatim. */
const share0299 = (() => {
  const text = readFileSync(
    new URL('../migrations/0299_nickname_not_first_name.sql', import.meta.url),
    'utf8',
  );
  return text.slice(text.indexOf('-- 4 ---'));
})();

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

const TOKEN = Buffer.alloc(32, 31);
const HOUR = 3_600_000;
const run = crypto.randomUUID().slice(0, 8);
let n = 0;
const [VERIFIED, UNVERIFIED, NONE] = [
  TEST_COUNTRY_CODES[3]!,
  TEST_COUNTRY_CODES[4]!,
  TEST_COUNTRY_CODES[5]!,
];

/** Three test countries: a confirmed number, a number no admin confirmed, and none. */
const countries = async (tx: Tx) => {
  const [admin] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`p1366.${run}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text AS id`;
  const upsert = (iso2: string, number: string | null, verifiedBy: string | null) => tx`
    INSERT INTO countries (iso2, name_key, dial_code, emergency_number,
                           emergency_number_verified_by, emergency_number_verified_at)
    VALUES (${iso2}, 'country.test', '+999', ${number}, ${verifiedBy},
            ${verifiedBy ? new Date() : null})
    ON CONFLICT (iso2) DO UPDATE SET emergency_number = EXCLUDED.emergency_number,
      emergency_number_verified_by = EXCLUDED.emergency_number_verified_by,
      emergency_number_verified_at = EXCLUDED.emergency_number_verified_at`;
  await upsert(VERIFIED, '112', admin!.id);
  await upsert(UNVERIFIED, '199', null);
  await upsert(NONE, null, null);
};

const person = async (tx: Tx, nickname: string, country: string | null) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, country, is_verified, verified_at)
    VALUES (${`p1366.${run}.${n}@example.test`}, 'Synthetic', ${country}, true, now())
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${row!.id}, ${nickname}, DATE '1995-01-01', 'woman', 'men', 'long_term')`;
  return row!.id;
};

/**
 * A live date with the sharer's link: the sharer from `memberCountry`, the venue in a city of
 * `venueCountry` (no city when null). What LG5 shows, read as the API.
 */
const shareWorld = async (tx: Tx, memberCountry: string | null, venueCountry: string | null) => {
  const sharer = await person(tx, 'Starfish', memberCountry);
  const other = await person(tx, 'Moonbeam', 'NG');
  let cityId: number | null = null;
  if (venueCountry) {
    n += 1;
    const [city] = await tx<{ id: number }[]>`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone)
      VALUES (${venueCountry}, 'Synthetic city', ${`synthetic-${run}-${n}`},
              'SRID=4326;POINT(3.42 6.43)', 'Africa/Lagos')
      RETURNING id`;
    cityId = city!.id;
  }
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location, city_id)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)', ${cityId})
    RETURNING id::text AS id`;
  const [low, high] = sharer < other ? [sharer, other] : [other, sharer];
  const [conversation] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
  await tx`
    INSERT INTO conversation_participants (conversation_id, user_id)
    VALUES (${conversation!.id}, ${sharer}), (${conversation!.id}, ${other})`;
  const ends = new Date(Date.now() + 2 * HOUR);
  const [date] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
    VALUES ('date', 'Coffee', ${sharer}, ${conversation!.id}, ${venue!.id},
            ${new Date(ends.getTime() - 2 * HOUR)}, ${ends}, 'scheduled')
    RETURNING id::text AS id`;
  const [contact] = await tx<{ id: string }[]>`
    INSERT INTO trusted_contacts (user_id, name, phone, status, opted_in_at)
    VALUES (${sharer}, 'Sister', '+2348000000001', 'active', now()) RETURNING id::text AS id`;
  await tx`
    INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
    VALUES (${date!.id}, ${sharer}, ${contact!.id}, ${TOKEN}, ${new Date(ends.getTime() + 24 * HOUR)})`;
};

const viewAsApi = async (tx: Tx) => {
  await tx`SAVEPOINT v`;
  await tx`SELECT set_config('app.user_id', '', true)`;
  await tx`SET LOCAL ROLE app_api`;
  const rows = await tx<Record<string, unknown>[]>`SELECT * FROM meetup_share_view(${TOKEN})`;
  await tx`RESET ROLE`;
  await tx`RELEASE SAVEPOINT v`;
  return rows.map((r) => ({ ...r }));
};

const shareFunction = async (tx: Tx) => {
  const [row] = await tx<
    { args: string[]; definer: boolean; config: string[] | null; volatile: string; acl: string[] }[]
  >`
    SELECT p.proargnames AS args, p.prosecdef AS definer, p.proconfig AS config,
           p.provolatile AS volatile,
           ARRAY(SELECT a::text FROM unnest(p.proacl) a ORDER BY 1) AS acl
      FROM pg_proc p WHERE p.oid = to_regprocedure('meetup_share_view(sha256_hash)')`;
  return { ...row! };
};

const rights = async (tx: Tx) => {
  const [row] = await tx<Record<string, boolean>[]>`
    SELECT has_function_privilege('app_api', 'meetup_share_view(sha256_hash)', 'EXECUTE') AS api,
           has_function_privilege('app_worker', 'meetup_share_view(sha256_hash)', 'EXECUTE') AS worker,
           has_function_privilege('app_readonly', 'meetup_share_view(sha256_hash)', 'EXECUTE') AS readonly,
           EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                    WHERE p.oid = to_regprocedure('meetup_share_view(sha256_hash)')
                      AND x.grantee = 0) AS public`;
  return { ...row! };
};

const emergency = (rows: Record<string, unknown>[]) =>
  rows.map((r) => ({
    emergency_country: r.emergency_country,
    emergency_number: r.emergency_number,
    emergency_number_verified: r.emergency_number_verified,
  }));

describe.skipIf(!ready)('0365 · LG5 shows the country emergency number (P-1366)', () => {
  test('from 0299’s function: the two columns added after the others, the same rights; a second run changes nothing', async () => {
    const state = await rolledBack(async (tx) => {
      // 0299's function as a database before 0365 has it (0299 itself drops only 0142's shape).
      await tx`DROP FUNCTION meetup_share_view(sha256_hash)`;
      await tx.unsafe(share0299);
      await tx`GRANT EXECUTE ON FUNCTION meetup_share_view(sha256_hash) TO app_api`;
      const old = await shareFunction(tx);
      const oldRights = await rights(tx);
      await tx.unsafe(migration);
      const once = await shareFunction(tx);
      const onceRights = await rights(tx);
      await tx.unsafe(migration);
      const twice = await shareFunction(tx);
      return { old, oldRights, once, onceRights, twice };
    });
    expect(state.old.args).not.toContain('emergency_number');
    expect(state.once.args).toEqual([
      ...state.old.args,
      'emergency_country',
      'emergency_number',
      'emergency_number_verified',
    ]);
    expect(state.onceRights).toEqual(state.oldRights);
    expect(state.onceRights).toEqual({ api: true, worker: false, readonly: false, public: false });
    expect(state.once.acl).toEqual(state.old.acl);
    expect({
      definer: state.once.definer,
      config: state.once.config,
      v: state.once.volatile,
    }).toEqual({ definer: true, config: ['search_path=public, pg_temp'], v: 's' });
    expect(state.twice).toEqual(state.once);
  });

  test('rule 21: the venue’s country, confirmed or not or without a number; a venue abroad; no venue city falls back to the member’s; neither, none', async () => {
    const seen = await rolledBack(async (tx) => {
      await countries(tx);
      const out: Record<string, unknown[]> = {};
      for (const [name, member, venue] of [
        ['verified venue', UNVERIFIED, VERIFIED],
        ['unverified venue', VERIFIED, UNVERIFIED],
        ['venue without a number', VERIFIED, NONE],
        ['no venue city: the member’s', VERIFIED, null],
        ['neither', null, null],
      ] as const) {
        await tx`SAVEPOINT w`;
        await shareWorld(tx, member, venue);
        out[name] = emergency(await viewAsApi(tx));
        await tx`ROLLBACK TO SAVEPOINT w`;
      }
      return out;
    });
    expect(seen).toEqual({
      // The venue abroad wins over the member's own country.
      'verified venue': [
        { emergency_country: VERIFIED, emergency_number: '112', emergency_number_verified: true },
      ],
      'unverified venue': [
        {
          emergency_country: UNVERIFIED,
          emergency_number: '199',
          emergency_number_verified: false,
        },
      ],
      'venue without a number': [
        { emergency_country: NONE, emergency_number: null, emergency_number_verified: false },
      ],
      'no venue city: the member’s': [
        { emergency_country: VERIFIED, emergency_number: '112', emergency_number_verified: true },
      ],
      neither: [
        { emergency_country: null, emergency_number: null, emergency_number_verified: false },
      ],
    });
  });

  test('the number is shown before any alert, while the member’s phone and location stay hidden', async () => {
    const rows = await rolledBack(async (tx) => {
      await countries(tx);
      await shareWorld(tx, NONE, VERIFIED);
      return viewAsApi(tx);
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      meetup_title: 'Coffee',
      match_nickname: 'Moonbeam',
      member_phone: null,
      coarse_latitude: null,
      emergency_country: VERIFIED,
      emergency_number: '112',
      emergency_number_verified: true,
    });
  });
});

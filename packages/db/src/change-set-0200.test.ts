import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0200_waitlist_join.sql and its lines in roles/roles.sql (P-0620, TRX-427; MOD-15
// rule 18): the public API's login (app_api) still writes nothing in waitlist_entries itself, and
// joins and confirms only through waitlist_join and waitlist_confirm, which check every input.
// Every case runs in the migration role's transaction, rolled back: the fixtures (a made-up country
// and two cities, one live) are written as the owner, then the calls run as app_api (SET LOCAL ROLE).

const urls = { owner: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

class Rollback extends Error {}

const hash = (n: number) => Buffer.alloc(32, n);
const sealed = Buffer.from('sealed-address');

type Join = {
  id?: string;
  channel?: string;
  who?: number;
  cityId?: number | null;
  cityText?: string | null;
  country?: string;
  token?: number;
  campaign?: string | null;
  identifier?: Buffer | null;
  ref?: string | null;
  src?: string | null;
  page?: string | null;
  consentVersion?: string | null;
  consentHash?: Buffer | null;
};
const CONSENT_HASH = Buffer.alloc(32, 7);

/** Runs `body` as app_api inside a rolled-back owner transaction with the fixtures in place. */
const asApi = async <T>(
  body: (
    tx: postgres.TransactionSql,
    w: {
      open: number;
      live: number;
      join: (j: Join) => Promise<{ outcome: string; confirm_due: boolean }>;
    },
  ) => Promise<T>,
): Promise<T> => {
  let result!: T;
  try {
    await owner.begin(async (tx) => {
      await tx`
        INSERT INTO countries (iso2, name_key, dial_code)
        VALUES ('QW', 'country.qw', '+999') ON CONFLICT (iso2) DO NOTHING`;
      const [open] = await tx<{ id: number }[]>`
        INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
        VALUES ('QW', 'Waitville', ${`waitville-${crypto.randomUUID()}`},
                'SRID=4326;POINT(0 0)'::geography, 'UTC', 'waitlist') RETURNING id`;
      const [live] = await tx<{ id: number }[]>`
        INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
        VALUES ('QW', 'Liveville', ${`liveville-${crypto.randomUUID()}`},
                'SRID=4326;POINT(0 0)'::geography, 'UTC', 'live') RETURNING id`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const join = async (j: Join) => {
        const [row] = await tx<{ outcome: string; confirm_due: boolean }[]>`
          SELECT outcome, confirm_due FROM waitlist_join(
            ${j.id ?? crypto.randomUUID()}::uuid, ${j.channel ?? 'email'}, ${hash(j.who ?? 1)},
            ${j.identifier === undefined ? sealed : j.identifier},
            ${j.cityId === undefined ? open!.id : j.cityId}::int,
            ${j.cityText ?? null}, ${j.country ?? 'QW'}, 'en'::app_locale, false,
            ${hash(100 + (j.token ?? j.who ?? 1))}, ${j.campaign ?? null}, ${j.ref ?? null},
            ${j.src === undefined ? 'web' : j.src}, ${j.page === undefined ? '/waitlist' : j.page},
            ${j.consentHash === undefined ? CONSENT_HASH : j.consentHash}, ${j.consentVersion === undefined ? 'v1' : j.consentVersion})`;
        return row!;
      };
      result = await body(tx, { open: open!.id, live: live!.id, join });
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return result;
};

/** The SQLSTATE `fn` fails with inside a savepoint, or 'ok'. */
const stateOf = async (tx: postgres.TransactionSql, fn: () => Promise<unknown>) => {
  try {
    await tx.savepoint(async () => {
      await fn();
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  }
};

afterAll(async () => {
  await owner.end({ timeout: 5 });
});

describe.skipIf(!ready)('migration 0200: the public waitlist through two functions', () => {
  test('app_api still holds nothing on waitlist_entries; a bare insert or update is refused', async () => {
    const out = await asApi(async (tx) => {
      const [p] = await tx<
        { sel: boolean; ins: boolean; upd: boolean; join: boolean; conf: boolean }[]
      >`
        SELECT has_table_privilege('app_api', 'waitlist_entries', 'SELECT') AS sel,
               has_table_privilege('app_api', 'waitlist_entries', 'INSERT') AS ins,
               has_table_privilege('app_api', 'waitlist_entries', 'UPDATE') AS upd,
               has_function_privilege('app_api', 'waitlist_confirm(sha256_hash)', 'EXECUTE') AS conf,
               has_function_privilege('app_api',
                 'waitlist_join(uuid, text, sha256_hash, bytea, integer, text, text, app_locale, boolean, sha256_hash, text, text, text, text, sha256_hash, text)',
                 'EXECUTE') AS join`;
      const insert = await stateOf(
        tx,
        () => tx`
          INSERT INTO waitlist_entries (channel, identifier_hash, city_text, country, consented_at)
          VALUES ('email', ${hash(9)}, 'X', 'QW', now())`,
      );
      const update = await stateOf(tx, () => tx`UPDATE waitlist_entries SET status = 'confirmed'`);
      return { ...p, insert, update };
    });
    expect(out).toEqual({
      sel: false,
      ins: false,
      upd: false,
      join: true,
      conf: true,
      insert: '42501',
      update: '42501',
    });
  });

  test('a new join is pending and due an e-mail; the same address and city again changes nothing', async () => {
    const out = await asApi(async (tx, w) => {
      const first = await w.join({ who: 1 });
      const again = await w.join({ who: 1, token: 7 });
      const elsewhere = await w.join({ who: 1, cityId: null, cityText: 'Somewhere', token: 8 });
      await tx.unsafe('RESET ROLE');
      const rows = await tx<{ status: string; city_text: string | null; token: boolean }[]>`
        SELECT status, city_text, confirm_token_hash = ${hash(101)} AS token FROM waitlist_entries
         WHERE identifier_hash = ${hash(1)} ORDER BY city_text NULLS FIRST`;
      return { first, again, elsewhere, rows: [...rows] };
    });
    expect(out.first).toEqual({ outcome: 'submitted', confirm_due: true });
    expect(out.again).toEqual({ outcome: 'submitted', confirm_due: false });
    // 0321 (P-1051, TRX-827): one live entry per address, so another city changes nothing either.
    expect(out.elsewhere).toEqual({ outcome: 'submitted', confirm_due: false });
    expect(out.rows).toEqual([{ status: 'pending', city_text: null, token: true }]);
  });

  test('a live city answers city_live and stores nothing (rule 18)', async () => {
    const out = await asApi(async (tx, w) => {
      const r = await w.join({ who: 2, cityId: w.live });
      await tx.unsafe('RESET ROLE');
      const [n] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_entries WHERE identifier_hash = ${hash(2)}`;
      return { r, n: n!.n };
    });
    expect(out).toEqual({ r: { outcome: 'city_live', confirm_due: false }, n: 0 });
  });

  test('every input is checked inside: anything else is 22023 and stores nothing', async () => {
    const out = await asApi(async (tx, w) => {
      const cases: Record<string, Join> = {
        sms: { channel: 'sms' },
        both_cities: { cityText: 'Also here' },
        no_city: { cityId: null, cityText: null },
        unknown_country: { country: 'QZ' },
        city_elsewhere: { country: 'NG' },
        unknown_city: { cityId: 2_000_000_000 },
        long_name: { cityId: null, cityText: 'x'.repeat(61) },
        bad_campaign: { campaign: 'Not Valid' },
        // Each refused by the function's own check, before the table's CHECK or key (23514, 23503).
        empty_identifier: { identifier: Buffer.alloc(0) },
        long_identifier: { identifier: Buffer.alloc(1025, 1) },
        country_zz: { cityId: null, cityText: 'Somewhere', country: 'ZZ' },
        long_ref: { ref: 'r'.repeat(41) },
        other_src: { src: 'other' },
        long_page: { page: `/${'p'.repeat(200)}` },
        no_consent_version: { consentVersion: null },
        long_consent_version: { consentVersion: 'v'.repeat(41) },
        no_consent_hash: { consentHash: null },
      };
      const states: Record<string, string | number> = {};
      for (const [name, j] of Object.entries(cases)) {
        states[name] = await stateOf(tx, () => w.join({ who: 3, ...j }));
      }
      await tx.unsafe('RESET ROLE');
      const [n] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_entries WHERE identifier_hash = ${hash(3)}`;
      states.rows = n!.n;
      return states;
    });
    expect(out).toEqual({
      sms: '22023',
      both_cities: '22023',
      no_city: '22023',
      unknown_country: '22023',
      city_elsewhere: '22023',
      unknown_city: '22023',
      long_name: '22023',
      bad_campaign: '22023',
      empty_identifier: '22023',
      long_identifier: '22023',
      country_zz: '22023',
      long_ref: '22023',
      other_src: '22023',
      long_page: '22023',
      no_consent_version: '22023',
      long_consent_version: '22023',
      no_consent_hash: '22023',
      rows: 0,
    });
  });

  test('the consent text accepted is stored with the entry: its hash and the version shown', async () => {
    const out = await asApi(async (tx, w) => {
      await w.join({ who: 8, consentVersion: 'v2026-12' });
      await tx.unsafe('RESET ROLE');
      const [row] = await tx<{ hash: boolean; version: string }[]>`
        SELECT consent_text_hash = ${CONSENT_HASH} AS hash, consent_text_version AS version
          FROM waitlist_entries WHERE identifier_hash = ${hash(8)}`;
      return row;
    });
    expect(out).toEqual({ hash: true, version: 'v2026-12' });
  });

  test('confirm: pending to confirmed once by the token; again, or any other token, answers false', async () => {
    const out = await asApi(async (tx, w) => {
      await w.join({ who: 4 });
      const confirm = async (n: number) =>
        (await tx<{ ok: boolean }[]>`SELECT waitlist_confirm(${hash(n)}) AS ok`)[0]!.ok;
      const results = [await confirm(104), await confirm(104), await confirm(199)];
      await tx.unsafe('RESET ROLE');
      const [row] = await tx<{ status: string; confirmed: boolean; token: boolean }[]>`
        SELECT status, confirmed_at IS NOT NULL AS confirmed, confirm_token_hash IS NULL AS token
          FROM waitlist_entries WHERE identifier_hash = ${hash(4)}`;
      return { results, row };
    });
    expect(out).toEqual({
      results: [true, false, false],
      row: { status: 'confirmed', confirmed: true, token: true },
    });
  });

  test('confirm takes only a pending entry: a deleted one still holding its token stays deleted', async () => {
    const out = await asApi(async (tx, w) => {
      await w.join({ who: 6 });
      await tx.unsafe('RESET ROLE');
      await tx`
        UPDATE waitlist_entries SET status = 'deleted', deleted_at = now(), identifier_enc = NULL
         WHERE identifier_hash = ${hash(6)}`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const [r] = await tx<{ ok: boolean }[]>`SELECT waitlist_confirm(${hash(106)}) AS ok`;
      await tx.unsafe('RESET ROLE');
      const [row] = await tx<{ status: string; confirmed: boolean }[]>`
        SELECT status, confirmed_at IS NOT NULL AS confirmed
          FROM waitlist_entries WHERE identifier_hash = ${hash(6)}`;
      return { ok: r!.ok, row };
    });
    expect(out).toEqual({ ok: false, row: { status: 'deleted', confirmed: false } });
  });

  test('W01 carries the token; the consent text is a draft placeholder', async () => {
    const [w01] = await owner<{ deep_link: string }[]>`
      SELECT deep_link FROM notification_templates WHERE code = 'W01'`;
    const [consent] = await owner<{ status: string }[]>`
      SELECT status FROM i18n_strings WHERE key = 'waitlist.consent' AND locale = 'en'`;
    expect({ link: w01!.deep_link, consent: consent!.status }).toEqual({
      link: '/waitlist/confirm?token=:token',
      consent: 'draft',
    });
  });
});

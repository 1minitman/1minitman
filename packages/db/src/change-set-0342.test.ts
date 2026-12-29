import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0342_waitlist_unsubscribe.sql and its roles.sql lines (P-1178, TRX-952,
// GAP-MOD15-24) on a real database: the token table no app role but the worker reads (and only to
// purge), the two definers with their guards and grants, one unsubscribe per address that answers
// false for unknown, expired and used links, and a fresh join clearing `unsubscribed_at`. Every
// case runs in an owner transaction that is rolled back; the calls run as the role that makes them
// (SET LOCAL ROLE), so nothing is left behind.
const urls = { owner: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const hash = () => createHash('sha256').update(randomBytes(32).toString('base64url')).digest();
const CONSENT = Buffer.alloc(32, 7);

type Tx = postgres.TransactionSql;
/** Runs `body` in an owner transaction with a waitlist city, always rolled back. */
const rolledBack = async <T>(body: (tx: Tx, cityId: number) => Promise<T>): Promise<T> => {
  let result!: T;
  try {
    await owner.begin(async (tx) => {
      await tx`
        INSERT INTO countries (iso2, name_key, dial_code)
        VALUES ('QW', 'country.qw', '+999') ON CONFLICT (iso2) DO NOTHING`;
      const [city] = await tx<{ id: number }[]>`
        INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
        VALUES ('QW', 'Waitville', ${`waitville-${randomUUID()}`},
                'SRID=4326;POINT(0 0)'::geography, 'UTC', 'waitlist') RETURNING id`;
      result = await body(tx, city!.id);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return result;
};

/** A confirmed entry for a fresh address, written as the owner. */
const entry = async (tx: Tx, cityId: number, identifier = hash()) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO waitlist_entries (channel, identifier_hash, identifier_enc, city_id, country,
                                  status, consented_at, confirmed_at)
    VALUES ('email', ${identifier}, ${Buffer.from('sealed')}, ${cityId}, 'QW', 'confirmed', now(),
            now())
    RETURNING id::text AS id`;
  return { id: row!.id, identifier };
};

/** As `role`; on a refusal the savepoint in `refusal` rolls the role back with the rest. */
const as = async <T>(tx: Tx, role: string, work: () => Promise<T>): Promise<T> => {
  await tx.unsafe(`SET LOCAL ROLE ${role}`);
  const value = await work();
  await tx.unsafe('RESET ROLE');
  return value;
};
const issue = (tx: Tx, entryId: string, tokenHash: Buffer) =>
  as(
    tx,
    'app_worker',
    () => tx`
    SELECT issue_waitlist_unsubscribe_token(${entryId}::uuid, ${tokenHash}::sha256_hash) AS expires`,
  );
const unsubscribe = async (tx: Tx, tokenHash: Buffer) => {
  const [row] = await as(
    tx,
    'app_api',
    () => tx<{ done: boolean }[]>`
    SELECT waitlist_unsubscribe(${tokenHash}::sha256_hash) AS done`,
  );
  return row!.done;
};
const unsubscribedAt = async (tx: Tx, id: string) => {
  const [row] = await tx<{ at: Date | null }[]>`
    SELECT unsubscribed_at AS at FROM waitlist_entries WHERE id = ${id}::uuid`;
  return row!.at;
};
const refusal = async (tx: Tx, work: () => Promise<unknown>) => {
  await tx`SAVEPOINT refusal`;
  try {
    await work();
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT refusal`;
    const e = error as { code?: string; message?: string };
    return `${e.code} ${e.message}`;
  }
  await tx`RELEASE SAVEPOINT refusal`;
  return 'no refusal';
};

describe.skipIf(!ready)('0342 · waitlist_unsubscribe_tokens', () => {
  test('RLS forced, no policy; only the worker reads and deletes; the entry cascade', async () => {
    const [table] = await owner<{ rls: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
        FROM pg_class c WHERE c.oid = 'waitlist_unsubscribe_tokens'::regclass`;
    expect(table).toEqual({ rls: true, forced: true, policies: 0 });
    const grants = await owner`
      SELECT r AS role,
             has_table_privilege(r, 'waitlist_unsubscribe_tokens', 'INSERT, UPDATE') AS writes,
             has_table_privilege(r, 'waitlist_unsubscribe_tokens', 'DELETE') AS "delete",
             has_table_privilege(r, 'waitlist_unsubscribe_tokens', 'SELECT') AS reads
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) r ORDER BY r`;
    expect([...grants]).toEqual([
      { role: 'app_admin_api', writes: false, delete: false, reads: false },
      { role: 'app_api', writes: false, delete: false, reads: false },
      { role: 'app_worker', writes: false, delete: true, reads: true },
    ]);
    await rolledBack(async (tx, cityId) => {
      const { id } = await entry(tx, cityId);
      await issue(tx, id, hash());
      await tx`DELETE FROM waitlist_entries WHERE id = ${id}::uuid`;
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_unsubscribe_tokens WHERE entry_id = ${id}::uuid`;
      expect(left!.n).toBe(0);
    });
  });

  test('the definers: pinned search_path, PUBLIC revoked, the one caller each', async () => {
    const seen = await owner`
      SELECT p.proname AS name, p.prosecdef AS definer,
             'search_path=public, pg_temp' = ANY(p.proconfig) AS path,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS "publicRole"
        FROM pg_proc p
       WHERE p.proname IN ('issue_waitlist_unsubscribe_token', 'waitlist_unsubscribe')
       ORDER BY p.proname`;
    const off = { definer: true, path: true, admin: false, publicRole: false };
    expect([...seen]).toEqual([
      { name: 'issue_waitlist_unsubscribe_token', ...off, api: false, worker: true },
      { name: 'waitlist_unsubscribe', ...off, api: true, worker: false },
    ]);
  });
});

describe.skipIf(!ready)('0342 · issue and unsubscribe', () => {
  test('a link lives notifications.unsubscribe_token_days; expired links go at the next issue', () =>
    rolledBack(async (tx, cityId) => {
      const { id } = await entry(tx, cityId);
      const old = hash();
      const [row] = await issue(tx, id, old);
      const days = (new Date(row!.expires as string).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(59.9);
      expect(days).toBeLessThanOrEqual(60);
      await tx`UPDATE waitlist_unsubscribe_tokens
                  SET expires_at = now() - interval '1 second', created_at = now() - interval '61 days'
                WHERE token_hash = ${old}`;
      await issue(tx, id, hash());
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_unsubscribe_tokens WHERE token_hash = ${old}`;
      expect(left!.n).toBe(0);
    }));

  test('issue refuses a member context, a missing input and an unknown or deleted entry', () =>
    rolledBack(async (tx, cityId) => {
      const { id } = await entry(tx, cityId);
      expect(
        await refusal(tx, () =>
          as(tx, 'app_worker', async () => {
            await tx`SELECT set_config('app.user_id', ${randomUUID()}, true)`;
            await tx`SELECT issue_waitlist_unsubscribe_token(${id}::uuid, ${hash()}::sha256_hash)`;
          }),
        ),
      ).toBe('42501 worker context required');
      expect(await refusal(tx, () => issue(tx, randomUUID(), hash()))).toBe('22023 unknown entry');
      expect(
        await refusal(tx, () =>
          as(
            tx,
            'app_worker',
            () => tx`
            SELECT issue_waitlist_unsubscribe_token(NULL::uuid, ${hash()}::sha256_hash)`,
          ),
        ),
      ).toBe('22023 missing input');
      await tx`UPDATE waitlist_entries SET status = 'deleted', identifier_enc = NULL, deleted_at = now()
                WHERE id = ${id}::uuid`;
      expect(await refusal(tx, () => issue(tx, id, hash()))).toBe('22023 unknown entry');
    }));

  test('a live link unsubscribes once; used, unknown, expired and null links answer false', () =>
    rolledBack(async (tx, cityId) => {
      const { id } = await entry(tx, cityId);
      const other = await entry(tx, cityId);
      const live = hash();
      await issue(tx, id, live);
      expect(await unsubscribe(tx, live)).toBe(true);
      const first = await unsubscribedAt(tx, id);
      expect(first).not.toBeNull();
      // Used again: nothing changes, the time stays the first one.
      expect(await unsubscribe(tx, live)).toBe(false);
      expect(await unsubscribedAt(tx, id)).toEqual(first);
      expect(await unsubscribe(tx, hash())).toBe(false);
      const expired = hash();
      await issue(tx, other.id, expired);
      await tx`UPDATE waitlist_unsubscribe_tokens
                  SET expires_at = now() - interval '1 second', created_at = now() - interval '61 days'
                WHERE token_hash = ${expired}`;
      expect(await unsubscribe(tx, expired)).toBe(false);
      expect(await unsubscribedAt(tx, other.id)).toBeNull();
      const [nil] = await as(
        tx,
        'app_api',
        () => tx<{ done: boolean }[]>`
        SELECT waitlist_unsubscribe(NULL) AS done`,
      );
      expect(nil!.done).toBe(false);
    }));

  test("the address's other live entries leave too; a deleted one is untouched", () =>
    rolledBack(async (tx, cityId) => {
      const first = await entry(tx, cityId);
      // An older duplicate of the same address in another city (from before 0321's rule).
      const [second] = await tx<{ id: number }[]>`
        INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
        VALUES ('QW', 'Otherville', ${`otherville-${randomUUID()}`},
                'SRID=4326;POINT(0 0)'::geography, 'UTC', 'waitlist') RETURNING id`;
      const twin = await entry(tx, second!.id, first.identifier);
      const link = hash();
      await issue(tx, first.id, link);
      await tx`UPDATE waitlist_entries SET status = 'deleted', identifier_enc = NULL, deleted_at = now()
                WHERE id = ${twin.id}::uuid`;
      expect(await unsubscribe(tx, link)).toBe(true);
      expect(await unsubscribedAt(tx, first.id)).not.toBeNull();
      expect(await unsubscribedAt(tx, twin.id)).toBeNull();
    }));
});

describe.skipIf(!ready)('0342 · a rejoin is a fresh double opt-in', () => {
  /** A join as the public API's login makes it; `token` is the hash its W01 would carry. */
  const join = (
    tx: Tx,
    cityId: number,
    identifier: Buffer,
    token: Buffer,
    version = 'v9',
    marketing = true,
  ) =>
    as(
      tx,
      'app_api',
      () => tx<{ outcome: string; entry_id: string | null; confirm_due: boolean }[]>`
      SELECT outcome, entry_id::text AS entry_id, confirm_due FROM waitlist_join(
        ${randomUUID()}::uuid, 'email', ${identifier}, ${Buffer.from('sealed')}, ${cityId}::int,
        NULL, 'QW', 'en'::app_locale, ${marketing}, ${token}, NULL, NULL, 'web', '/waitlist',
        ${CONSENT}, ${version})`,
    );
  const confirm = async (tx: Tx, token: Buffer) => {
    const [row] = await as(
      tx,
      'app_api',
      () => tx<{ done: boolean }[]>`
      SELECT waitlist_confirm(${token}::sha256_hash) AS done`,
    );
    return row!.done;
  };
  /** An entry that left the list, its consent dated ten days back. */
  const left = async (tx: Tx, cityId: number) => {
    const made = await entry(tx, cityId);
    const link = hash();
    await issue(tx, made.id, link);
    expect(await unsubscribe(tx, link)).toBe(true);
    await tx`UPDATE waitlist_entries
                SET consented_at = now() - interval '10 days', consent_text_version = 'v1'
              WHERE id = ${made.id}::uuid`;
    return made;
  };
  const state = async (tx: Tx, id: string) => {
    const [row] = await tx`
      SELECT unsubscribed_at IS NOT NULL AS "left", status, marketing_opt_in AS opt,
             consent_text_version AS version, consented_at > now() - interval '1 minute' AS fresh
        FROM waitlist_entries WHERE id = ${id}::uuid`;
    return row;
  };

  test('a rejoin asks for W01 for the entry; nothing changes until it is confirmed', () =>
    rolledBack(async (tx, cityId) => {
      const { id, identifier } = await left(tx, cityId);
      const token = hash();
      const [answer] = await join(tx, cityId, identifier, token);
      expect(answer).toEqual({ outcome: 'submitted', entry_id: id, confirm_due: true });
      expect(await state(tx, id)).toEqual({
        left: true,
        status: 'confirmed',
        opt: false,
        version: 'v1',
        fresh: false,
      });
      // RLS forced, no policy, no grant: the API reads none of it.
      const [rows] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_rejoins WHERE entry_id = ${id}::uuid`;
      expect(rows!.n).toBe(1);
    }));

  test('confirming the rejoin clears the mark and records its consent then; again is false', () =>
    rolledBack(async (tx, cityId) => {
      const { id, identifier } = await left(tx, cityId);
      const token = hash();
      await join(tx, cityId, identifier, token);
      expect(await confirm(tx, hash())).toBe(false);
      expect(await confirm(tx, token)).toBe(true);
      expect(await state(tx, id)).toEqual({
        left: false,
        status: 'confirmed',
        opt: true,
        version: 'v9',
        fresh: true,
      });
      expect(await confirm(tx, token)).toBe(false);
      const [rows] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_rejoins WHERE entry_id = ${id}::uuid`;
      expect(rows!.n).toBe(0);
    }));

  test("W01's per-address window: a second rejoin inside it changes nothing; after it, a new token", () =>
    rolledBack(async (tx, cityId) => {
      const { id, identifier } = await left(tx, cityId);
      const first = hash();
      const second = hash();
      const third = hash();
      expect((await join(tx, cityId, identifier, first))[0]!.confirm_due).toBe(true);
      expect([...(await join(tx, cityId, identifier, second, 'v10', false))]).toEqual([
        { outcome: 'submitted', entry_id: null, confirm_due: false },
      ]);
      // The second token was never stored: only the first confirms.
      expect(await confirm(tx, second)).toBe(false);
      // The window is W01's template throttle (0033: 86400 s).
      const [window] = await tx<{ seconds: number }[]>`
        SELECT (throttle ->> 'window_seconds')::int AS seconds FROM notification_templates
         WHERE code = 'W01'`;
      expect(window!.seconds).toBe(86400);
      await tx`UPDATE waitlist_rejoins SET created_at = now() - interval '86401 seconds'
                WHERE entry_id = ${id}::uuid`;
      expect([...(await join(tx, cityId, identifier, third))]).toEqual([
        { outcome: 'submitted', entry_id: id, confirm_due: true },
      ]);
      // The newer token replaced the older one.
      expect(await confirm(tx, first)).toBe(false);
      expect(await confirm(tx, third)).toBe(true);
      expect((await state(tx, id))!.left).toBe(false);
    }));

  test('a rejoin token older than 7 days confirms nothing', () =>
    rolledBack(async (tx, cityId) => {
      const { id, identifier } = await left(tx, cityId);
      const token = hash();
      await join(tx, cityId, identifier, token);
      await tx`UPDATE waitlist_rejoins SET created_at = now() - interval '7 days 1 minute'
                WHERE entry_id = ${id}::uuid`;
      expect(await confirm(tx, token)).toBe(false);
      expect((await state(tx, id))!.left).toBe(true);
    }));

  test('a listed address joining again changes nothing and asks for no W01', () =>
    rolledBack(async (tx, cityId) => {
      const { id, identifier } = await entry(tx, cityId);
      const [before] = await tx`
        SELECT consented_at, marketing_opt_in, consent_text_version FROM waitlist_entries
         WHERE id = ${id}::uuid`;
      expect([...(await join(tx, cityId, identifier, hash()))]).toEqual([
        { outcome: 'submitted', entry_id: null, confirm_due: false },
      ]);
      const [after] = await tx`
        SELECT consented_at, marketing_opt_in, consent_text_version FROM waitlist_entries
         WHERE id = ${id}::uuid`;
      expect(after).toEqual(before!);
      const [rows] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_rejoins WHERE entry_id = ${id}::uuid`;
      expect(rows!.n).toBe(0);
    }));

  test('waitlist_rejoins: RLS forced, no policy; only the worker reads and deletes', async () => {
    const grants = await owner`
      SELECT r AS role,
             has_table_privilege(r, 'waitlist_rejoins', 'INSERT, UPDATE') AS writes,
             has_table_privilege(r, 'waitlist_rejoins', 'DELETE') AS "delete",
             has_table_privilege(r, 'waitlist_rejoins', 'SELECT') AS reads
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) r ORDER BY r`;
    expect([...grants]).toEqual([
      { role: 'app_admin_api', writes: false, delete: false, reads: false },
      { role: 'app_api', writes: false, delete: false, reads: false },
      { role: 'app_worker', writes: false, delete: true, reads: true },
    ]);
    const [table] = await owner<{ rls: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
        FROM pg_class c WHERE c.oid = 'waitlist_rejoins'::regclass`;
    expect(table).toEqual({ rls: true, forced: true, policies: 0 });
  });
});

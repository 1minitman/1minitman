import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0026_profiles_insert_policy.sql (MOD-03-API-03b, GAP-MOD03-52) on a real
// database: the member API login may create its own profile at C4 and no one else's. Every row
// written here is synthetic and removed again.
const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const made: string[] = [];

type Tx = postgres.TransactionSql;
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
  api.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    return run(tx);
  }) as Promise<T>;

const newMember = async () => {
  const [user] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`sc0026-${randomUUID()}@example.test`}, 'Synthetic', 'onboarding', 8)
    RETURNING id`;
  made.push(user!.id);
  return user!.id;
};

const insertProfile = (tx: Tx, userId: string) =>
  tx`INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
     VALUES (${userId}, 'Synthetic', DATE '1995-01-01', 'woman', 'men', 'long_term')`;

afterAll(async () => {
  if (ready && made.length) {
    await withSharedTablesLock(() => worker`DELETE FROM users WHERE id = ANY(${made})`);
  }
  await Promise.all([api.end(), worker.end()]);
}, 120_000);

describe.skipIf(!ready)('migration 0026: profiles_insert', () => {
  test('is the only INSERT policy on profiles, limited to the member', async () => {
    const rows = await worker<{ name: string; cmd: string; check: string }[]>`
      SELECT policyname AS name, cmd, with_check AS check FROM pg_policies
       WHERE tablename = 'profiles' ORDER BY policyname`;
    expect(rows.map((r) => [r.name, r.cmd])).toEqual([
      ['profiles_insert', 'INSERT'],
      ['profiles_read', 'SELECT'],
      ['profiles_write', 'UPDATE'],
    ]);
    expect(rows[0]!.check).toBe('(user_id = app_current_user_id())');
  });

  test('a member creates their own profile', async () => {
    const id = await newMember();
    await asMember(id, (tx) => insertProfile(tx, id));
    const [row] = await worker<{ n: number }[]>`
      SELECT count(*)::int AS n FROM profiles WHERE user_id = ${id}`;
    expect(row!.n).toBe(1);
  });

  test("a member cannot create another member's profile", async () => {
    const me = await newMember();
    const other = await newMember();
    const error = await asMember(me, (tx) => insertProfile(tx, other)).then(
      () => null,
      (reason: unknown) => reason as { code?: string },
    );
    expect(error?.code).toBe('42501');
  });

  test('without a member context nothing is inserted', async () => {
    const id = await newMember();
    const error = await api
      .begin((tx) => insertProfile(tx, id))
      .then(
        () => null,
        (reason: unknown) => reason as { code?: string },
      );
    expect(error?.code).toBe('42501');
  });
});

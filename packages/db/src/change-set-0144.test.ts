import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0144_create_group.sql (MOD-12-API-03, P-0545; TRX-330): create_group() runs as
// its owner with the search path pinned, only app_api may call it, the 0007 guard holds, more
// than five rules are refused, and slugs are made from the name and stay unique. What it writes
// and the limit are proven in apps/api `groups-create.integration.test.ts`. Rolled back.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
const SIGNATURE =
  'create_group(uuid, text, text, text, text, group_join_rule_t, group_post_rule_t, text[])';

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
const as = async <T>(tx: Tx, memberId: string, body: () => Promise<T>) => {
  await tx`SAVEPOINT s`;
  try {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    const value = await body();
    await tx`RESET ROLE`;
    await tx`RELEASE SAVEPOINT s`;
    return value;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return (error as { code?: string }).code ?? 'error';
  }
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0144 · create_group()', () => {
  test('a definer with a pinned search path; app_api alone may execute it', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${SIGNATURE}::regprocedure`;
    const roles = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, ${SIGNATURE}, 'EXECUTE') AS ok FROM unnest(${roles}::text[]) AS r`;
    expect([{ ...fn }, Object.fromEntries(rows.map((r) => [r.role, r.ok]))]).toEqual([
      { definer: true, config: ['search_path=public, pg_temp'] },
      {
        app_api: true,
        app_admin_api: false,
        app_worker: false,
        app_readonly: false,
        public: false,
      },
    ]);
  });

  test('the 0007 guard, at most five rules, slugs from the name and unique', async () => {
    const seen = await rolledBack(async (tx) => {
      const person = async (n: number) => {
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO users (email, country, role, plan, is_verified, verified_at)
          VALUES (${`cg.${run}.${n}@example.test`}, 'NG', 'SUPER', 'gold', true, now()) RETURNING id::text AS id`;
        return row!.id;
      };
      const [a, b] = [await person(1), await person(2)];
      const create = (who: string, as_: string, name: string, rules: string[] = []) =>
        as(tx, as_, async () => {
          const [row] = await tx<{ id: string }[]>`
            SELECT create_group(${who}::uuid, ${name}, NULL, 'other', NULL, 'public', 'premium_plus',
                                ${`{${rules.map((r) => `"${r}"`).join(',')}}`}::text[])::text AS id`;
          return row!.id;
        });
      const slugOf = async (id: string) =>
        (await tx<{ slug: string }[]>`SELECT slug FROM groups WHERE id = ${id}::uuid`)[0]!.slug;
      const forOther = await create(b, a, 'Not mine');
      const sixRules = await create(a, a, 'Too many', Array(6).fill('Be kind'));
      const one = await create(a, a, 'Lagos  Book Club!');
      const two = await create(a, a, 'Lagos Book Club');
      const symbols = await create(a, a, '!!! ???');
      return {
        forOther,
        sixRules,
        slugs: [await slugOf(one), await slugOf(two), await slugOf(symbols)].map((s) =>
          s.replace(/[0-9a-f]{8}$/, '#'),
        ),
        distinct: new Set([await slugOf(one), await slugOf(two)]).size,
      };
    });
    expect(seen).toEqual({
      forOther: '42501',
      sixRules: '22023',
      slugs: ['lagos-book-club-#', 'lagos-book-club-#', 'group-#'],
      distinct: 2,
    });
  });
});

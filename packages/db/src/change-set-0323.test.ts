import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { LATEST_MIGRATION } from './generated/migrations';
import { databaseReady } from './test-env';

// Proves migration 0323_alerts_and_migration_readiness.sql (P-1087, TRX-863): the
// `vendor.down_threshold` key, and migration_applied(text), the member API's one window on the
// migration ledger: SECURITY DEFINER with a pinned search_path, EXECUTE for app_api alone, true
// for an applied name and false for one not applied, while the ledger itself stays closed. Every
// probe that writes runs in a transaction rolled back.

const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const member = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0323_alerts_and_migration_readiness.sql'),
  'utf8',
);
/** A name no migration file has: `9999` sorts after every real one. */
const NOT_APPLIED = '9999_not_applied_yet.sql';

/** Thrown to roll a probe back: nothing it did is kept. */
class Rollback extends Error {}
const probe = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      result = await fn(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
};

afterAll(async () => {
  await Promise.all([owner.end(), member.end()]);
});

describe.skipIf(!ready)('0323 · alerts and migration readiness (P-1087)', () => {
  test('vendor.down_threshold: 3 probes, 1..60, not public, in vendors', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, value_type, is_public, min_value::text AS min, max_value::text AS max, unit,
             group_key, source_ref
        FROM remote_config WHERE key = 'vendor.down_threshold'`;
    expect({ ...row }).toEqual({
      value: 3,
      value_type: 'int',
      is_public: false,
      min: '1',
      max: '60',
      unit: 'probes',
      group_key: 'vendors',
      source_ref: 'TRX-863',
    });
  });

  test('migration_applied(): SECURITY DEFINER, pinned search_path, EXECUTE for app_api only', async () => {
    const [fn] = await owner<
      {
        definer: boolean;
        path: string[] | null;
        publicRun: boolean;
        api: boolean;
        others: boolean;
      }[]
    >`
      SELECT p.prosecdef AS definer, p.proconfig AS path,
             EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicRun",
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE')
               OR has_function_privilege('app_worker', p.oid, 'EXECUTE') AS others
        FROM pg_proc p WHERE p.oid = 'migration_applied(text)'::regprocedure`;
    expect(fn).toEqual({
      definer: true,
      path: ['search_path=public, pg_temp'],
      publicRun: false,
      api: true,
      others: false,
    });
  });

  test('as app_api: the newest migration the code knows is applied, an unknown one is not', async () => {
    const [row] = await member<{ latest: boolean; unknown: boolean }[]>`
      SELECT migration_applied(${LATEST_MIGRATION}) AS latest,
             migration_applied(${NOT_APPLIED}) AS unknown`;
    expect(row).toEqual({ latest: true, unknown: false });
  });

  test('as app_api: the ledger itself stays closed', async () => {
    const error = await member`SELECT name FROM schema_migrations LIMIT 1`.catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe('42501');
  });

  test('a database ahead of the code still answers true for the code`s newest name', async () => {
    const answer = await probe(async (tx) => {
      await tx`INSERT INTO schema_migrations (name, checksum) VALUES (${NOT_APPLIED}, 'synthetic')`;
      const [row] = await tx<{ latest: boolean; ahead: boolean }[]>`
        SELECT migration_applied(${LATEST_MIGRATION}) AS latest,
               migration_applied(${NOT_APPLIED}) AS ahead`;
      return row;
    });
    expect(answer).toEqual({ latest: true, ahead: true });
  });

  test('a second run changes nothing: an edited threshold is kept', async () => {
    const value = await probe(async (tx) => {
      await tx`UPDATE remote_config SET value = '7'::jsonb WHERE key = 'vendor.down_threshold'`;
      await tx.unsafe(MIGRATION).simple();
      const [row] = await tx<{ value: unknown }[]>`
        SELECT value FROM remote_config WHERE key = 'vendor.down_threshold'`;
      return row?.value;
    });
    expect(value).toBe(7);
  });
});

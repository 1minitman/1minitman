import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { AppEnvMismatchError, assertAppEnv, checkAppEnv, createDatabase } from './client';
import { databaseReady } from './test-env';

// The environment marker (TRX-056 amended by TRX-187, migration 0042, GAP-MOD00-45) on
// PostgreSQL 16 (`pnpm services:up && pnpm db:migrate && pnpm db:roles`). Local and test
// databases have no `app_environment` row, and these tests never commit one: app_env() would
// change for every suite on the database. A row is written by the migration role inside a
// transaction that is rolled back, and read there as an app role (`SET LOCAL ROLE`), which sees
// the transaction's own row and has only that role's privileges.
const urls = {
  admin: process.env.ADMIN_DATABASE_URL,
  member: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady({
  ADMIN_DATABASE_URL: urls.admin,
  DATABASE_URL: urls.member,
  WORKER_DATABASE_URL: urls.worker,
  DATABASE_MIGRATION_URL: urls.migration,
});

const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });

class Rollback {
  constructor(readonly value: unknown) {}
}

describe.skipIf(!ready)('the environment marker (TRX-187)', () => {
  const migrator = connect(urls.migration);
  afterAll(() => migrator.end());

  /** Runs `fn` as `role`, with the database marked `env` (or unmarked), and rolls it all back. */
  const marked = async <T>(
    env: string | null,
    role: string,
    fn: (tx: postgres.TransactionSql) => Promise<T>,
  ): Promise<T> => {
    try {
      await migrator.begin(async (tx) => {
        if (env !== null) await tx`INSERT INTO app_environment (env) VALUES (${env})`;
        await tx`SET LOCAL ROLE ${tx(role)}`;
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('not rolled back');
  };
  const check = (env: string | null, appEnv: string) =>
    marked(env, 'app_admin_api', (tx) => checkAppEnv(tx, appEnv, 'admin'));

  test('with no row: every environment but local refuses to start (P-1132)', async () => {
    for (const appEnv of ['production', 'staging', 'demo', 'dev']) {
      await expect(check(null, appEnv)).rejects.toBeInstanceOf(AppEnvMismatchError);
      await expect(check(null, appEnv)).rejects.toThrow(/no app_environment row/);
    }
    expect(await check(null, 'local')).toBe('development');
    // The row name of local, as a CLI's --env gives it, is local too.
    expect(await check(null, 'development')).toBe('development');
  });

  test('a row that names the same environment passes, and app_env() reports it', async () => {
    expect(await check('production', 'production')).toBe('production');
    expect(await check('staging', 'staging')).toBe('staging');
    expect(await check('development', 'local')).toBe('development');
  });

  test('a row that names another environment refuses every APP_ENV, not only production', async () => {
    for (const [env, appEnv] of [
      ['staging', 'production'],
      ['production', 'staging'],
      ['production', 'local'],
      ['development', 'staging'],
      ['staging', 'local'],
    ] as const) {
      await expect(check(env, appEnv)).rejects.toThrow(
        new RegExp(`APP_ENV is ${appEnv} but the admin database is marked ${env}`),
      );
    }
  });

  test('the row wins over a session setting: no login can SET its way out of production', async () => {
    const reported = await marked('production', 'app_admin_api', async (tx) => {
      await tx`SET LOCAL app.env = 'development'`;
      const [row] = await tx<{ env: string }[]>`SELECT app_env() AS env`;
      return row?.env;
    });
    expect(reported).toBe('production');
  });

  test('a temporary table cannot stand in for the row, for any app role', async () => {
    for (const role of ['app_api', 'app_admin_api', 'app_worker']) {
      const seen = await marked('production', role, async (tx) => {
        await tx`CREATE TEMPORARY TABLE app_environment (id boolean, env text) ON COMMIT DROP`;
        await tx`INSERT INTO app_environment VALUES (true, 'development')`;
        const [row] = await tx<{ env: string }[]>`SELECT app_env() AS env`;
        return { env: row?.env, check: await checkAppEnv(tx, 'production', 'admin') };
      });
      expect(seen).toEqual({ env: 'production', check: 'production' });
    }
  });

  test('one row at most, of a known environment', async () => {
    const refused = (write: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      migrator.begin(async (tx) => {
        await write(tx);
        throw new Rollback(null);
      });
    await expect(
      refused((tx) => tx`INSERT INTO app_environment (env) VALUES ('staging'), ('production')`),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      refused((tx) => tx`INSERT INTO app_environment (id, env) VALUES (false, 'staging')`),
    ).rejects.toThrow(/check constraint/);
    await expect(
      refused((tx) => tx`INSERT INTO app_environment (env) VALUES ('local')`),
    ).rejects.toThrow(/check constraint/);
  });

  test('assertAppEnv runs the same check on a pool', async () => {
    const prod = createDatabase({
      url: urls.admin ?? '',
      surface: 'admin',
      appEnv: 'production',
      max: 1,
    });
    const staging = createDatabase({
      url: urls.admin ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
    });
    const local = createDatabase({
      url: urls.admin ?? '',
      surface: 'admin',
      appEnv: 'local',
      max: 1,
    });
    try {
      // The test database has no row: production and staging refuse (P-1132), local starts.
      await expect(assertAppEnv(prod)).rejects.toBeInstanceOf(AppEnvMismatchError);
      await expect(assertAppEnv(staging)).rejects.toBeInstanceOf(AppEnvMismatchError);
      expect(await assertAppEnv(local)).toBe('development');
    } finally {
      await Promise.all([prod.close(), staging.close(), local.close()]);
    }
  });
});

describe.skipIf(!ready)('only the migration role writes the marker (TRX-187)', () => {
  const logins = {
    member: connect(urls.member),
    admin: connect(urls.admin),
    worker: connect(urls.worker),
  };
  afterAll(() => Promise.all(Object.values(logins).map((login) => login.end())));

  for (const [name, login] of Object.entries(logins)) {
    test(`the ${name} login reads it and every write is refused`, async () => {
      const rows = await login`SELECT env FROM app_environment`;
      expect(rows.length).toBeLessThanOrEqual(1);
      const denied = /permission denied/;
      await expect(login`INSERT INTO app_environment (env) VALUES ('production')`).rejects.toThrow(
        denied,
      );
      await expect(login`UPDATE app_environment SET env = 'production'`).rejects.toThrow(denied);
      await expect(login`DELETE FROM app_environment`).rejects.toThrow(denied);
      await expect(login`TRUNCATE app_environment`).rejects.toThrow(denied);
    });
  }
});

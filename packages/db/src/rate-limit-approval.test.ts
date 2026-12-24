import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// MOD-17 rule 17 (P-0944, the gate map): in production the database itself refuses a change to
// `rate_limit_policies` without an approval (`trg_rlp_approval` → enforce_config_approval(
// 'security.rate_limits')); elsewhere it lets it through. The production marker is an
// `app_environment` row written inside a transaction that is always rolled back, as
// app-env.test.ts does, so no other suite ever sees it.
const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

class Rollback {
  constructor(readonly value: unknown) {}
}

describe.skipIf(!ready)('MOD-17 rule 17: rate limits need an approval in production', () => {
  const migrator = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => migrator.end());

  /** Runs `fn` with the database marked `env` (or unmarked), then rolls everything back. */
  const marked = async <T>(env: string | null, fn: (tx: postgres.TransactionSql) => Promise<T>) => {
    try {
      await migrator.begin(async (tx) => {
        if (env !== null) await tx`INSERT INTO app_environment (env) VALUES (${env})`;
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('not rolled back');
  };
  /** 'ok', or the error's SQLSTATE, each in its own savepoint so the transaction goes on. */
  const attempt = (tx: postgres.TransactionSql, run: (sp: postgres.TransactionSql) => unknown) =>
    tx
      .savepoint(async (sp) => {
        await run(sp);
        return 'ok';
      })
      .catch((error: { code?: string }) => error.code ?? 'error');

  const KEY = 'test.p0944_rule17';
  const insert = (sp: postgres.TransactionSql) => sp`
    INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, applies_to, description)
    VALUES (${KEY}, 'ip', 10, 60, 'test', 'Synthetic policy for MOD-17 rule 17')`;

  test('rule 17: in production a new rate limit and a change to one are refused without an approval; elsewhere both go through', async () => {
    const production = await marked('production', async (tx) => [
      await attempt(tx, insert),
      await attempt(
        tx,
        (sp) => sp`
        UPDATE rate_limit_policies SET max_requests = max_requests + 1
         WHERE key = (SELECT key FROM rate_limit_policies ORDER BY key LIMIT 1)`,
      ),
    ]);
    const development = await marked(null, async (tx) => [
      await attempt(tx, insert),
      await attempt(
        tx,
        (sp) => sp`
        UPDATE rate_limit_policies SET max_requests = max_requests + 1 WHERE key = ${KEY}`,
      ),
    ]);
    expect({ production, development }).toEqual({
      production: ['42501', '42501'],
      development: ['ok', 'ok'],
    });
  });
});

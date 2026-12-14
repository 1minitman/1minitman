import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0120_role_after_lapse.sql (MOD-10-API-07, P-0514, TRX-301) on a real database:
// role_after_lapse() is compute_member_role() without the named subscription's grants, read-only
// and not a definer. Every case runs in an owner transaction that is rolled back.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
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

const member = async (tx: Tx, verified = true) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`lapse.${run}.${n}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  // A verified member has verified_at and a verified role (users CHECKs); the owner may set them.
  if (verified)
    await tx`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${row!.id}`;
  return row!.id;
};

/** A grant from `source` for `plan`, naming `sourceId`, live now unless `ends`/`revoked` say so. */
const grant = async (
  tx: Tx,
  memberId: string,
  source: string,
  plan: string,
  sourceId: string | null,
  options: { ends?: string; revoked?: boolean } = {},
) => {
  await tx`
    INSERT INTO entitlement_grants (user_id, source, source_id, plan_code, starts_at, ends_at,
                                    revoked_at, revoke_reason)
    VALUES (${memberId}, ${source}::grant_source_t, ${sourceId}, ${plan}::plan_t,
            now() - interval '30 days', ${options.ends ? tx.unsafe(options.ends) : null},
            ${options.revoked ? tx.unsafe('now()') : null}, ${options.revoked ? 'test' : null})`;
};

const after = async (tx: Tx, memberId: string, subscription: string, at = 'now()') => {
  const [row] = await tx<{ role: string; plan: string }[]>`
    SELECT role::text AS role, plan::text AS plan
      FROM role_after_lapse(${memberId}, ${subscription}, ${tx.unsafe(at)})`;
  return `${row!.role}/${row!.plan}`;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0120 · role_after_lapse()', () => {
  test('read-only, not a definer, a pinned search path; the member API and the worker may call it, not PUBLIC', async () => {
    const [fn] = await owner<Record<string, unknown>[]>`
      SELECT p.prosecdef AS definer, p.provolatile AS volatility, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api_execute,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker_execute,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin_execute
        FROM pg_proc p WHERE p.proname = 'role_after_lapse'`;
    expect({ ...fn }).toEqual({
      definer: false,
      volatility: 's',
      config: ['search_path=public, pg_temp'],
      public_execute: false,
      api_execute: true,
      worker_execute: true,
      admin_execute: false,
    });
  });

  test("the named subscription's grants drop away, open-ended or not; nothing else does", async () => {
    const seen = await rolledBack(async (tx) => {
      const sub = crypto.randomUUID();
      const other = crypto.randomUUID();
      const out: Record<string, string> = {};

      const premium = await member(tx);
      await grant(tx, premium, 'subscription', 'premium', sub);
      out.premiumNow = await after(tx, premium, other);
      out.premiumLapsed = await after(tx, premium, sub);

      const gold = await member(tx);
      await grant(tx, gold, 'subscription', 'premium', sub);
      await grant(tx, gold, 'subscription', 'gold', other);
      out.otherSubscriptionKept = await after(tx, gold, sub);

      const comped = await member(tx);
      await grant(tx, comped, 'subscription', 'gold', sub);
      await grant(tx, comped, 'admin_comp', 'premium', null);
      out.compKept = await after(tx, comped, sub);

      // Only the subscription's own grants drop: another source naming the same id stays.
      const sameId = await member(tx);
      await grant(tx, sameId, 'subscription', 'premium', sub);
      await grant(tx, sameId, 'admin_comp', 'gold', sub);
      out.otherSourceSameIdKept = await after(tx, sameId, sub);

      const stale = await member(tx);
      await grant(tx, stale, 'subscription', 'gold', sub);
      await grant(tx, stale, 'admin_comp', 'premium', null, { ends: "now() - interval '1 day'" });
      await grant(tx, stale, 'admin_comp', 'gold', null, { revoked: true });
      out.endedAndRevokedIgnored = await after(tx, stale, sub);

      const later = await member(tx);
      await grant(tx, later, 'admin_comp', 'premium', null, { ends: "now() + interval '2 days'" });
      out.compBeforeItsEnd = await after(tx, later, sub, "now() + interval '1 day'");
      out.compAfterItsEnd = await after(tx, later, sub, "now() + interval '3 days'");

      out.basic = await after(tx, await member(tx, false), sub);

      const [same] = await tx<{ same: boolean }[]>`
        SELECT (SELECT row(role, plan) FROM compute_member_role(${gold}))
             = (SELECT row(role, plan) FROM role_after_lapse(${gold}, ${crypto.randomUUID()}, now()))
               AS same`;
      out.unrelatedSubscriptionIsComputeMemberRole = String(same!.same);
      return out;
    });
    expect(seen).toEqual({
      premiumNow: 'CLASSIC/premium',
      premiumLapsed: 'ACTIVE/free',
      otherSubscriptionKept: 'SUPER/gold',
      compKept: 'CLASSIC/premium',
      otherSourceSameIdKept: 'SUPER/gold',
      endedAndRevokedIgnored: 'ACTIVE/free',
      compBeforeItsEnd: 'CLASSIC/premium',
      compAfterItsEnd: 'ACTIVE/free',
      basic: 'BASIC/free',
      unrelatedSubscriptionIsComputeMemberRole: 'true',
    });
  });
});

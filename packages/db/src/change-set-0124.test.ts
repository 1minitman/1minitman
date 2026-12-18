import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0124_flutterwave_subscription_actionable.sql (MOD-10-API-04b, P-0516; TRX-307): the
// member API learns whether its own live web plan can be acted on at Flutterwave, through a guarded
// definer that never answers the id. The member connection's own use is in the API's web-checkout-store test.
const urls = { owner: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
/** The member API's own role (`app_api`), which holds neither the owner's role nor BYPASSRLS. */
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
const users: string[] = [];

afterAll(async () => {
  if (users.length > 0) {
    await owner`DELETE FROM subscriptions WHERE user_id = ANY(${users}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  }
  await owner.end();
  await api.end();
});

const member = async () => {
  const id = crypto.randomUUID();
  await owner`
    INSERT INTO users (id, email, first_name, status, onboarding_step)
    VALUES (${id}, ${`cs129-${id}@example.invalid`}, 'Test', 'active', 10)`;
  users.push(id);
  return id;
};
const subscription = async (user: string, provider: string, status: string, ref: string) => {
  const [price] = await owner<{ id: string }[]>`
    SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
     WHERE p.code = 'premium_monthly' AND pr.provider = ${provider} AND pr.valid_to IS NULL`;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                               environment, status, current_period_start, current_period_end,
                               latest_event_at)
    VALUES (${user}::uuid, 'premium', ${price!.id}::uuid, ${provider}, ${ref}, 'sandbox', ${status},
            now(), now() + interval '1 month', now())
    RETURNING id::text AS id`;
  return row!.id;
};
/** The function as a member: app.user_id set for the transaction, as withMemberTx does. */
const asMember = (user: string, subscriptionId: string) =>
  owner.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${user}, true)`;
    const [row] = await tx<{ ok: boolean }[]>`
      SELECT flutterwave_subscription_actionable(${subscriptionId}::uuid) AS ok`;
    return row!.ok;
  });

describe.skipIf(!ready)('migration 0124: flutterwave_subscription_actionable', () => {
  test("true only for the member's own live web plan with a numeric Flutterwave id", async () => {
    const me = await member();
    const mine = await subscription(me, 'flutterwave', 'active', '7701');
    expect(await asMember(me, mine)).toBe(true);
    // Our fallback id (Flutterwave named no subscription, GAP-MOD10-56).
    const fallback = await member();
    const unnamed = await subscription(fallback, 'flutterwave', 'active', 'fw-tx:42');
    expect(await asMember(fallback, unnamed)).toBe(false);
    // Another member's.
    expect(await asMember(await member(), mine)).toBe(false);
    // Another provider's, an ended one, and none at all.
    const store = await member();
    const apple = await subscription(store, 'app_store', 'active', '123');
    expect(await asMember(store, apple)).toBe(false);
    const ended = await member();
    const lapsed = await subscription(ended, 'flutterwave', 'lapsed', '7702');
    expect(await asMember(ended, lapsed)).toBe(false);
    expect(await asMember(me, crypto.randomUUID())).toBe(false);
  });

  test('a pinned-search-path definer, executable by the member API only', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'flutterwave_subscription_actionable(uuid)'::regprocedure`;
    expect(fn?.definer).toBe(true);
    expect(fn?.config).toEqual(['search_path=public, pg_temp']);
    const grants = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, 'flutterwave_subscription_actionable(uuid)', 'EXECUTE') AS ok
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker', 'app_readonly']) AS r
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`;
    expect(Object.fromEntries(grants.map((g) => [g.role, g.ok]))).toMatchObject({
      app_api: true,
      app_admin_api: false,
      app_worker: false,
    });
  });

  test('as the member API: refused without a member context (0007 guard), answered within one', async () => {
    const me = await member();
    const mine = await subscription(me, 'flutterwave', 'active', '7703');
    const refused = await api`SELECT flutterwave_subscription_actionable(${mine}::uuid) AS ok`.then(
      () => null,
      (reason: unknown) => reason as { code?: string },
    );
    expect(refused?.code).toBe('42501');
    const answers = await api.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${me}, true)`;
      const [own] = await tx<{ ok: boolean }[]>`
        SELECT flutterwave_subscription_actionable(${mine}::uuid) AS ok`;
      return own!.ok;
    });
    expect(answers).toBe(true);
  });
});

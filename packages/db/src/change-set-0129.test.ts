import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0129_trials.sql (MOD-10-API-06, P-0513, TRX-300; rule 12) on a real database:
// the trial definers, the eligibility order, once per person across accounts (the identity key the
// API computes from the face fingerprint and passes in; here a stand-in hash per face), the web
// trial's hand-off, cancel keeping access, store trials recorded or flagged, the fingerprint read
// bounded to the caller, and two accounts of one person starting at once. Cases run in an owner
// transaction that is rolled back, but the race, which needs two committed connections.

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

/** `body` as the member API for `memberId`: { ok, value } or { ok: false, code }. */
const asMember = async <T>(tx: Tx, memberId: string, body: () => Promise<T>) => {
  await tx`SAVEPOINT s`;
  try {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    const value = await body();
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT s`;
    return { ok: true as const, value };
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return { ok: false as const, code: (error as { code?: string }).code ?? 'error' };
  }
};

/** The identity key the API would pass for each member (P-0513 keyed): a stand-in per face. */
const keys = new Map<string, Buffer | null>();
const keyOf = (face: number) => createHash('sha256').update(`test-face:${face}`).digest();

/** A member, verified (a Black Badge) unless told otherwise, with a face fingerprint `face`. */
const member = async (tx: Tx, options: { verified?: boolean; face?: number | null } = {}) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`tr.${run}.${n}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  if (options.verified ?? true) {
    await tx`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${row!.id}`;
  }
  const face = options.face === undefined ? n : options.face;
  if (face !== null) {
    await tx`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
      VALUES (${row!.id}, 'test', '\\x00'::bytea,
              decode(lpad(to_hex(${face}::int), 64, '0'), 'hex'))`;
  }
  keys.set(row!.id, face === null ? null : keyOf(face));
  return row!.id;
};

const eligibility = (tx: Tx, who: string) =>
  asMember(tx, who, async () => {
    const [row] = await tx<{ eligible: boolean; days: number; reason: string | null }[]>`
      SELECT eligible, trial_days AS days, reason FROM trial_eligibility(${who}::uuid, ${keys.get(who) ?? null}::bytea)`;
    return `${row!.eligible}/${row!.days}/${row!.reason}`;
  });

const start = (tx: Tx, who: string) =>
  asMember(tx, who, async () => {
    const [row] = await tx<{ id: string; days: number }[]>`
      SELECT trial_id::text AS id, round(extract(epoch FROM ends_at - started_at) / 86400)::int AS days
        FROM start_trial(${who}::uuid, ${keys.get(who) ?? null}::bytea)`;
    return row!;
  });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0129 · the Premium trial', () => {
  test('guarded definers with a pinned search path, granted to their callers only', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker
        FROM pg_proc p
       WHERE p.proname IN ('trial_identity_fingerprint', 'trial_eligibility', 'start_trial',
                           'cancel_trial', 'record_store_trial', 'trial_identity_key')
       ORDER BY p.proname`;
    const shape = { definer: true, config: ['search_path=public, pg_temp'], public: false };
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { name: 'cancel_trial', ...shape, api: true, worker: false },
      { name: 'record_store_trial', ...shape, api: false, worker: true },
      { name: 'start_trial', ...shape, api: true, worker: false },
      { name: 'trial_eligibility', ...shape, api: true, worker: false },
      { name: 'trial_identity_fingerprint', ...shape, api: true, worker: true },
    ]);
  });

  test('rule 12: eligibility in order, and the reason each refusal is coded', async () => {
    const seen = await rolledBack(async (tx) => {
      const unverified = await member(tx, { verified: false });
      const paying = await member(tx);
      const [price] = await tx<{ id: string }[]>`
        SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave' ORDER BY pr.version DESC LIMIT 1`;
      await tx`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end)
        VALUES (${paying}, 'premium', ${price!.id}, 'flutterwave', ${`s.${n}`}, 'active',
                now() - interval '1 day', now() + interval '29 days')`;
      const faceless = await member(tx, { face: null });
      const fresh = await member(tx);
      const reasons = [
        await eligibility(tx, unverified),
        await eligibility(tx, paying),
        await eligibility(tx, faceless),
        await eligibility(tx, fresh),
      ];
      const codes = [
        await start(tx, unverified),
        await start(tx, paying),
        await start(tx, faceless),
      ].map((r) => (r.ok ? 'ok' : r.code));
      const notMine = await asMember(
        tx,
        unverified,
        () => tx`SELECT * FROM trial_eligibility(${fresh}::uuid, ${keys.get(fresh)!}::bytea)`,
      );
      const shortKey = await asMember(
        tx,
        fresh,
        () => tx`SELECT * FROM start_trial(${fresh}::uuid, '\\x0102'::bytea)`,
      );
      return {
        reasons: reasons.map((r) => (r.ok ? r.value : r.code)),
        codes,
        notMine: notMine.ok ? 'ok' : notMine.code,
        shortKey: shortKey.ok ? 'ok' : shortKey.code,
      };
    });
    expect(seen).toEqual({
      reasons: [
        'false/3/verification_required',
        'false/3/subscription_exists',
        'false/3/identity_unavailable',
        'true/3/null',
      ],
      codes: ['MT001', 'MT002', 'MT004'],
      notMine: '42501',
      shortKey: '22023',
    });
  });

  test('once per person: the web trial runs 3 days and hands its grant to billing.sync; asked again it answers itself; the same face on another account is refused', async () => {
    const seen = await rolledBack(async (tx) => {
      const first = await member(tx, { face: 777 });
      const second = await member(tx, { face: 777 });
      const started = await start(tx, first);
      const again = await start(tx, first);
      const handOffs = await tx<{ event: string; source: string; member: string }[]>`
        SELECT event_id AS event, payload ->> 'source' AS source,
               payload -> 'data' ->> 'member_id' AS member
          FROM webhook_events WHERE provider = 'flutterwave' AND event_id LIKE 'trial_start:%'
           AND payload -> 'data' ->> 'member_id' = ${first}`;
      // Rule 4: the grant is billing.sync's, through grant_entitlement; none is written here.
      const [grants] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM entitlement_grants WHERE user_id = ${first}::uuid AND source = 'trial'`;
      const duplicate = await start(tx, second);
      const second_ = await eligibility(tx, second);
      return {
        started: started.ok ? started.value.days : started.code,
        sameTrial: started.ok && again.ok && started.value.id === again.value.id,
        handOffs: handOffs.map((h) => ({
          event: h.event === `trial_start:${started.ok ? started.value.id : ''}`,
          source: h.source,
          member: h.member === first,
        })),
        grants: grants!.n,
        duplicate: duplicate.ok ? 'ok' : duplicate.code,
        secondReason: second_.ok ? second_.value : second_.code,
      };
    });
    expect(seen).toEqual({
      started: 3,
      sameTrial: true,
      handOffs: [{ event: true, source: 'trial_start', member: true }],
      grants: 0,
      duplicate: 'MT003',
      secondReason: 'false/3/trial_already_used',
    });
  });

  test('cancel keeps the trial to ends_at; without a live trial nothing is cancelled', async () => {
    const seen = await rolledBack(async (tx) => {
      const who = await member(tx);
      await start(tx, who);
      const cancelled = await asMember(
        tx,
        who,
        () =>
          tx<
            { cancelled: boolean }[]
          >`SELECT cancelled_at IS NOT NULL AS cancelled FROM cancel_trial(${who}::uuid)`,
      );
      const [trial] = await tx<{ live: boolean }[]>`
        SELECT ends_at > now() AS live FROM trials WHERE user_id = ${who}::uuid`;
      const none = await asMember(
        tx,
        await member(tx),
        () => tx`SELECT * FROM cancel_trial(app_current_user_id())`,
      );
      return {
        cancelled: cancelled.ok ? cancelled.value.map((r) => r.cancelled) : cancelled.code,
        live: trial!.live,
        none: none.ok ? none.value.length : none.code,
      };
    });
    expect(seen).toEqual({ cancelled: [true], live: true, none: 0 });
  });

  test('Q4: a store trial is recorded for the person; a used or unknown identity answers its flag (billing.sync writes it for A19), never refused', async () => {
    const seen = await rolledBack(async (tx) => {
      const [price] = await tx<{ id: string }[]>`
        SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE p.code = 'premium_monthly' AND pr.provider = 'app_store' ORDER BY pr.version DESC LIMIT 1`;
      const storeSub = async (who: string) => {
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                     status, current_period_start, current_period_end, trial_start, trial_end)
          VALUES (${who}, 'premium', ${price!.id}, 'app_store', ${`as.${crypto.randomUUID()}`}, 'trialing',
                  now(), now() + interval '3 days', now(), now() + interval '3 days')
          RETURNING id::text AS id`;
        return row!.id;
      };
      const record = async (who: string, sub: string, key = keys.get(who) ?? null) => {
        await tx`SAVEPOINT r`;
        try {
          await tx.unsafe('SET LOCAL ROLE app_worker');
          const [row] = await tx<{ r: string }[]>`
            SELECT record_store_trial(${who}::uuid, 'app_store', ${sub}::uuid, now() + interval '3 days',
                                      ${key}::bytea) AS r`;
          await tx`RESET ROLE`;
          await tx`RELEASE SAVEPOINT r`;
          return row!.r;
        } catch (error) {
          await tx`ROLLBACK TO SAVEPOINT r`;
          return (error as { code?: string }).code ?? 'error';
        }
      };
      const a = await member(tx, { face: 555 });
      const subA = await storeSub(a);
      const b = await member(tx, { face: 555 });
      const subB = await storeSub(b);
      const c = await member(tx, { face: null });
      const subC = await storeSub(c);
      // Review: a key that is not 32 bytes is refused (22023), before anything is recorded.
      const d = await member(tx, { face: 556 });
      const shortKey = await record(d, await storeSub(d), Buffer.from([1, 2, 3]));
      const results = [
        await record(a, subA),
        await record(a, subA),
        await record(b, subB),
        await record(c, subC),
      ];

      const [rows] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM trials WHERE user_id IN (${a}::uuid, ${b}::uuid, ${c}::uuid)`;
      return { results, trials: rows!.n, shortKey };
    });
    expect(seen).toEqual({
      results: ['recorded', 'recorded', 'trial_already_used', 'identity_unavailable'],
      trials: 1,
      shortKey: '22023',
    });
  });

  test("the fingerprint: a member reads their own only; another member's is refused", async () => {
    const seen = await rolledBack(async (tx) => {
      const a = await member(tx);
      const b = await member(tx);
      const read = (as: string, of: string) =>
        asMember(tx, as, async () => {
          const [row] = await tx<{ has: boolean }[]>`
            SELECT trial_identity_fingerprint(${of}::uuid) IS NOT NULL AS has`;
          return row!.has;
        });
      const own = await read(a, a);
      const other = await read(a, b);
      return { own: own.ok ? own.value : own.code, other: other.ok ? other.value : other.code };
    });
    expect(seen).toEqual({ own: true, other: '42501' });
  });

  test('review: two accounts of one person starting at once: the second is refused MT003, not a 500', async () => {
    const face = 900_000 + Math.floor(Math.random() * 1_000_000);
    const ids: string[] = [];
    await owner.begin(async (tx) => {
      ids.push(await member(tx, { face }), await member(tx, { face }));
    });
    const [a, b] = ids as [string, string];
    const one = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
    const two = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
    const startAs = async (tx: Tx, who: string) => {
      await tx`SELECT set_config('app.user_id', ${who}, true)`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      await tx`SELECT * FROM start_trial(${who}::uuid, ${keys.get(who)!}::bytea)`;
    };
    try {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let started!: () => void;
      const first = new Promise<void>((resolve) => (started = resolve));
      // The first account's trial is written and held uncommitted; the second starts meanwhile.
      const committed = one.begin(async (tx) => {
        await startAs(tx, a);
        started();
        await held;
      });
      await first;
      const second = two
        .begin((tx) => startAs(tx, b))
        .then(
          () => 'ok',
          (error: { code?: string }) => error.code ?? 'error',
        );
      // The second waits on the unique identity key until the first commits.
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await committed;
      const [rows] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM trials WHERE user_id IN (${a}::uuid, ${b}::uuid)`;
      expect({ second: await second, trials: rows!.n }).toEqual({ second: 'MT003', trials: 1 });
    } finally {
      await one.end();
      await two.end();
      await owner`DELETE FROM webhook_events WHERE event_id LIKE 'trial_start:%'
                    AND payload -> 'data' ->> 'member_id' IN (${a}, ${b})`;
      await owner`DELETE FROM trials WHERE user_id IN (${a}::uuid, ${b}::uuid)`;
      await owner`DELETE FROM face_templates WHERE user_id IN (${a}::uuid, ${b}::uuid)`;
      await owner`DELETE FROM role_history WHERE user_id IN (${a}::uuid, ${b}::uuid)`;
      await owner`DELETE FROM users WHERE id IN (${a}::uuid, ${b}::uuid)`;
    }
  });
});

import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0113_billing_accepted_gaps.sql (MOD-10-DB-01, P-0504; TRX-293;
// GAP-MOD10-14..18): the compare rows, the invoice counter and its grants, the invoice job, the
// MOD-10 schedules, credits booked once per part, and the store links. Written rows roll back.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback<T> extends Error {
  constructor(readonly value: T) {
    super('roll back the test rows');
  }
}
/** Runs `fn` in a transaction, rolls it back and returns what `fn` returned. */
const rolledBack = <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> =>
  owner
    .begin(async (tx) => {
      throw new Rollback(await fn(tx));
    })
    .then(
      () => undefined as T,
      (e: unknown) => {
        if (e instanceof Rollback) return e.value as T;
        throw e;
      },
    );

describe.skipIf(!ready)('migration 0113: what MOD-10 rulings accept', () => {
  test('TRX-103: one compare row per entitlement, in order; calls seeded off', async () => {
    const rows = await owner<
      { key: string; label_key: string; entitlement_key: string; sort: number; active: boolean }[]
    >`
      SELECT key, label_key, entitlement_key, sort, is_active AS active
        FROM plan_compare_rows ORDER BY sort`;
    const entitlements = await owner<{ key: string }[]>`SELECT key FROM entitlements`;
    expect(rows).toHaveLength(26); // 0303 (P-1034) adds discovery.incognito's, off
    expect(new Set(rows.map((r) => r.entitlement_key))).toEqual(
      new Set(entitlements.map((e) => e.key)),
    );
    expect(rows.map((r) => r.sort)).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));
    expect({ ...rows[0] }).toEqual({
      key: 'discovery_specs_per_day',
      label_key: 'compare.discovery_specs_per_day',
      entitlement_key: 'discovery.specs_per_day',
      sort: 1,
      active: true,
    });
    expect(rows.filter((r) => !r.active).map((r) => r.entitlement_key)).toEqual([
      'calls.audio_video',
      'discovery.incognito',
    ]);
  });

  test('TRX-080: one counter row; the app roles read and update it, never add or remove', async () => {
    // One row. Its number starts at 1 and only moves on: the worker suite's invoices.render may
    // have taken numbers on a shared database (P-0897), so it is checked as a whole number ≥ 1.
    const counter = [
      ...(await owner<{ id: boolean; n: number }[]>`
      SELECT id, next_number::int AS n FROM invoice_counter`),
    ];
    expect(counter.map((row) => row.id)).toEqual([true]);
    expect(Number.isInteger(counter[0]!.n) && counter[0]!.n >= 1).toBe(true);
    const held = await owner<{ role: string; privilege: string }[]>`
      SELECT r.role, p.privilege
        FROM (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role),
             (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(privilege)
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role)
         AND has_table_privilege(r.role, 'invoice_counter', p.privilege)
       ORDER BY 1, 2`;
    const roles = [...new Set(held.map((h) => h.role))];
    expect(held.map((h) => `${h.role} ${h.privilege}`)).toEqual(
      roles.flatMap((role) => [`${role} SELECT`, `${role} UPDATE`]),
    );
    // The CHECK keeps it to one row.
    const second = await rolledBack((tx) =>
      tx`INSERT INTO invoice_counter (id) VALUES (false)`.then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      ),
    );
    expect(second).toBe('23514');
  });

  test('TRX-058 and R20: invoices.render polls; MOD-10 jobs scheduled; offers jobs not', async () => {
    const rows = await owner<{ name: string; cron: string | null }[]>`
      SELECT name, cron FROM worker_jobs
       WHERE name IN ('billing.grace', 'billing.trial_reminder', 'entitlements.reconcile',
                      'webhooks.retry', 'billing.reconcile', 'lapse.purge', 'briefing.refresh',
                      'invoices.render', 'billing.sync', 'offers.end', 'offers.pool_watch',
                      'offers.purge_identifiers')
       ORDER BY name`;
    expect(Object.fromEntries(rows.map((r) => [r.name, r.cron]))).toEqual({
      'billing.grace': '5 * * * *',
      'billing.reconcile': '15 2 * * *',
      // Set by 0116 (MOD-10-API-03): it polls (GAP-MOD10-26).
      'billing.sync': '* * * * *',
      'billing.trial_reminder': '10 * * * *',
      'briefing.refresh': '0 9 * * *',
      'entitlements.reconcile': '20 * * * *',
      'invoices.render': '*/5 * * * *',
      'lapse.purge': '50 3 * * *',
      'offers.end': null,
      'offers.pool_watch': null,
      'offers.purge_identifiers': null,
      'webhooks.retry': '* * * * *',
    });
    const [job] = await owner`
      SELECT module, run_now_allowed, is_destructive FROM worker_jobs
       WHERE name = 'invoices.render'`;
    expect({ ...job }).toEqual({ module: 'A19', run_now_allowed: true, is_destructive: false });
  });

  test('GAP-MOD10-14: 400 days are 366 + 34; a retried overturn books nothing more', async () => {
    const booked = await rolledBack(async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`credits.${crypto.randomUUID().slice(0, 8)}@example.test`}, 'Synthetic', 'active', 10)
        RETURNING id::text AS id`;
      const [restriction] = await tx<{ id: string }[]>`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
        VALUES (${user!.id}, 'suspended', 'moderator', 'harassment', now() + interval '400 days')
        RETURNING id::text AS id`;
      const book = () => tx`
        INSERT INTO billing_credits (user_id, days, reason, restriction_id, part)
        VALUES (${user!.id}, 366, 'suspension_overturned', ${restriction!.id}, 1),
               (${user!.id}, 34, 'suspension_overturned', ${restriction!.id}, 2)
        ON CONFLICT (restriction_id, reason, part) WHERE restriction_id IS NOT NULL DO NOTHING`;
      await book();
      await book();
      // Without the index's ON CONFLICT, a second identical part is refused outright.
      const again = await tx
        .savepoint(
          (sp) => sp`
          INSERT INTO billing_credits (user_id, days, reason, restriction_id, part)
          VALUES (${user!.id}, 34, 'suspension_overturned', ${restriction!.id}, 2)`,
        )
        .then(
          () => 'ok',
          (e: { code?: string }) => e.code,
        );
      const rows = await tx<{ part: number; days: number }[]>`
        SELECT part, days FROM billing_credits
         WHERE restriction_id = ${restriction!.id} ORDER BY part`;
      return { again, rows: rows.map((r) => ({ ...r })) };
    });
    expect(booked).toEqual({
      again: '23505',
      rows: [
        { part: 1, days: 366 },
        { part: 2, days: 34 },
      ],
    });
  });

  test('GAP-MOD10-14: a part is 1 to 100 (review note on #494)', async () => {
    const outcomes = await rolledBack(async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`parts.${crypto.randomUUID().slice(0, 8)}@example.test`}, 'Synthetic', 'active', 10)
        RETURNING id::text AS id`;
      const tryPart = (part: number) =>
        tx
          .savepoint(
            (sp) => sp`
            INSERT INTO billing_credits (user_id, days, reason, part)
            VALUES (${user!.id}, 1, 'goodwill', ${part})`,
          )
          .then(
            () => 'ok',
            (e: { code?: string }) => e.code,
          );
      return [await tryPart(0), await tryPart(1), await tryPart(100), await tryPart(101)];
    });
    expect(outcomes).toEqual(['23514', 'ok', 'ok', '23514']);
  });

  test('GAP-MOD10-09: the four billing policies, per member (owner, 14 Dec 2026)', async () => {
    const rows = await owner<
      { key: string; scope: string; max: number; window: number; lockout: number | null }[]
    >`
      SELECT key, scope, max_requests AS max, window_seconds AS window, lockout_seconds AS lockout
        FROM rate_limit_policies WHERE starts_with(key, 'billing.') ORDER BY key`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { key: 'billing.checkout', scope: 'account', max: 10, window: 3600, lockout: null },
      { key: 'billing.reads', scope: 'account', max: 60, window: 60, lockout: null },
      { key: 'billing.restore', scope: 'account', max: 5, window: 3600, lockout: null },
      { key: 'billing.trial', scope: 'account', max: 5, window: 86400, lockout: null },
    ]);
  });

  test('GAP-MOD10-08: the store links are public billing keys', async () => {
    const rows = await owner<{ key: string; value: string; public: boolean; group: string }[]>`
      SELECT key, value #>> '{}' AS value, is_public AS public, group_key AS group
        FROM remote_config
       WHERE key IN ('billing.store_manage_url.app_store', 'billing.store_manage_url.google_play',
                     'billing.apple_refund_url')
       ORDER BY key`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        key: 'billing.apple_refund_url',
        value: 'https://reportaproblem.apple.com',
        public: true,
        group: 'billing',
      },
      {
        key: 'billing.store_manage_url.app_store',
        value: 'https://apps.apple.com/account/subscriptions',
        public: true,
        group: 'billing',
      },
      {
        key: 'billing.store_manage_url.google_play',
        value: 'https://play.google.com/store/account/subscriptions',
        public: true,
        group: 'billing',
      },
    ]);
  });
});

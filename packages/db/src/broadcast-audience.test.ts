import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  broadcastAudienceWhere,
  broadcastRuleSixteen,
  readBroadcastRuleFacts,
  type BroadcastRuleFacts,
} from './broadcast-audience';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import { withWorkerTx } from './transactions';

// P-1414 / P-1419 (TRX-1189, TRX-1194): the broadcast audience and rule 16, shared by the admin
// estimate and the worker's fan-out. The parity of the two is held in the admin broadcast suite;
// here each fragment is pinned on its own, and run against the database.

const dialect = new PgDialect();
const render = (fragment: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(fragment);

const facts = (category: Partial<BroadcastRuleFacts['category']> = {}): BroadcastRuleFacts => ({
  cap: 2,
  category: {
    is_transactional: false,
    is_marketing: false,
    default_push: true,
    default_email: false,
    ...category,
  },
});

describe('broadcastAudienceWhere', () => {
  test('an empty audience is every member', () => {
    expect(render(broadcastAudienceWhere({})).sql).toBe('true');
  });

  test('every key narrows, each with its own values as parameters', () => {
    const { sql: text, params } = render(
      broadcastAudienceWhere({
        countries: ['NG'],
        city_ids: [7],
        roles: ['ACTIVE'],
        plans: ['gold'],
        locales: ['pcm'],
        active_within_days: 30,
      }),
    );
    for (const condition of [
      'u.country::text = ANY',
      'p.city_id::text = ANY',
      'u.role::text = ANY',
      'u.plan::text = ANY',
      'u.locale::text = ANY',
      'u.last_active_at >= now() - make_interval(days =>',
    ]) {
      expect(text).toContain(condition);
    }
    expect(text.split(' AND ').length).toBeGreaterThanOrEqual(7);
    expect(params).toEqual(['["NG"]', '["7"]', '["ACTIVE"]', '["gold"]', '["pcm"]', 30]);
  });
});

describe('broadcastRuleSixteen', () => {
  test('a marketing category needs a granted marketing consent; any other needs none', () => {
    const marketing = broadcastRuleSixteen('news', facts({ is_marketing: true }));
    expect(render(marketing.consentOk).sql).toContain("c.kind = 'marketing'");
    expect(render(broadcastRuleSixteen('account', facts()).consentOk).sql).toBe('true');
  });

  test('rule 13: a transactional category still reaches an unsubscribe_marketing address', () => {
    const transactional = render(
      broadcastRuleSixteen('account', facts({ is_transactional: true })).emailSuppressed,
    ).sql;
    expect(transactional).toContain("s.reason <> 'unsubscribe_marketing'");
    const other = render(broadcastRuleSixteen('news', facts()).emailSuppressed).sql;
    expect(other).not.toContain('unsubscribe_marketing');
  });

  test("the daily cap: the fan-out's own broadcast is left out of the count; the estimate's has none", () => {
    const own = '0193a0d4-0000-7000-8000-000000000001';
    const fanOut = render(broadcastRuleSixteen('news', facts(), own).capOk);
    expect(fanOut.sql).toContain('n.broadcast_id <>');
    expect(fanOut.params).toEqual([own, 2]);
    const estimate = render(broadcastRuleSixteen('news', facts()).capOk);
    expect(estimate.sql).not.toContain('n.broadcast_id <>');
    expect(estimate.params).toEqual([2]);
  });

  test("each channel's switch falls back to the category's default; in-app is on", () => {
    const rule = broadcastRuleSixteen('news', facts({ default_push: true, default_email: false }));
    expect(render(rule.pushOn).params).toEqual(['news', 'push', true]);
    expect(render(rule.emailOn).params).toEqual(['news', 'email', false]);
    expect(render(rule.inAppOn).params).toEqual(['news', 'in_app', true]);
  });
});

const urls = { worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('the shared audience on PostgreSQL (worker login)', () => {
  let worker: Database;
  beforeAll(() => {
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 1 });
  });
  afterAll(async () => {
    await worker.close();
  });

  test('readBroadcastRuleFacts: the seeded cap and the category; null for an unknown category', async () => {
    const news = await withWorkerTx(worker, (tx) => readBroadcastRuleFacts(tx, 'news'));
    expect(news).toMatchObject({ category: { is_marketing: true, is_transactional: false } });
    expect(Number.isInteger(news!.cap) && news!.cap > 0).toBe(true);
    const account = await withWorkerTx(worker, (tx) => readBroadcastRuleFacts(tx, 'account'));
    expect(account).toMatchObject({ category: { is_transactional: true } });
    expect(
      await withWorkerTx(worker, (tx) => readBroadcastRuleFacts(tx, 'no_such_category_p1419')),
    ).toBeNull();
  });

  test('every fragment runs against users as the estimate and the fan-out use it', async () => {
    const news = (await withWorkerTx(worker, (tx) => readBroadcastRuleFacts(tx, 'news')))!;
    const rule = broadcastRuleSixteen('news', news, '0193a0d4-0000-7000-8000-000000000001');
    const [row] = (await withWorkerTx(worker, (tx) =>
      tx.execute(sql`
        SELECT count(*) FILTER (WHERE ${rule.active} AND ${rule.consentOk} AND ${rule.capOk})::int
                 AS base,
               count(*) FILTER (WHERE ${rule.pushOn} AND ${rule.pushReach})::int AS push,
               count(*) FILTER (WHERE ${rule.emailOn} AND ${rule.emailReach}
                                  AND NOT ${rule.emailSuppressed})::int AS email,
               count(*) FILTER (WHERE ${rule.inAppOn})::int AS in_app
          FROM users u
         WHERE ${broadcastAudienceWhere({ locales: ['en'], active_within_days: 3650 })}`),
    )) as unknown as { base: number; push: number; email: number; in_app: number }[];
    for (const value of Object.values(row!)) expect(Number.isInteger(value)).toBe(true);
  });
});

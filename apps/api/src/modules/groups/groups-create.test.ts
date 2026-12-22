import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import type { AbuseRuleEvaluator } from '../member-identity';
import type { CreateGroupInput, CreateGroupResult } from './application/groups-create';
import {
  createGroupsCreate,
  mountGroupsCreateRoutes,
  type GroupsReads,
  type GroupsWriter,
} from './index';
import { GroupDetailSchema } from '@1minitman/contracts';
import { sampleOf } from '../../surfaces/contract-sample.test-support';

// MOD-12-API-03 (P-0545; rules 2–5): POST /v1/groups with fakes. The flag, the Premium upsell,
// the abuse rules on the name and each rule, the icon list (GAP-MOD12-26), the definer's limit
// answered 403 or 409 by plan, the name CHECK as a 422, the Idempotency-Key replay. The writes are
// proven on PostgreSQL in groups-create.integration.test.ts.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const GROUP = '0190a5a0-0000-7000-8000-0000000000cc';
const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;
const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};

interface Setup {
  flag?: boolean;
  plan?: 'free' | 'premium' | 'gold';
  ownMax?: unknown;
  blocked?: Partial<Record<string, 'contact_details' | 'other'>>;
  icons?: readonly string[] | null;
  result?: CreateGroupResult;
}

const appWith = (setup: Setup = {}) => {
  const created: CreateGroupInput[] = [];
  const writer: GroupsWriter = {
    locale: () => Promise.resolve('en'),
    iconKeys: () => Promise.resolve(setup.icons === undefined ? null : setup.icons),
    create: (_member, input) => {
      created.push(input);
      return Promise.resolve(setup.result ?? { ok: true, groupId: GROUP });
    },
  };
  const entitlements: EntitlementResolver = {
    resolve: () =>
      Promise.resolve({
        role: 'CLASSIC',
        plan: setup.plan ?? 'premium',
        isVerified: true,
        isRestricted: false,
        entitlements: { 'groups.own_max': 'ownMax' in setup ? setup.ownMax : 1 },
      } as never),
  };
  const abuse: AbuseRuleEvaluator = {
    evaluate: ({ text }) => {
      const hit = setup.blocked?.[text];
      return Promise.resolve(
        hit
          ? { blocked: true, matches: [{ ruleId: 1, key: hit, action: 'block_inline' }] }
          : { blocked: false, matches: [] },
      ) as never;
    },
  };
  const reads = {
    // The contract's own group (P-0833: the 201 body matches GroupDetailSchema, so the response
    // check records nothing for this route).
    detail: (_member: string, id: string) =>
      Promise.resolve({ ...sampleOf(GroupDetailSchema), id, status: 'pending_review' }),
  } as unknown as GroupsReads;
  const groups = createGroupsCreate({
    writer,
    reads,
    flags: { isOn: () => Promise.resolve(setup.flag ?? true) },
    entitlements,
    abuse,
  });
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  mountGroupsCreateRoutes(app, { guards, idempotency: createMemoryIdempotencyStore(), groups });
  return { app, created };
};

let n = 0;
const post = (app: ReturnType<typeof appWith>['app'], body: unknown, key?: string) =>
  app.request('/v1/groups', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': key ?? `0190a5a0-0000-7000-8000-${String((n += 1)).padStart(12, '0')}`,
    },
    body: JSON.stringify(body),
  });
const answer = async (res: Response) => {
  const body = (await res.json()) as {
    reason?: string;
    upsell?: string;
    errors?: { path: string; code: string }[];
  };
  return [
    res.status,
    body.reason ?? 'ok',
    body.upsell ?? body.errors?.[0]?.path ?? null,
    body.errors?.[0]?.code ?? null,
  ];
};
const BODY = { name: 'Lagos walkers', rules: ['Be kind', 'No selling'], guidelines_accepted: true };

describe('POST /v1/groups', () => {
  test('created: 201 with the group read back; the input carries the defaults', async () => {
    const { app, created } = appWith();
    const res = await post(app, BODY);
    const answer = (await res.json()) as { id: string; status: string };
    expect([res.status, answer.id, answer.status]).toEqual([201, GROUP, 'pending_review']);
    expect(GroupDetailSchema.safeParse(answer).success).toBe(true);
    expect(created).toEqual([
      {
        name: 'Lagos walkers',
        topic: 'other',
        join_rule: 'public',
        post_rule: 'premium_plus',
        rules: ['Be kind', 'No selling'],
        guidelines_accepted: true,
      } as never,
    ]);
  });

  test('rules 1 and 2: flag off 404; no right to own (Free, Verified) 403 with the Premium upsell', async () => {
    expect([
      await answer(await post(appWith({ flag: false }).app, BODY)),
      await answer(await post(appWith({ ownMax: 0 }).app, BODY)),
      await answer(await post(appWith({ ownMax: undefined }).app, BODY)),
    ]).toEqual([
      [404, 'feature_disabled', null, null],
      [403, 'entitlement', 'D15', null],
      [403, 'entitlement', 'D15', null],
    ]);
  });

  test('rules 3 and 4: the abuse rules on the name and on each owner rule; nothing is written', async () => {
    const name = appWith({ blocked: { 'Lagos walkers': 'contact_details' } });
    const rule = appWith({ blocked: { 'No selling': 'other' } });
    expect([
      await answer(await post(name.app, BODY)),
      await answer(await post(rule.app, BODY)),
      name.created.length + rule.created.length,
    ]).toEqual([
      [422, 'validation', 'name', 'contact_details'],
      [422, 'validation', 'rules[1]', 'not_allowed'],
      0,
    ]);
  });

  test('GAP-MOD12-26: an icon only from groups.icon_keys; none while the owner has not set it', async () => {
    const icon = { ...BODY, icon_key: 'books' };
    expect([
      await answer(await post(appWith({ icons: null }).app, icon)),
      await answer(await post(appWith({ icons: ['music'] }).app, icon)),
      await answer(await post(appWith({ icons: ['books', 'music'] }).app, icon)),
    ]).toEqual([
      [422, 'validation', 'icon_key', 'not_allowed'],
      [422, 'validation', 'icon_key', 'not_allowed'],
      [201, 'ok', null, null],
    ]);
  });

  test('the definer at the limit: 409 own_limit_reached on Gold, 403 D15 below it; the name CHECK is a 422', async () => {
    const limit: CreateGroupResult = { ok: false, refusal: 'own_limit' };
    expect([
      await answer(await post(appWith({ plan: 'gold', ownMax: 10, result: limit }).app, BODY)),
      await answer(await post(appWith({ plan: 'premium', result: limit }).app, BODY)),
      await answer(
        await post(appWith({ result: { ok: false, refusal: 'name_contact' } }).app, BODY),
      ),
    ]).toEqual([
      [409, 'own_limit_reached', null, null],
      [403, 'entitlement', 'D15', null],
      [422, 'validation', 'name', 'contact_details'],
    ]);
  });

  test('Idempotency-Key: required; a retry with the same key replays the answer and writes once', async () => {
    const { app, created } = appWith();
    const key = '0190a5a0-0000-7000-8000-00000000abcd';
    const first = await post(app, BODY, key);
    const again = await post(app, BODY, key);
    const missing = await app.request('/v1/groups', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    expect([first.status, again.status, created.length, missing.status]).toEqual([
      201, 201, 1, 400,
    ]);
  });

  test('the contract: the guidelines confirmed, at most five rules, a name of 3–40', async () => {
    const { app, created } = appWith();
    expect([
      (await post(app, { ...BODY, guidelines_accepted: false })).status,
      (await post(app, { ...BODY, rules: Array(6).fill('Be kind') })).status,
      (await post(app, { ...BODY, name: 'ab' })).status,
      created.length,
    ]).toEqual([422, 422, 422, 0]);
  });
});

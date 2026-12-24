import { describe, expect, test } from 'bun:test';
import {
  AdminGroupDetailSchema,
  AdminGroupRowSchema,
  AdminGroupMembersPageSchema,
  AdminGroupsPageSchema,
} from '@1minitman/contracts';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import { sampleOf } from '../../surfaces/contract-sample.test-support';
import { createGroupsAdmin, mountGroupsAdminRoutes } from './index';
import type { GroupsAdminStore } from './index';

// MOD-12-API-09 (P-0584): the A18 routes with a fake store. Each route reaches the store with the
// admin's scopes and the reason in the audit context; every write takes an Idempotency-Key and
// sends group.updated to the active members with their own rows; a store's problem is the answer;
// no service is 503.

const ADMIN = '0190a5a0-0000-7000-8000-0000000000a1';
const G = '0190a5a0-0000-7000-8000-0000000000cc';
const U = '0190a5a0-0000-7000-8000-0000000000dd';
const warnings: string[] = [];
const logger = {
  debug: () => {},
  info: () => {},
  warn: (message: string) => warnings.push(message),
  error: () => {},
  child: () => logger,
} as unknown as Logger;
const guardCalls: unknown[][] = [];
const guards: AdminGuards = {
  requireAdmin: (...args: unknown[]) => {
    guardCalls.push(args);
    return createMiddleware<AppEnv>(async (c, next) => {
      c.set('admin', { adminId: ADMIN, sessionId: 's' });
      await next();
    });
  },
  requireAdminSession: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};
const membership = {
  status: 'active',
  role: 'member',
  muted: false,
  unreadCount: 0,
  lastReadAt: null,
  joinedAt: '2026-12-16T10:00:00.000000Z',
  requestedAt: null,
};

const appWith = (store: Partial<GroupsAdminStore> | null, enabled = true) => {
  const calls: unknown[][] = [];
  const published: [string, string, string][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      const [actor, ...rest] = args as [
        { adminId: string; scopes: unknown; context: { reason?: string } },
        ...unknown[],
      ];
      calls.push([name, actor.adminId, actor.scopes, actor.context.reason ?? null, ...rest]);
      // The answers are the contract's own shapes (P-0642): a page for the list, the group for
      // every other route.
      return Promise.resolve(
        name === 'members'
          ? sampleOf(AdminGroupMembersPageSchema)
          : name === 'list'
            ? {
                ...sampleOf(AdminGroupsPageSchema),
                items: [{ ...sampleOf(AdminGroupRowSchema), id: G, name }],
              }
            : { ...sampleOf(AdminGroupDetailSchema), id: G, name },
      );
    };
  const full: GroupsAdminStore = {
    list: record('list'),
    detail: record('detail'),
    members: record('members'),
    act: record('act'),
    dismissReports: record('dismissReports'),
    transfer: record('transfer'),
    requestRename: record('requestRename'),
    removeMember: record('removeMember'),
    audience: () => Promise.resolve({ status: 'paused', members: [{ userId: U, membership }] }),
    ...store,
  };
  const app = createRouter().basePath('/admin/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  mountGroupsAdminRoutes(app, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    scopesOf: () => Promise.resolve([{ kind: 'country', value: 'NG' }]),
    ...(store === null
      ? {}
      : {
          groups: createGroupsAdmin({
            store: full,
            publish: (userId, frame) => {
              published.push([userId, frame.type, (frame.data as { status: string }).status]);
              return Promise.resolve();
            },
            logger,
            flags: { isOn: () => Promise.resolve(enabled) },
          }),
        }),
  });
  return { app, calls, published };
};
let key = 0;
const call = async (
  app: ReturnType<typeof appWith>['app'],
  method: string,
  path: string,
  body?: unknown,
) => {
  key += 1;
  const res = await app.request(`/admin/v1${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(method === 'POST'
        ? { 'idempotency-key': `0190a5a0-0000-7000-8000-${String(key).padStart(12, '0')}` }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return [res.status, (await res.json()) as Record<string, unknown>] as const;
};
const reason = 'Reviewed against the guidelines';

describe('the A18 Groups routes', () => {
  test('each route reaches the store with the scopes and the reason; writes announce group.updated', async () => {
    const { app, calls, published } = appWith({});
    const answers = [
      await call(app, 'GET', '/groups?status=active&q=book'),
      await call(app, 'GET', `/groups/${G}`),
      await call(app, 'POST', `/groups/${G}/approve`, { reason }),
      await call(app, 'POST', `/groups/${G}/pause`, { reason }),
      await call(app, 'POST', `/groups/${G}/resume`, { reason }),
      await call(app, 'POST', `/groups/${G}/remove`, { reason }),
      await call(app, 'POST', `/groups/${G}/transfer`, { reason, user_id: U }),
      await call(app, 'POST', `/groups/${G}/request-rename`, {
        reason,
        note_key: 'groups.review.rename',
      }),
      await call(app, 'POST', `/groups/${G}/members/${U}/remove`, { reason }),
    ].map(([status]) => status);
    const scopes = [{ kind: 'country', value: 'NG' }];
    expect({
      answers,
      calls: calls.map(([name, admin, s, r, ...rest]) => [
        name,
        admin === ADMIN,
        JSON.stringify(s) === JSON.stringify(scopes),
        r,
        ...rest.map((x) => (typeof x === 'object' ? 'query' : x)),
      ]),
      frames: published.length,
    }).toEqual({
      answers: [200, 200, 200, 200, 200, 200, 200, 200, 200],
      calls: [
        ['list', true, true, null, 'query'],
        ['detail', true, true, null, G],
        ['act', true, true, reason, G, 'approve'],
        ['act', true, true, reason, G, 'pause'],
        ['act', true, true, reason, G, 'resume'],
        ['act', true, true, reason, G, 'remove'],
        ['transfer', true, true, reason, G, U],
        ['requestRename', true, true, reason, G, 'groups.review.rename'],
        ['removeMember', true, true, reason, G, U],
      ],
      frames: 7,
    });
    expect(published[0]).toEqual([U, 'group.updated', 'paused']);
  });

  test('rule 1 (member-facing): with groups.enabled off every staff write still answers and reaches the store, and no member gets group.updated', async () => {
    const { app, calls, published } = appWith({}, false);
    const answers = [
      await call(app, 'POST', `/groups/${G}/approve`, { reason }),
      await call(app, 'POST', `/groups/${G}/pause`, { reason }),
      await call(app, 'POST', `/groups/${G}/transfer`, { reason, user_id: U }),
      await call(app, 'POST', `/groups/${G}/request-rename`, {
        reason,
        note_key: 'groups.review.rename',
      }),
      await call(app, 'POST', `/groups/${G}/members/${U}/remove`, { reason }),
    ].map(([status]) => status);
    expect({ answers, calls: calls.length, frames: published }).toEqual({
      answers: [200, 200, 200, 200, 200],
      calls: 5,
      frames: [],
    });
  });

  test('P-0746: dismiss-reports reaches the store with the scopes and the reason; the group is unchanged, so no frame; a reason is required', async () => {
    const { app, calls, published } = appWith({});
    const [status] = await call(app, 'POST', `/groups/${G}/dismiss-reports`, { reason });
    const [noReason] = await call(app, 'POST', `/groups/${G}/dismiss-reports`, {});
    expect({
      status,
      noReason,
      calls: calls.map(([name, admin, , r, ...rest]) => [name, admin === ADMIN, r, ...rest]),
      frames: published.length,
    }).toEqual({
      status: 200,
      noReason: 422,
      calls: [['dismissReports', true, reason, G]],
      frames: 0,
    });
  });

  test('a write needs a reason and an Idempotency-Key; problems pass through; a frame failure never fails the write', async () => {
    const { app } = appWith({});
    const noReason = await call(app, 'POST', `/groups/${G}/pause`, {});
    const noKey = await app.request(`/admin/v1/groups/${G}/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    const { ProblemError } = await import('../../platform/errors');
    const refused = appWith({ act: () => Promise.reject(new ProblemError('not_pending')) });
    const [refusedStatus, refusedBody] = await call(refused.app, 'POST', `/groups/${G}/approve`, {
      reason,
    });
    warnings.length = 0;
    const broken = appWith({ audience: () => Promise.reject(new Error('db')) });
    const [brokenStatus] = await call(broken.app, 'POST', `/groups/${G}/resume`, { reason });
    const gone = appWith({ audience: () => Promise.resolve(null) });
    await call(gone.app, 'POST', `/groups/${G}/resume`, { reason });
    expect({
      noReason: noReason[0],
      noKey: noKey.status,
      refused: [refusedStatus, refusedBody.reason],
      broken: [brokenStatus, warnings],
      gone: gone.published.length,
    }).toEqual({
      noReason: 422,
      noKey: 400,
      refused: [409, 'not_pending'],
      broken: [200, ['group frame audience not read']],
      gone: 0,
    });
  });

  test("one guard for every route: groups.moderate, scoped to the admin's countries and cities", () => {
    guardCalls.length = 0;
    appWith(null);
    expect(guardCalls).toEqual([['groups.moderate', { scoped: true }]]);
  });

  test('no service is 503', async () => {
    const { app } = appWith(null);
    expect([
      (await call(app, 'GET', '/groups'))[0],
      (await call(app, 'GET', `/groups/${G}`))[0],
    ]).toEqual([503, 503]);
  });
});

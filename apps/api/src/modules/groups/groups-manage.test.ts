import { describe, expect, test } from 'bun:test';
import { GroupDetailSchema } from '@1minitman/contracts';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import { sampleOf } from '../../surfaces/contract-sample.test-support';
import { createGroupsManage, mountGroupsManageRoutes } from './index';
import type { GroupsManageStore } from './index';

// MOD-12-API-08 (P-0580): the owner and admin routes with a fake store. PATCH needs If-Match and
// answers the new ETag; each refusal is its contract answer; the abuse rules and the icon list
// screen an edit; group.updated goes to the audience with each receiver's own membership (a role
// change to the member alone, a pin only when it changed); the pinned strip; MOD-13's card port;
// the flag; 503 without service.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const G = '0190a5a0-0000-7000-8000-0000000000cc';
const U = '0190a5a0-0000-7000-8000-0000000000dd';
const M = '0190a5a0-0000-7000-8000-0000000000ee';
const AT = '2026-12-15T10:00:00.000123Z';
const warnings: string[] = [];
const logger = {
  debug: () => {},
  info: () => {},
  warn: (message: string) => warnings.push(message),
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
const membership = (role: string) => ({
  status: 'active',
  role,
  muted: false,
  unreadCount: 2,
  lastReadAt: null,
  joinedAt: AT,
  requestedAt: null,
});
// The member's group as the contract shapes it (P-0642).
const DETAIL = { ...sampleOf(GroupDetailSchema), id: G, name: 'Readers', updated_at: AT };
const message = {
  id: M,
  groupId: G,
  senderId: U,
  senderNickname: 'Ada',
  kind: 'text',
  body: 'pinned',
  replyToId: null,
  meetupId: null,
  isPinned: true,
  reactions: [],
  createdAt: AT,
  deletedAt: null,
  sortKey: '1797328800000123',
};

interface Options {
  on?: boolean;
  blocked?: boolean;
  icons?: string[] | null;
}

const appWith = (store: Partial<GroupsManageStore> | null, options: Options = {}) => {
  const published: [string, string, unknown][] = [];
  const updates: unknown[] = [];
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  const full: GroupsManageStore = {
    update: (_o, _g, expected, changes) => {
      updates.push([expected, changes]);
      return Promise.resolve({ ok: true, value: '1797328800000999' });
    },
    remove: () => Promise.resolve({ ok: true, value: true }),
    setRole: () => Promise.resolve({ ok: true, value: null }),
    transfer: () => Promise.resolve({ ok: true, value: null }),
    pin: () => Promise.resolve({ ok: true, value: true }),
    cardOf: () => Promise.resolve(M),
    pinned: () => Promise.resolve({ ok: true, value: [message] }),
    audience: () =>
      Promise.resolve([
        { userId: ME, membership: membership('owner') },
        { userId: U, membership: membership('admin') },
      ]),
    status: () => Promise.resolve('active'),
    ...store,
  };
  const manage = createGroupsManage({
    store: full,
    writer: {
      locale: () => Promise.resolve('en'),
      iconKeys: () => Promise.resolve(options.icons === undefined ? ['book'] : options.icons),
      create: () => Promise.reject(new Error('unused')),
    },
    reads: { detail: () => Promise.resolve(DETAIL) } as never,
    flags: { isOn: () => Promise.resolve(options.on ?? true) },
    abuse: {
      evaluate: () =>
        Promise.resolve({
          blocked: options.blocked ?? false,
          matches: options.blocked ? [{ key: 'contact_details', action: 'block_inline' }] : [],
        }),
    } as never,
    publish: (userId, frame) => {
      published.push([userId, frame.type, (frame.data as { membership: unknown }).membership]);
      return Promise.resolve();
    },
    logger,
  });
  mountGroupsManageRoutes(app, { guards, ...(store === null ? {} : { manage }) });
  return { app, published, updates, manage };
};
const call = async (
  app: ReturnType<typeof appWith>['app'],
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    etag: res.headers.get('etag'),
    body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
  };
};
const ifMatch = { 'if-match': '"1797328800000123"' };

describe('the owner and admin routes', () => {
  test('PATCH: If-Match required, the new ETag answered, the change passed on, group.updated to the audience', async () => {
    const made = appWith({});
    const missing = await call(made.app, 'PATCH', `/groups/${G}`, { name: 'Book club' });
    const done = await call(
      made.app,
      'PATCH',
      `/groups/${G}`,
      { name: 'Book club', rules: ['Be kind'], icon_key: 'book', status: 'paused' },
      ifMatch,
    );
    expect({
      missing: missing.status,
      done: [done.status, done.etag, done.body.name],
      updates: made.updates,
      published: made.published.map(([to, type, m]) => [to, type, (m as { role: string }).role]),
    }).toEqual({
      missing: 428,
      done: [200, '"1797328800000123"', 'Readers'],
      updates: [
        [
          '1797328800000123',
          { name: 'Book club', rules: ['Be kind'], icon_key: 'book', status: 'paused' },
        ],
      ],
      published: [
        [ME, 'group.updated', 'owner'],
        [U, 'group.updated', 'admin'],
      ],
    });
  });

  test('PATCH refused: the abuse rules, an icon not on the list, and each definer refusal', async () => {
    const staffPaused = { status: 'active' };
    const patch = async (store: Partial<GroupsManageStore>, options: Options = {}, body = {}) => {
      const res = await call(
        appWith(store, options).app,
        'PATCH',
        `/groups/${G}`,
        { description: 'x', ...body },
        ifMatch,
      );
      return [
        res.status,
        ...(body === staffPaused ? [res.body.detail] : []),
        res.body.reason,
        (res.body.errors as { code: string }[] | undefined)?.[0]?.code ?? null,
      ];
    };
    const refused = await Promise.all(
      (
        [
          'not found',
          'group role required',
          'stale',
          'illegal state',
          'too many rules',
          'name contact',
        ] as const
      ).map((refusal) => patch({ update: () => Promise.resolve({ ok: false, refusal }) })),
    );
    // 0179: a staff pause is staff's to lift.
    const byStaff = await patch(
      { update: () => Promise.resolve({ ok: false, refusal: 'paused by staff' }) },
      {},
      staffPaused,
    );
    expect({
      abuse: await patch({}, { blocked: true }, { name: 'Call 0801' }),
      ruleAbuse: await patch({}, { blocked: true }, { rules: ['call me'] }),
      icon: await patch({}, { icons: null }, { icon_key: 'book' }),
      refused,
      byStaff,
    }).toEqual({
      abuse: [422, 'validation', 'contact_details'],
      ruleAbuse: [422, 'validation', 'contact_details'],
      icon: [422, 'validation', 'not_allowed'],
      refused: [
        [404, 'not_found', null],
        [403, 'group_role_required', null],
        [412, 'precondition_failed', null],
        [409, 'illegal_state', null],
        [422, 'validation', 'out_of_range'],
        [422, 'validation', 'contact_details'],
      ],
      byStaff: [409, 'Paused by staff.', 'illegal_state', null],
    });
  });

  test('delete, role, transfer, pins and the strip; frames only when something changed', async () => {
    const made = appWith({});
    const deleted = await call(made.app, 'DELETE', `/groups/${G}`);
    const deletedFrames = made.published.length;
    const again = appWith({ remove: () => Promise.resolve({ ok: true, value: false }) });
    const repeat = await call(again.app, 'DELETE', `/groups/${G}`);
    const roled = appWith({});
    const role = await call(roled.app, 'PUT', `/groups/${G}/members/${U}/role`, { role: 'admin' });
    const moved = await call(made.app, 'POST', `/groups/${G}/transfer`, { user_id: U });
    const pins = appWith({});
    const pinned = await call(pins.app, 'PUT', `/groups/${G}/messages/${M}/pin`);
    const unpinned = await call(pins.app, 'DELETE', `/groups/${G}/messages/${M}/pin`);
    const still = appWith({ pin: () => Promise.resolve({ ok: true, value: false }) });
    await call(still.app, 'PUT', `/groups/${G}/messages/${M}/pin`);
    const strip = await call(made.app, 'GET', `/groups/${G}/pinned`);
    expect({
      deleted: [deleted.status, deletedFrames],
      repeat: [repeat.status, again.published.length],
      role: [role.status, role.body.role, roled.published.map(([to]) => to)],
      moved: [moved.status, moved.etag],
      pins: [pinned.status, unpinned.status, pins.published.length, still.published.length],
      strip: [strip.status, (strip.body.items as { id: string }[]).map((i) => i.id)],
    }).toEqual({
      deleted: [204, 2],
      repeat: [204, 0],
      role: [200, 'admin', [U]],
      moved: [200, '"1797328800000123"'],
      pins: [204, 204, 4, 0],
      strip: [200, [M]],
    });
  });

  test('refusals of the other routes; a pin past the limit; a role target out of sight', async () => {
    const answer = async (
      store: Partial<GroupsManageStore>,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const res = await call(appWith(store).app, method, path, body);
      return [res.status, res.body.reason, res.body.detail ?? null];
    };
    expect([
      await answer(
        { remove: () => Promise.resolve({ ok: false, refusal: 'group role required' }) },
        'DELETE',
        `/groups/${G}`,
      ),
      await answer(
        { setRole: () => Promise.resolve({ ok: false, refusal: 'illegal state' }) },
        'PUT',
        `/groups/${G}/members/${U}/role`,
        { role: 'member' },
      ),
      await answer(
        { audience: () => Promise.resolve([]) },
        'PUT',
        `/groups/${G}/members/${U}/role`,
        {
          role: 'member',
        },
      ),
      await answer(
        { transfer: () => Promise.resolve({ ok: false, refusal: 'not found' }) },
        'POST',
        `/groups/${G}/transfer`,
        { user_id: U },
      ),
      await answer(
        { pin: () => Promise.resolve({ ok: false, refusal: 'pin limit' }) },
        'PUT',
        `/groups/${G}/messages/${M}/pin`,
      ),
      await answer(
        { pinned: () => Promise.resolve({ ok: false, refusal: 'group role required' }) },
        'GET',
        `/groups/${G}/pinned`,
      ),
    ]).toEqual([
      [403, 'group_role_required', null],
      [409, 'illegal_state', 'The group or member is not in a state that allows this.'],
      [404, 'not_found', null],
      [404, 'not_found', null],
      [409, 'illegal_state', 'Pin limit reached.'],
      [403, 'group_role_required', null],
    ]);
  });

  // P-1288 (GAP-MOD12-42): MOD-13's cancel unpins the card in its own transaction, then asks for
  // the group.updated fan-out.
  test("announceUpdated: MOD-13's unpin sends group.updated to the audience, each with their own membership", async () => {
    const made = appWith({});
    await made.manage.announceUpdated(ME, G);
    expect(made.published.map(([userId, type]) => [userId, type])).toEqual([
      [ME, 'group.updated'],
      [U, 'group.updated'],
    ]);
  });

  test("MOD-13's card port, the detail's version, and a fan-out that cannot be read never fails the change", async () => {
    const made = appWith({});
    const pinned = await made.manage.setGroupCardPinned(G, {
      meetupId: U,
      pinned: false,
      actorId: ME,
    });
    const none = await appWith({ cardOf: () => Promise.resolve(null) }).manage.setGroupCardPinned(
      G,
      { meetupId: U, pinned: false, actorId: ME },
    );
    const detail = await made.manage.detail(ME, G);
    warnings.length = 0;
    const gone = appWith({ status: () => Promise.resolve(null) });
    await call(gone.app, 'DELETE', `/groups/${G}`);
    const broken = appWith({ audience: () => Promise.reject(new Error('db')) });
    const removed = await call(broken.app, 'DELETE', `/groups/${G}`);
    const down = appWith({});
    const original = down.app;
    expect({
      pinned,
      none,
      version: detail.version,
      gone: gone.published.length,
      removed: removed.status,
      warnings,
      original: !!original,
    }).toEqual({
      pinned: true,
      none: false,
      version: '1797328800000123',
      gone: 0,
      removed: 204,
      warnings: ['group frame audience not read'],
      original: true,
    });
  });

  test('rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422', async () => {
    expect([
      (await call(appWith({}, { on: false }).app, 'GET', `/groups/${G}/pinned`)).status,
      (await call(appWith(null).app, 'DELETE', `/groups/${G}`)).status,
      (await call(appWith({}).app, 'POST', `/groups/${G}/transfer`, { user_id: 'nope' })).status,
    ]).toEqual([404, 503, 422]);
  });
});

import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import type { GroupDetailRow, GroupListFilter, GroupRow } from './application/groups-ports';
import { listModeOf, kilometres } from './domain/groups';
import {
  createGroupsReads,
  GROUPS_PAGE_SIZE,
  groupsCodecs,
  mountGroupsReadRoutes,
  type GroupsReader,
  type GroupsReads,
} from './index';

// MOD-12-API-02 (P-0534): the list and read routes with a fake reader. Rule 1 (the flag), the
// mode chosen by the query, the keyset (a cursor from one mode is refused by another), the owner's
// rename note, and 503 without the service. The SQL is proven in groups-store.integration.test.ts.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const OTHER = '0190a5a0-0000-7000-8000-0000000000bb';
const id = (n: number) => `0190a5a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const row = (n: number, extra: Partial<GroupRow> = {}): GroupRow => ({
  id: id(n),
  ownerId: OTHER,
  name: `Group ${n}`,
  description: null,
  topic: 'other',
  iconKey: null,
  joinRule: 'public',
  postRule: 'premium_plus',
  status: 'active',
  memberCount: 100 - n,
  maxMembers: 500,
  cityId: 1,
  slug: null,
  distanceM: null,
  sortKey: String(100 - n),
  my: null,
  ...extra,
});

const fake = (count: number) => {
  const calls: { filter: GroupListFilter; after: unknown; limit: number }[] = [];
  const reader: GroupsReader = {
    list: (_member, filter, after, limit) => {
      calls.push({ filter, after, limit });
      return Promise.resolve(Array.from({ length: Math.min(count, limit) }, (_, i) => row(i + 1)));
    },
    detail: (_member, groupId) =>
      Promise.resolve(
        groupId === id(404)
          ? null
          : ({
              ...row(1),
              ownerId: groupId === id(1) ? ME : OTHER,
              rules: [{ position: 1, text: 'Be kind' }],
              reviewNoteKey: 'groups.rename.contact',
              renameRequestedAt: '2026-12-15T10:00:00.000000Z',
              createdAt: '2026-12-01T10:00:00.000000Z',
              updatedAt: '2026-12-02T10:00:00.000000Z',
            } satisfies GroupDetailRow),
      ),
  };
  return { reader, calls };
};

const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};
const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

const appWith = (groups: GroupsReads | undefined) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  mountGroupsReadRoutes(app, { guards, ...(groups ? { groups } : {}) });
  return app;
};
const reads = (reader: GroupsReader, on = true) =>
  createGroupsReads({
    reader,
    flags: { isOn: (key) => Promise.resolve(key === 'groups.enabled' && on) },
    codecs: groupsCodecs(),
  });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as never });

describe('the Groups list and read routes', () => {
  test('rule 1: with groups.enabled off both answer 404 feature_disabled and nothing is read', async () => {
    const { reader, calls } = fake(3);
    const app = appWith(reads(reader, false));
    const list = await json(await app.request('/v1/groups'));
    const one = await json(await app.request(`/v1/groups/${id(2)}`));
    expect([
      list.status,
      (list.body as { reason: string }).reason,
      one.status,
      calls.length,
    ]).toEqual([404, 'feature_disabled', 404, 0]);
  });

  test('a page of 20 with a cursor; the next page passes its position; the mode follows the query', async () => {
    const { reader, calls } = fake(50);
    const app = appWith(reads(reader));
    const first = await json(await app.request('/v1/groups?topic=music'));
    const page = first.body as { items: { id: string }[]; next_cursor: string; has_more: boolean };
    expect([first.status, page.items.length, page.has_more, calls[0]?.limit]).toEqual([
      200,
      GROUPS_PAGE_SIZE,
      true,
      GROUPS_PAGE_SIZE + 1,
    ]);
    await app.request(`/v1/groups?topic=music&cursor=${page.next_cursor}`);
    expect(calls[1]).toMatchObject({
      filter: { mode: 'topic', topic: 'music' },
      after: { key: String(100 - GROUPS_PAGE_SIZE), id: id(GROUPS_PAGE_SIZE) },
    });
    // A topic cursor is not a near cursor (422), so a mode change starts from the top.
    const wrong = await app.request(`/v1/groups?near=true&cursor=${page.next_cursor}`);
    expect(wrong.status).toBe(422);
  });

  test('the mode: mine, then near, then a search, then a topic, else browse', () => {
    expect([
      listModeOf({ mine: true, near: true, q: 'x' }),
      listModeOf({ near: true, q: 'x', topic: 'music' }),
      listModeOf({ q: 'x', topic: 'music' }),
      listModeOf({ topic: 'music' }),
      listModeOf({}),
    ]).toEqual(['mine', 'near', 'search', 'topic', 'browse']);
  });

  test('a card: distance in kilometres to one decimal, only in near; the caller membership', async () => {
    const reader: GroupsReader = {
      ...fake(0).reader,
      list: () =>
        Promise.resolve([
          row(1, {
            distanceM: 1249.9,
            sortKey: '1249.9',
            my: {
              status: 'active',
              role: 'member',
              muted: true,
              unreadCount: 3,
              lastReadAt: null,
              joinedAt: '2026-12-01T10:00:00.000000Z',
              requestedAt: null,
            },
          }),
        ]),
    };
    const res = await json(await appWith(reads(reader)).request('/v1/groups?near=true'));
    expect((res.body as { items: unknown[] }).items[0]).toMatchObject({
      distance_km: 1.2,
      my: { status: 'active', muted: true, unread_count: 3 },
    });
    expect([kilometres(0), kilometres(49), kilometres(50), kilometres(12_345)]).toEqual([
      0, 0, 0.1, 12.3,
    ]);
  });

  test('the read: 404 when not readable; the rename note only for the owner', async () => {
    const app = appWith(reads(fake(0).reader));
    const missing = await app.request(`/v1/groups/${id(404)}`);
    const own = (await json(await app.request(`/v1/groups/${id(1)}`))).body as Record<
      string,
      unknown
    >;
    const other = (await json(await app.request(`/v1/groups/${id(2)}`))).body as Record<
      string,
      unknown
    >;
    expect({
      missing: missing.status,
      own: [own.review_note_key, own.rename_requested_at, own.rules],
      other: [other.review_note_key, other.rename_requested_at],
    }).toEqual({
      missing: 404,
      own: [
        'groups.rename.contact',
        '2026-12-15T10:00:00.000000Z',
        [{ position: 1, text: 'Be kind' }],
      ],
      other: [null, null],
    });
  });

  test('without the service both answer 503; a bad id or query is 422', async () => {
    const app = appWith(undefined);
    const served = appWith(reads(fake(0).reader));
    expect([
      (await app.request('/v1/groups')).status,
      (await app.request(`/v1/groups/${id(2)}`)).status,
      (await served.request('/v1/groups/not-a-uuid')).status,
      (await served.request('/v1/groups?near=yes')).status,
      (await served.request('/v1/groups?topic=politics')).status,
    ]).toEqual([503, 503, 422, 422, 422]);
  });
});

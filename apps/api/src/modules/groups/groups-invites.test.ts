import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import { createGroupsInvites, groupsInvitesCodecs, mountGroupsInvitesRoutes } from './index';
import type { GroupsInvitesStore } from './index';

// MOD-12-API-05 (P-0550): the invite and member routes with a fake store. The send answer splits
// invited and skipped ids; accept and decline answer the invite; the lists page with a cursor that
// another list refuses; refusals are their contract answers; the flag; 503 without service.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const G = '0190a5a0-0000-7000-8000-0000000000cc';
const U = '0190a5a0-0000-7000-8000-0000000000dd';
const I = '0190a5a0-0000-7000-8000-0000000000ee';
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
const AT = '2026-12-15T10:00:00.000000Z';
const INVITE = {
  id: I,
  groupId: G,
  groupName: 'Readers',
  inviterId: ME,
  inviteeId: U,
  status: 'pending',
  createdAt: AT,
  respondedAt: null,
  expiresAt: AT,
};
const MEMBERSHIP = {
  status: 'active',
  role: 'member',
  muted: false,
  unreadCount: 0,
  lastReadAt: null,
  joinedAt: AT,
  requestedAt: null,
};
const memberRow = (k: number) => ({
  userId: `0190a5a0-0000-7000-8000-0000000001${String(k).padStart(2, '0')}`,
  nickname: `M${k}`,
  role: 'member',
  status: 'active',
  joinedAt: AT,
  requestedAt: null,
  sortKey: `2|${AT}`,
});

const appWith = (store: Partial<GroupsInvitesStore> | null, on = true) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  const full: GroupsInvitesStore = {
    send: () =>
      Promise.resolve({
        ok: true,
        value: [
          { userId: U, invite: INVITE, reason: null },
          { userId: ME, invite: null, reason: 'not_connected' },
        ],
      }),
    accept: () =>
      Promise.resolve({
        ok: true,
        value: { invite: { ...INVITE, status: 'accepted' }, membership: MEMBERSHIP },
      }),
    decline: () => Promise.resolve({ ok: true, value: { ...INVITE, status: 'declined' } }),
    mine: () => Promise.resolve([INVITE]),
    candidates: () => Promise.resolve([{ userId: U, nickname: 'Ada', sortKey: 'ada' }]),
    members: () => Promise.resolve({ ok: true, value: [memberRow(1)] }),
    ...store,
  };
  mountGroupsInvitesRoutes(app, {
    guards,
    ...(store === null
      ? {}
      : {
          invites: createGroupsInvites({
            store: full,
            flags: { isOn: () => Promise.resolve(on) },
            codecs: groupsInvitesCodecs(),
          }),
        }),
  });
  return app;
};
const call = async (
  app: ReturnType<typeof appWith>,
  method: string,
  path: string,
  body?: unknown,
) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return [res.status, (await res.json()) as Record<string, unknown>] as const;
};

describe('the invite routes', () => {
  test('send answers created and skipped; accept and decline answer the invite; refusals through', async () => {
    const ok = appWith({});
    const [sendStatus, sent] = await call(ok, 'POST', `/groups/${G}/invites`, {
      invitee_ids: [U, ME],
    });
    const [acceptStatus, accepted] = await call(ok, 'POST', `/group-invites/${I}/accept`);
    const [declineStatus, declined] = await call(ok, 'POST', `/group-invites/${I}/decline`);
    const refused = await Promise.all(
      (
        [
          ['accept', 'badge required'],
          ['accept', 'group full'],
          ['accept', 'not pending'],
          ['accept', 'banned'],
          ['accept', 'group paused'],
          ['decline', 'not found'],
        ] as const
      ).map(async ([act, refusal]) => {
        const [status, body] = await call(
          appWith({ [act]: () => Promise.resolve({ ok: false, refusal }) }),
          'POST',
          `/group-invites/${I}/${act}`,
        );
        return [status, body.reason, body.upsell ?? null];
      }),
    );
    const [sendRefusedStatus, sendRefused] = await call(
      appWith({ send: () => Promise.resolve({ ok: false, refusal: 'group role required' }) }),
      'POST',
      `/groups/${G}/invites`,
      { invitee_ids: [U] },
    );
    expect({
      sendStatus,
      created: (sent.created as { id: string; group_name: string }[]).map((c) => c.group_name),
      skipped: sent.skipped,
      acceptStatus,
      accepted: [
        (accepted.invite as { status: string }).status,
        (accepted.membership as { status: string }).status,
      ],
      declineStatus,
      declined: [(declined.invite as { status: string }).status, declined.membership],
      refused,
      sendRefused: [sendRefusedStatus, sendRefused.reason],
    }).toEqual({
      sendStatus: 200,
      created: ['Readers'],
      skipped: [{ user_id: ME, reason: 'not_connected' }],
      acceptStatus: 200,
      accepted: ['accepted', 'active'],
      declineStatus: 200,
      declined: ['declined', null],
      refused: [
        [403, 'entitlement', 'B0'],
        [409, 'group_full', null],
        [409, 'not_pending', null],
        [403, 'group_banned', null],
        [409, 'group_paused', null],
        [404, 'not_found', null],
      ],
      sendRefused: [403, 'group_role_required'],
    });
  });

  test('the lists page: a next cursor past a full page, accepted by the same list and refused by another', async () => {
    const page = Array.from({ length: 21 }, (_, k) => memberRow(k));
    const app = appWith({ members: () => Promise.resolve({ ok: true, value: page }) });
    const [, first] = await call(app, 'GET', `/groups/${G}/members`);
    const cursor = first.next_cursor as string;
    const [nextStatus] = await call(app, 'GET', `/groups/${G}/members?cursor=${cursor}`);
    const [otherStatus, other] = await call(
      app,
      'GET',
      `/groups/${G}/members?status=pending_approval&cursor=${cursor}`,
    );
    const forged = groupsInvitesCodecs().members.encode({ key: 'x', id: U, toward: 'next' });
    const [forgedStatus] = await call(app, 'GET', `/groups/${G}/members?cursor=${forged}`);
    const [mineStatus, mine] = await call(app, 'GET', '/me/group-invites');
    // P-0561 finding: the invite list's cursor is a timestamp key (microseconds), and pages.
    const invites = Array.from({ length: 21 }, (_, k) => ({
      ...INVITE,
      id: `0190a5a0-0000-7000-8000-0000000003${String(k).padStart(2, '0')}`,
      createdAt: `2026-12-15T10:00:${String(59 - k).padStart(2, '0')}.000123Z`,
    }));
    const seen: unknown[] = [];
    const paging = appWith({
      mine: (_member, after) => {
        seen.push(after);
        return Promise.resolve(invites);
      },
    });
    const [, minePage] = await call(paging, 'GET', '/me/group-invites');
    const [mineNextStatus] = await call(
      paging,
      'GET',
      `/me/group-invites?cursor=${minePage.next_cursor as string}`,
    );
    const [candStatus, cand] = await call(app, 'GET', '/groups/invite-candidates?q=ad');
    const [refusedStatus, refused] = await call(
      appWith({ members: () => Promise.resolve({ ok: false, refusal: 'group role required' }) }),
      'GET',
      `/groups/${G}/members`,
    );
    expect({
      first: [(first.items as unknown[]).length, first.has_more],
      nextStatus,
      other: [otherStatus, other.reason],
      forgedStatus,
      mine: [mineStatus, (mine.items as { id: string }[]).map((i) => i.id), mine.next_cursor],
      minePaging: [minePage.has_more, mineNextStatus, seen],
      cand: [candStatus, cand.items],
      refused: [refusedStatus, refused.reason],
    }).toEqual({
      first: [20, true],
      nextStatus: 200,
      other: [422, 'validation'],
      forgedStatus: 422,
      mine: [200, [I], null],
      // 10:00:40.000123 UTC on 15 Dec 2026, in microseconds since the epoch.
      minePaging: [
        true,
        200,
        [undefined, { key: '1797328840000123', id: '0190a5a0-0000-7000-8000-000000000319' }],
      ],
      cand: [200, [{ user_id: U, nickname: 'Ada', photo_url: null }]],
      refused: [403, 'group_role_required'],
    });
  });

  test('rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422', async () => {
    expect([
      (await call(appWith({}, false), 'GET', '/me/group-invites'))[0],
      (await call(appWith(null), 'GET', '/groups/invite-candidates'))[0],
      (await call(appWith({}), 'POST', '/group-invites/not-a-uuid/accept'))[0],
      (await call(appWith({}), 'POST', `/groups/${G}/invites`, { invitee_ids: [] }))[0],
    ]).toEqual([404, 503, 422, 422]);
  });
});

import { describe, expect, test } from 'bun:test';
import { GroupMessageReactionDataSchema } from '@1minitman/contracts';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import { createGroupsMessages, groupMessagesCodec, mountGroupsMessagesRoutes } from './index';
import type { GroupsMessagesStore } from './index';

// MOD-12-API-06 (P-0561): the group message routes with a fake store. The send runs the post
// rule, rule 10's entitlement, the rate limit and the abuse rules before the definer, and announces
// a new message to the audience unless it is a replay; refusals are their contract answers; the
// list pages by (created_at, id); delete announces once; reactions and the read position; the flag;
// 503 without service.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const G = '0190a5a0-0000-7000-8000-0000000000cc';
const U = '0190a5a0-0000-7000-8000-0000000000dd';
const M = '0190a5a0-0000-7000-8000-0000000000ee';
const C = '0190a5a0-0000-7000-8000-0000000000ff';
const AT = '2026-12-15T10:00:00.000000Z';
const warnings: string[] = [];
/** Every line any level writes, with its fields (rule 24). */
const lines: string[] = [];
const line =
  (level: string) =>
  (message: string, fields?: unknown): void => {
    lines.push(JSON.stringify([level, message, fields ?? null]));
    if (level === 'warn') warnings.push(message);
  };
const logger = {
  debug: line('debug'),
  info: line('info'),
  warn: line('warn'),
  error: line('error'),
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
const row = (k: number, extra: Record<string, unknown> = {}) => ({
  id: k === 0 ? M : `0190a5a0-0000-7000-8000-0000000002${String(k).padStart(2, '0')}`,
  groupId: G,
  senderId: U,
  senderNickname: 'Ada',
  kind: 'text',
  body: 'hello',
  replyToId: null,
  meetupId: null,
  isPinned: false,
  reactions: [{ emoji: '👍', count: 1, mine: true }],
  createdAt: AT,
  deletedAt: null,
  sortKey: String(1765792800000000 - k),
  ...extra,
});
const MEMBERSHIP = {
  status: 'active',
  role: 'member',
  muted: false,
  unreadCount: 0,
  lastReadAt: AT,
  joinedAt: AT,
  requestedAt: null,
};

interface Options {
  on?: boolean;
  entitled?: boolean;
  limit?: 'allowed' | 'limited' | 'refuse' | 'degraded';
  abuse?: 'clean' | 'blocked' | 'warned';
  publishFails?: boolean;
  /** A member for whom `groups.enabled` is off (rule 1 per recipient); the caller stays on. */
  offFor?: string;
}

const appWith = (store: Partial<GroupsMessagesStore> | null, options: Options = {}) => {
  const published: [string, string][] = [];
  const frames: [string, Record<string, unknown>][] = [];
  const sentWith: unknown[] = [];
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  const full: GroupsMessagesStore = {
    context: () => Promise.resolve({ postRule: 'premium_plus', role: 'member' }),
    send: (_member, _group, input) => {
      sentWith.push(input);
      return Promise.resolve({
        ok: true,
        value: { messageId: M, createdAt: AT, replayed: false },
      });
    },
    message: () => Promise.resolve(row(0)),
    list: () => Promise.resolve({ ok: true, value: [row(1)] }),
    remove: () => Promise.resolve({ ok: true, value: { deleted: true, deletedAt: AT } }),
    read: () => Promise.resolve({ ok: true, value: MEMBERSHIP }),
    react: () => Promise.resolve({ ok: true, value: [{ emoji: '👍', count: 2, mine: true }] }),
    unreact: () => Promise.resolve({ ok: true, value: [] }),
    audience: () => Promise.resolve([ME, U]),
    reactionFrames: () => Promise.resolve([]),
    postSystem: () =>
      Promise.resolve({ ok: true, value: { messageId: M, createdAt: AT, replayed: false } }),
    ...store,
  };
  const limit = options.limit ?? 'allowed';
  const abuse = options.abuse ?? 'clean';
  mountGroupsMessagesRoutes(app, {
    guards,
    ...(store === null
      ? {}
      : {
          messages: createGroupsMessages({
            store: full,
            flags: {
              isOn: (_flag: string, context?: { userId?: string }) =>
                Promise.resolve(
                  context?.userId !== undefined && context.userId === options.offFor
                    ? false
                    : (options.on ?? true),
                ),
            },
            entitlements: {
              resolve: () =>
                Promise.resolve({
                  entitlements: { 'groups.post': options.entitled ?? true },
                }),
            } as never,
            abuse: {
              evaluate: () =>
                Promise.resolve({
                  blocked: abuse === 'blocked',
                  matches:
                    abuse === 'warned'
                      ? [{ action: 'warn_receiver', key: 'money', ruleId: 'r1' }]
                      : abuse === 'blocked'
                        ? [{ action: 'block_inline', key: 'threat', ruleId: 'r2' }]
                        : [],
                }),
            } as never,
            limit: () =>
              Promise.resolve(
                limit === 'limited'
                  ? { outcome: 'limited' as const, retryAfterSeconds: 9 }
                  : limit === 'refuse'
                    ? { outcome: 'unavailable' as const, refuse: true }
                    : limit === 'degraded'
                      ? { outcome: 'unavailable' as const, refuse: false }
                      : { outcome: 'allowed' as const },
              ),
            publish: (userId, frame) => {
              if (options.publishFails) return Promise.reject(new Error('down'));
              published.push([userId, frame.type]);
              frames.push([userId, frame.data]);
              return Promise.resolve();
            },
            codec: groupMessagesCodec(),
            logger,
          }),
        }),
  });
  return { app, published, frames, sentWith };
};
const call = async (
  app: ReturnType<typeof appWith>['app'],
  method: string,
  path: string,
  body?: unknown,
) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, (text ? JSON.parse(text) : null) as Record<string, unknown>] as const;
};
const post = { client_msg_id: C, body: 'hello' };
const send = (store: Partial<GroupsMessagesStore> | null, options: Options = {}) => {
  const made = appWith(store, options);
  return call(made.app, 'POST', `/groups/${G}/messages`, post).then(
    ([status, body]) => [status, body.reason ?? null, body.upsell ?? null] as const,
  );
};

describe('the group message routes', () => {
  test('a post: stored, announced to the audience, flagged when warned; a replay is not announced', async () => {
    const fresh = appWith({}, { abuse: 'warned' });
    const [status, body] = await call(fresh.app, 'POST', `/groups/${G}/messages`, post);
    const replay = appWith({
      send: () =>
        Promise.resolve({ ok: true, value: { messageId: M, createdAt: AT, replayed: true } }),
    });
    const [replayStatus, replayed] = await call(replay.app, 'POST', `/groups/${G}/messages`, post);
    const manager = appWith({
      context: () => Promise.resolve({ postRule: 'admins', role: 'admin' }),
    });
    const [managerStatus] = await call(manager.app, 'POST', `/groups/${G}/messages`, post);
    // No active membership the caller can see: the definer answers.
    const outsider = appWith(
      {
        context: () => Promise.resolve(null),
        send: () => Promise.resolve({ ok: false, refusal: 'group role required' }),
      },
      { limit: 'limited' },
    );
    const [outsiderStatus, outsiderBody] = await call(
      outsider.app,
      'POST',
      `/groups/${G}/messages`,
      post,
    );
    expect({
      status,
      message: [
        (body.message as { id: string }).id,
        (body.message as { body: string }).body,
        (body.message as { sender_photo_url: null }).sender_photo_url,
        body.replayed,
      ],
      flags: (fresh.sentWith[0] as { safetyFlags: string[] }).safetyFlags,
      published: fresh.published,
      replay: [replayStatus, replayed.replayed, replay.published],
      managerStatus,
      outsider: [outsiderStatus, outsiderBody.reason],
    }).toEqual({
      status: 201,
      message: [M, 'hello', null, false],
      flags: ['money'],
      published: [
        [ME, 'group.message.new'],
        [U, 'group.message.new'],
      ],
      replay: [201, true, []],
      managerStatus: 201,
      outsider: [403, 'group_role_required'],
    });
  });

  test('P-1031 (TRX-807): a warned post answers no safety_flags or safety_verdict (filter internals stay staff-side)', async () => {
    const fresh = appWith({}, { abuse: 'warned' });
    const [status, body] = await call(fresh.app, 'POST', `/groups/${G}/messages`, post);
    expect(status).toBe(201);
    expect((fresh.sentWith[0] as { safetyFlags: string[] }).safetyFlags).toEqual(['money']);
    expect(Object.keys(body.message as object)).not.toContain('safety_flags');
    expect(Object.keys(body.message as object)).not.toContain('safety_verdict');
  });

  test('rules 10 and 12: a post refused: the post rule and the entitlement (rule 10), the limits, the abuse rules (rule 12) and each definer refusal', async () => {
    const refusals = await Promise.all(
      (
        [
          'not found',
          'group role required',
          'client id reused',
          'group paused',
          'restricted',
          'body length',
        ] as const
      ).map((refusal) => send({ send: () => Promise.resolve({ ok: false, refusal }) })),
    );
    expect({
      plainInAdminsOnly: await send({
        context: () => Promise.resolve({ postRule: 'admins', role: 'member' }),
      }),
      notEntitled: await send({}, { entitled: false }),
      limited: await send({}, { limit: 'limited' }),
      limiterDown: await send({}, { limit: 'refuse' }),
      limiterDegraded: await send({}, { limit: 'degraded' }),
      blocked: await send({}, { abuse: 'blocked' }),
      gone: await send({ message: () => Promise.resolve(null) }),
      refusals,
    }).toEqual({
      plainInAdminsOnly: [403, 'group_role_required', null],
      notEntitled: [403, 'entitlement', 'D15'],
      limited: [429, 'rate_limited', null],
      limiterDown: [503, 'dependency_unavailable', null],
      limiterDegraded: [201, null, null],
      blocked: [422, 'safety_filter', null],
      gone: [404, 'not_found', null],
      refusals: [
        [404, 'not_found', null],
        [403, 'group_role_required', null],
        [422, 'validation', null],
        [409, 'group_paused', null],
        [403, 'restricted', null],
        [422, 'validation', null],
      ],
    });
  });

  test('DEC-031 (GAP-MOD12-12, P-1304): posting needs groups.post in every group; an owner or admin whose plan lapsed is refused in an admins-only group, before the definer', async () => {
    const as = async (postRule: 'admins' | 'premium_plus', role: string, entitled: boolean) => {
      const made = appWith({ context: () => Promise.resolve({ postRule, role }) }, { entitled });
      const [status, body] = await call(made.app, 'POST', `/groups/${G}/messages`, post);
      return [status, body.reason ?? null, body.upsell ?? null, made.sentWith.length] as const;
    };
    expect({
      lapsedOwnerAdminsOnly: await as('admins', 'owner', false),
      lapsedAdminAdminsOnly: await as('admins', 'admin', false),
      lapsedMemberAdminsOnly: await as('admins', 'member', false),
      entitledOwnerAdminsOnly: await as('admins', 'owner', true),
      entitledAdminAdminsOnly: await as('admins', 'admin', true),
      entitledMemberAdminsOnly: await as('admins', 'member', true),
      lapsedOwnerEveryone: await as('premium_plus', 'owner', false),
      lapsedAdminEveryone: await as('premium_plus', 'admin', false),
      lapsedMemberEveryone: await as('premium_plus', 'member', false),
      entitledOwnerEveryone: await as('premium_plus', 'owner', true),
      entitledMemberEveryone: await as('premium_plus', 'member', true),
    }).toEqual({
      lapsedOwnerAdminsOnly: [403, 'entitlement', 'D15', 0],
      lapsedAdminAdminsOnly: [403, 'entitlement', 'D15', 0],
      lapsedMemberAdminsOnly: [403, 'group_role_required', null, 0],
      entitledOwnerAdminsOnly: [201, null, null, 1],
      entitledAdminAdminsOnly: [201, null, null, 1],
      entitledMemberAdminsOnly: [403, 'group_role_required', null, 0],
      lapsedOwnerEveryone: [403, 'entitlement', 'D15', 0],
      lapsedAdminEveryone: [403, 'entitlement', 'D15', 0],
      lapsedMemberEveryone: [403, 'entitlement', 'D15', 0],
      entitledOwnerEveryone: [201, null, null, 1],
      entitledMemberEveryone: [201, null, null, 1],
    });
  });

  test('rule 12: a body the abuse evaluator blocks is 422 safety_filter and never reaches the store; one over the limit is refused by the definer', async () => {
    const blocked = appWith({}, { abuse: 'blocked' });
    const [status, body] = await call(blocked.app, 'POST', `/groups/${G}/messages`, post);
    expect({
      status,
      reason: body.reason,
      stored: blocked.sentWith,
      frames: blocked.published,
    }).toEqual({ status: 422, reason: 'safety_filter', stored: [], frames: [] });
    const long = appWith({ send: () => Promise.resolve({ ok: false, refusal: 'body length' }) });
    expect((await call(long.app, 'POST', `/groups/${G}/messages`, post))[0]).toBe(422);
    expect(long.published).toEqual([]);
  });

  test('rule 24: no message body reaches a log, on a post, a refusal or a store failure', async () => {
    const SECRET = 'meet me at 14 Marina Road, ask for Ada';
    const secret = { client_msg_id: C, body: SECRET };
    lines.length = 0;
    const ok = appWith({}, { abuse: 'warned' });
    expect((await call(ok.app, 'POST', `/groups/${G}/messages`, secret))[0]).toBe(201);
    const refused = appWith({}, { abuse: 'blocked' });
    expect((await call(refused.app, 'POST', `/groups/${G}/messages`, secret))[0]).toBe(422);
    const broken = appWith({
      send: () =>
        // A failed query names its parameters, the body among them.
        Promise.reject(
          Object.assign(new Error(`Failed query: select send_group_message params: ${SECRET}`), {
            cause: { code: '40001' },
          }),
        ),
    });
    expect((await call(broken.app, 'POST', `/groups/${G}/messages`, secret))[0]).toBe(500);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  test('a frame that cannot be published, or an audience that cannot be read, never fails the post', async () => {
    warnings.length = 0;
    const [down] = await send({}, { publishFails: true });
    const [noAudience] = await send({ audience: () => Promise.reject(new Error('db')) });
    expect([down, noAudience, warnings]).toEqual([
      201,
      201,
      ['group frame not published', 'group frame not published', 'group frame audience not read'],
    ]);
  });

  test('the list pages by (created_at, id): a next cursor past a full page, refused by another list', async () => {
    const page = Array.from({ length: 21 }, (_, k) => row(k + 1));
    const { app } = appWith({ list: () => Promise.resolve({ ok: true, value: page }) });
    const [, first] = await call(app, 'GET', `/groups/${G}/messages`);
    const cursor = first.next_cursor as string;
    const [nextStatus] = await call(app, 'GET', `/groups/${G}/messages?cursor=${cursor}`);
    const forged = groupMessagesCodec().encode({ key: 'x', id: U, toward: 'next' });
    const [forgedStatus] = await call(app, 'GET', `/groups/${G}/messages?cursor=${forged}`);
    const deleted = appWith({
      list: () => Promise.resolve({ ok: true, value: [row(1, { deletedAt: AT })] }),
    });
    const [, gone] = await call(deleted.app, 'GET', `/groups/${G}/messages`);
    const [refusedStatus, refused] = await call(
      appWith({ list: () => Promise.resolve({ ok: false, refusal: 'group role required' }) }).app,
      'GET',
      `/groups/${G}/messages`,
    );
    expect({
      first: [(first.items as unknown[]).length, first.has_more],
      nextStatus,
      forgedStatus,
      gone: (gone.items as { body: unknown; reactions: unknown }[]).map((i) => [
        i.body,
        i.reactions,
      ]),
      refused: [refusedStatus, refused.reason],
    }).toEqual({
      first: [20, true],
      nextStatus: 200,
      forgedStatus: 422,
      gone: [[null, []]],
      refused: [403, 'group_role_required'],
    });
  });

  test('delete answers 204 and announces once; reactions; the read position', async () => {
    const deleting = appWith({});
    const [deleteStatus] = await call(deleting.app, 'DELETE', `/groups/${G}/messages/${M}`);
    const again = appWith({
      remove: () => Promise.resolve({ ok: true, value: { deleted: false, deletedAt: AT } }),
    });
    const [againStatus] = await call(again.app, 'DELETE', `/groups/${G}/messages/${M}`);
    const { app } = appWith({});
    const [reactStatus, reacted] = await call(app, 'PUT', `/groups/${G}/messages/${M}/reaction`, {
      emoji: '👍',
    });
    const [unreactStatus] = await call(app, 'DELETE', `/groups/${G}/messages/${M}/reaction`);
    const [readStatus, read] = await call(app, 'POST', `/groups/${G}/read`, {
      last_read_message_id: M,
    });
    const refused = async (
      store: Partial<GroupsMessagesStore>,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const [status, answer] = await call(appWith(store).app, method, path, body);
      return [status, answer.reason, answer.detail ?? null];
    };
    expect({
      deleted: [deleteStatus, deleting.published],
      again: [againStatus, again.published],
      reacted: [reactStatus, reacted],
      unreactStatus,
      read: [readStatus, read.unread_count, read.last_read_at],
      refusals: [
        await refused(
          { remove: () => Promise.resolve({ ok: false, refusal: 'group role required' }) },
          'DELETE',
          `/groups/${G}/messages/${M}`,
        ),
        await refused(
          { react: () => Promise.resolve({ ok: false, refusal: 'reactions unavailable' }) },
          'PUT',
          `/groups/${G}/messages/${M}/reaction`,
          { emoji: '👍' },
        ),
        await refused(
          { react: () => Promise.resolve({ ok: false, refusal: 'emoji not allowed' }) },
          'PUT',
          `/groups/${G}/messages/${M}/reaction`,
          { emoji: 'x' },
        ),
        await refused(
          { unreact: () => Promise.resolve({ ok: false, refusal: 'not found' }) },
          'DELETE',
          `/groups/${G}/messages/${M}/reaction`,
        ),
        await refused(
          { read: () => Promise.resolve({ ok: false, refusal: 'message not in group' }) },
          'POST',
          `/groups/${G}/read`,
          { last_read_message_id: M },
        ),
      ],
    }).toEqual({
      deleted: [
        204,
        [
          [ME, 'group.message.deleted'],
          [U, 'group.message.deleted'],
        ],
      ],
      again: [204, []],
      reacted: [200, { message_id: M, reactions: [{ emoji: '👍', count: 2, mine: true }] }],
      unreactStatus: 204,
      read: [200, 0, AT],
      refusals: [
        [403, 'group_role_required', null],
        [409, 'illegal_state', 'Reactions are not configured.'],
        [422, 'validation', null],
        [404, 'not_found', null],
        [422, 'validation', null],
      ],
    });
  });

  test('rule 20 and GAP-MOD12-41 (P-0834): a reaction set or removed sends each recipient its own counts as group.message.reaction; none to a recipient with groups.enabled off; a frame failure never fails the reaction', async () => {
    const W = '0190a5a0-0000-7000-8000-0000000000ff';
    const reactionFrames = () =>
      Promise.resolve([
        { recipient: U, reactions: [{ emoji: '👍', count: 2 }] },
        { recipient: W, reactions: [{ emoji: '👍', count: 1 }] },
      ]);
    const on = appWith({ reactionFrames });
    await call(on.app, 'PUT', `/groups/${G}/messages/${M}/reaction`, { emoji: '👍' });
    await call(on.app, 'DELETE', `/groups/${G}/messages/${M}/reaction`);
    const frame = (userId: string, count: number): [string, Record<string, unknown>] => [
      userId,
      { group_id: G, message_id: M, reactions: [{ emoji: '👍', count }] },
    ];
    expect(on.frames).toEqual([frame(U, 2), frame(W, 1), frame(U, 2), frame(W, 1)]);
    for (const [, data] of on.frames) {
      expect(GroupMessageReactionDataSchema.safeParse(data).success).toBe(true);
    }
    expect(on.published.every(([, type]) => type === 'group.message.reaction')).toBe(true);
    // Rule 1, member-facing: W has the flag off, so only U is told.
    const off = appWith({ reactionFrames }, { offFor: W });
    await call(off.app, 'PUT', `/groups/${G}/messages/${M}/reaction`, { emoji: '👍' });
    expect(off.frames.map(([userId]) => userId)).toEqual([U]);
    // A failed publish, or frames that cannot be read, still answer the reaction.
    const down = appWith({ reactionFrames }, { publishFails: true });
    const [downStatus] = await call(down.app, 'PUT', `/groups/${G}/messages/${M}/reaction`, {
      emoji: '👍',
    });
    const unread = appWith({ reactionFrames: () => Promise.reject(new Error('db')) });
    const [unreadStatus] = await call(unread.app, 'DELETE', `/groups/${G}/messages/${M}/reaction`);
    expect([downStatus, unreadStatus, unread.frames]).toEqual([200, 204, []]);
  });

  test('rule 1, member-facing (P-0834): a post and a delete reach only the audience members with groups.enabled on; one with it off gets no group.message.new or .deleted frame', async () => {
    const both = appWith({ audience: () => Promise.resolve([ME, U]) });
    await call(both.app, 'POST', `/groups/${G}/messages`, post);
    await call(both.app, 'DELETE', `/groups/${G}/messages/${M}`);
    expect(both.published).toEqual([
      [ME, 'group.message.new'],
      [U, 'group.message.new'],
      [ME, 'group.message.deleted'],
      [U, 'group.message.deleted'],
    ]);
    const uOff = appWith({ audience: () => Promise.resolve([ME, U]) }, { offFor: U });
    await call(uOff.app, 'POST', `/groups/${G}/messages`, post);
    await call(uOff.app, 'DELETE', `/groups/${G}/messages/${M}`);
    expect(uOff.published).toEqual([
      [ME, 'group.message.new'],
      [ME, 'group.message.deleted'],
    ]);
  });

  test('rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422', async () => {
    expect([
      (await call(appWith({}, { on: false }).app, 'GET', `/groups/${G}/messages`))[0],
      (await call(appWith(null).app, 'POST', `/groups/${G}/read`, { last_read_message_id: M }))[0],
      (await call(appWith({}).app, 'DELETE', `/groups/not-a-uuid/messages/${M}`))[0],
      (await call(appWith({}).app, 'POST', `/groups/${G}/messages`, { client_msg_id: C }))[0],
    ]).toEqual([404, 503, 422, 422]);
  });
});

import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import { createPolicyStore, staticPolicySource } from '../../platform/rate-limit';
import { createMemoryRateLimiter } from '../../platform/rate-limit/rate-limiter';
import {
  createConversationActions,
  mountActionsRoutes,
  type ActionsStore,
  type ChatReader,
  type ConversationActions,
  type ReactionTarget,
  type ReadContext,
} from './index';

// Read marking, settings, reactions and delete (MOD-08-API-07, P-0451; rules 12 and 20; TRX-262):
// the service against fakes (who is told what, each refusal) and the routes.

const ME = '0190a8a4-0000-7000-8000-000000000601';
const ADA = '0190a8a4-0000-7000-8000-000000000602';
const CONV = '0190a8a4-0000-7000-8000-000000000603';
const MSG = '0190a8a4-0000-7000-8000-000000000604';
const T = '2026-12-12T10:00:00.000000Z';

type Call = [string, ...unknown[]];

const target = (over: Partial<ReactionTarget> = {}): ReactionTarget => ({
  messageId: MSG,
  conversationId: CONV,
  createdAt: T,
  otherUserId: ADA,
  writable: true,
  ...over,
});

const harness = (
  over: Partial<ActionsStore> & {
    context?: ReadContext | null;
    gold?: boolean;
    publish?: () => Promise<unknown>;
    reactionSet?: unknown;
  } = {},
) => {
  const calls: Call[] = [];
  const lines: string[] = [];
  const record = (...args: unknown[]) => lines.push(JSON.stringify(args));
  const logger = {
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: () => logger,
  } as unknown as Logger;
  const store: ActionsStore = {
    readContext: () =>
      Promise.resolve(
        over.context === undefined
          ? { otherUserId: ADA, state: 'open', readerSendsReceipts: true, blocked: false }
          : over.context,
      ),
    markRead: () =>
      Promise.resolve({ ok: true, moved: true, lastReadMessageId: MSG, lastReadAt: new Date(T) }),
    patchSettings: (_m, _c, patch) => {
      calls.push(['patch', patch]);
      return Promise.resolve(true);
    },
    reactionTarget: () => Promise.resolve(target()),
    setReaction: (_m, _t, emoji) =>
      Promise.resolve({ messageId: MSG, userId: ME, emoji, createdAt: T, replayed: false }),
    removeReaction: () => Promise.resolve(true),
    deleteMessage: () =>
      Promise.resolve({ ok: true, deleted: true, conversationId: CONV, deletedAt: new Date(T) }),
    otherMember: () => Promise.resolve(ADA),
    ...over,
  };
  const reader = {
    participant: () =>
      Promise.resolve({
        conversationId: CONV,
        state: 'open',
        muted: true,
        archived: false,
        sendReadReceipts: null,
        readOnlyReason: null,
        unreadCount: 0,
        lastReadMessageId: null,
      }),
  } as unknown as ChatReader;
  const entitlements: EntitlementResolver = {
    resolve: (userId) => {
      calls.push(['entitlements', userId]);
      return Promise.resolve({
        entitlements: { 'chat.read_receipts': over.gold ?? true },
      } as never);
    },
  };
  const actions = createConversationActions({
    store,
    reader,
    entitlements,
    publish: (userId, frame) => {
      calls.push(['publish', userId, frame.type, frame.data]);
      return over.publish ? over.publish() : Promise.resolve();
    },
    logger,
    reactionSet: () => Promise.resolve(over.reactionSet ?? null),
  });
  return { actions, calls, lines };
};

const published = (calls: Call[]) => calls.filter((c) => c[0] === 'publish');

const problemOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error as ProblemError;
  }
};

describe('read marking (rule 12)', () => {
  test('moved, receipts on, open, not blocked, the other member Gold: read.updated to them only', async () => {
    const { actions, calls } = harness();
    await actions.read(ME, CONV, MSG);
    expect(published(calls)).toEqual([
      [
        'publish',
        ADA,
        'read.updated',
        {
          conversation_id: CONV,
          user_id: ME,
          last_read_message_id: MSG,
          last_read_at: new Date(T).toISOString(),
        },
      ],
    ]);
    expect(calls.find((c) => c[0] === 'entitlements')).toEqual(['entitlements', ADA]);
  });

  test('rule 12: each condition alone stops the frame: not moved, receipts off, a request, a block, not Gold', async () => {
    const cases = [
      harness({
        markRead: () =>
          Promise.resolve({
            ok: true,
            moved: false,
            lastReadMessageId: MSG,
            lastReadAt: new Date(T),
          }),
      }),
      harness({
        context: { otherUserId: ADA, state: 'open', readerSendsReceipts: false, blocked: false },
      }),
      harness({
        context: { otherUserId: ADA, state: 'request', readerSendsReceipts: true, blocked: false },
      }),
      harness({
        context: { otherUserId: ADA, state: 'open', readerSendsReceipts: true, blocked: true },
      }),
      harness({ gold: false }),
    ];
    for (const { actions, calls } of cases) {
      await actions.read(ME, CONV, MSG);
      expect(published(calls)).toEqual([]);
    }
  });

  test('not in the conversation is 404; a message of another conversation is 422', async () => {
    expect(
      (await problemOf(() => harness({ context: null }).actions.read(ME, CONV, MSG)))?.code,
    ).toBe('not_found');
    const gone = harness({
      markRead: () => Promise.resolve({ ok: false, refusal: 'not_participant' }),
    });
    expect((await problemOf(() => gone.actions.read(ME, CONV, MSG)))?.code).toBe('not_found');
    const foreign = harness({
      markRead: () => Promise.resolve({ ok: false, refusal: 'message_not_in_conversation' }),
    });
    const problem = await problemOf(() => foreign.actions.read(ME, CONV, MSG));
    expect(problem?.code).toBe('validation');
  });
});

describe('settings, reactions and delete', () => {
  test('a patch writes the member’s own row and answers the state; no row is 404', async () => {
    const { actions, calls } = harness();
    const state = await actions.patch(ME, CONV, { muted: true, archived: false });
    expect(state).toMatchObject({ conversation_id: CONV, muted: true, archived: false });
    expect(calls).toContainEqual(['patch', { muted: true, archived: false }]);
    const none = harness({ patchSettings: () => Promise.resolve(false) });
    expect((await problemOf(() => none.actions.patch(ME, CONV, { muted: true })))?.code).toBe(
      'not_found',
    );
    const noState = createConversationActions({
      store: { ...({} as ActionsStore), patchSettings: () => Promise.resolve(true) },
      reader: { participant: () => Promise.resolve(null) } as unknown as ChatReader,
      entitlements: { resolve: () => Promise.resolve(null) },
      publish: () => Promise.resolve(),
      logger: createLogger('error'),
      reactionSet: () => Promise.resolve(null),
    });
    expect((await problemOf(() => noState.patch(ME, CONV, { archived: true })))?.code).toBe(
      'not_found',
    );
  });

  test('a reaction: written, told to both; not writable or unreadable is 404, nothing told', async () => {
    const { actions, calls } = harness();
    expect(await actions.setReaction(ME, MSG, '🔥')).toEqual({
      message_id: MSG,
      user_id: ME,
      emoji: '🔥',
      created_at: T,
    });
    expect(published(calls).map((c) => [c[1], c[2], (c[3] as { emoji: string }).emoji])).toEqual([
      [ADA, 'message.reaction', '🔥'],
      [ME, 'message.reaction', '🔥'],
    ]);
    for (const found of [null, target({ writable: false })]) {
      const refused = harness({ reactionTarget: () => Promise.resolve(found) });
      expect((await problemOf(() => refused.actions.setReaction(ME, MSG, '🔥')))?.code).toBe(
        'not_found',
      );
      expect(published(refused.calls)).toEqual([]);
    }
  });

  test('rule 22: a reaction replayed with the same emoji returns the original and announces nothing', async () => {
    const earlier = '2026-12-12T08:00:00.000000Z';
    const { actions, calls } = harness({
      setReaction: (_m, _t, emoji) =>
        Promise.resolve({ messageId: MSG, userId: ME, emoji, createdAt: earlier, replayed: true }),
    });
    expect(await actions.setReaction(ME, MSG, '🔥')).toEqual({
      message_id: MSG,
      user_id: ME,
      emoji: '🔥',
      created_at: earlier,
    });
    expect(published(calls)).toEqual([]);
  });

  test('P-0805 (GAP-MOD08-09): while chat.reaction_set is not set, any single emoji and nothing else; once set, only its emoji; nothing stored or told when refused', async () => {
    const unset = harness();
    // Flags (a regional-indicator pair, and a tag sequence) and keycaps are single emoji too
    // (coordinator, 22 Dec 2026).
    for (const emoji of ['👍', '❤️', '👍🏽', '👨‍👩‍👧', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '🇳🇬', '1️⃣', '#⃣', '©️', '☝🏽']) {
      expect((await unset.actions.setReaction(ME, MSG, emoji)).emoji).toBe(emoji);
    }
    // A lone regional indicator, a bare digit, a digit with only the variation selector, two
    // flags, a text-presentation symbol without the selector, and any text.
    for (const emoji of [
      'a',
      'ok',
      '👍👍',
      '👍a',
      '🇳',
      '1',
      '1️',
      '🇳🇬🇬🇭',
      '🏽',
      '\u200d👍',
      '©',
      '™',
      '↔',
      ' ',
      '<b>',
    ]) {
      // Storing would throw: a refusal must come before the store.
      const refused = harness({ setReaction: () => Promise.reject(new Error('stored')) });
      const problem = await problemOf(() => refused.actions.setReaction(ME, MSG, emoji));
      expect({ emoji, code: problem?.code }).toEqual({ emoji, code: 'validation' });
      expect(refused.calls.filter((c) => c[0] === 'publish')).toEqual([]);
    }
    const set = harness({ reactionSet: ['👍', '❤️'] });
    expect((await set.actions.setReaction(ME, MSG, '❤️')).emoji).toBe('❤️');
    const outside = harness({
      reactionSet: ['👍', '❤️'],
      setReaction: () => Promise.reject(new Error('stored')),
    });
    expect((await problemOf(() => outside.actions.setReaction(ME, MSG, '🔥')))?.code).toBe(
      'validation',
    );
    expect(outside.calls.filter((c) => c[0] === 'publish')).toEqual([]);
    // A key that is not a usable list (empty, or not strings) counts as not set.
    expect((await harness({ reactionSet: [] }).actions.setReaction(ME, MSG, '🔥')).emoji).toBe(
      '🔥',
    );
    expect((await harness({ reactionSet: [1, 2] }).actions.setReaction(ME, MSG, '🔥')).emoji).toBe(
      '🔥',
    );
  });

  test('removing: told with emoji null; nothing to remove tells nobody; an unreadable message is 404', async () => {
    const { actions, calls } = harness({
      reactionTarget: () => Promise.resolve(target({ writable: false })),
    });
    await actions.removeReaction(ME, MSG);
    expect(published(calls).map((c) => (c[3] as { emoji: null }).emoji)).toEqual([null, null]);
    const none = harness({ removeReaction: () => Promise.resolve(false) });
    await none.actions.removeReaction(ME, MSG);
    expect(published(none.calls)).toEqual([]);
    const unreadable = harness({ reactionTarget: () => Promise.resolve(null) });
    expect((await problemOf(() => unreadable.actions.removeReaction(ME, MSG)))?.code).toBe(
      'not_found',
    );
  });

  test('delete: told to both; a repeat tells nobody; not the sender is 404', async () => {
    const { actions, calls } = harness();
    await actions.deleteMessage(ME, MSG);
    expect(published(calls).map((c) => [c[1], c[2]])).toEqual([
      [ADA, 'message.deleted'],
      [ME, 'message.deleted'],
    ]);
    const repeat = harness({
      deleteMessage: () =>
        Promise.resolve({ ok: true, deleted: false, conversationId: CONV, deletedAt: new Date(T) }),
    });
    await repeat.actions.deleteMessage(ME, MSG);
    expect(published(repeat.calls)).toEqual([]);
    const foreign = harness({
      deleteMessage: () => Promise.resolve({ ok: false, refusal: 'not_the_sender' }),
    });
    expect((await problemOf(() => foreign.actions.deleteMessage(ME, MSG)))?.code).toBe('not_found');
    const alone = harness({ otherMember: () => Promise.resolve(null) });
    await alone.actions.deleteMessage(ME, MSG);
    expect(published(alone.calls).map((c) => c[1])).toEqual([ME]);
  });

  test('a frame that cannot be published is logged by its type only', async () => {
    const { actions, lines } = harness({ publish: () => Promise.reject(new Error('down')) });
    await actions.deleteMessage(ME, MSG);
    expect(lines.join('\n')).toContain('conversation frame not published');
    expect(lines.join('\n')).not.toContain('down');
  });
});

describe('the action routes', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const policies = createPolicyStore(
    staticPolicySource([
      {
        key: 'messages.user',
        scope: 'account',
        maxRequests: 2,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
      {
        key: 'chat.actions',
        scope: 'account',
        maxRequests: 3,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
    ]),
  );
  const appWith = (actions?: ConversationActions) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountActionsRoutes(app, {
      guards,
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      ...(actions ? { actions } : {}),
    });
    return app;
  };
  const send = (app: ReturnType<typeof appWith>, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });

  test('each route answers as the contract says; muted reaches the wire as a boolean, never infinity', async () => {
    const app = appWith(harness().actions);
    expect(
      (await send(app, 'POST', `/v1/conversations/${CONV}/read`, { last_read_message_id: MSG }))
        .status,
    ).toBe(204);
    const patched = await send(app, 'PATCH', `/v1/conversations/${CONV}`, { muted: true });
    expect(patched.status).toBe(200);
    const text = await patched.text();
    expect(JSON.parse(text)).toMatchObject({ muted: true });
    expect(text).not.toContain('infinity');
    expect((await send(app, 'PUT', `/v1/messages/${MSG}/reaction`, { emoji: '👍' })).status).toBe(
      200,
    );
    expect((await send(app, 'DELETE', `/v1/messages/${MSG}/reaction`)).status).toBe(204);
    expect((await send(app, 'DELETE', `/v1/messages/${MSG}`)).status).toBe(204);
    expect((await send(app, 'PATCH', `/v1/conversations/${CONV}`, {})).status).toBe(422);
  });

  test('TRX-267: read, the patch and delete share chat.actions; over it 429 with Retry-After', async () => {
    await policies.reload();
    for (const [method, path, body] of [
      ['POST', `/v1/conversations/${CONV}/read`, { last_read_message_id: MSG }],
      ['PATCH', `/v1/conversations/${CONV}`, { archived: true }],
      ['DELETE', `/v1/messages/${MSG}`, undefined],
    ] as const) {
      const app = appWith(harness().actions);
      const statuses = [];
      let retry: string | null = null;
      for (let i = 0; i < 4; i += 1) {
        const res = await send(app, method, path, body);
        statuses.push(res.status);
        retry = res.headers.get('retry-after');
      }
      expect([method, statuses.at(-1)]).toEqual([method, 429]);
      expect(Number(retry)).toBeGreaterThan(0);
    }
  });

  test('reactions carry messages.user; without a service every route answers 503', async () => {
    await policies.reload();
    const app = appWith(harness().actions);
    const statuses = [];
    for (let i = 0; i < 3; i += 1) {
      statuses.push(
        (await send(app, 'PUT', `/v1/messages/${MSG}/reaction`, { emoji: '👍' })).status,
      );
    }
    expect(statuses).toEqual([200, 200, 429]);
    const bare = appWith();
    for (const [method, path, body] of [
      ['POST', `/v1/conversations/${CONV}/read`, { last_read_message_id: MSG }],
      ['PATCH', `/v1/conversations/${CONV}`, { archived: true }],
      ['DELETE', `/v1/messages/${MSG}`, undefined],
    ] as const) {
      expect((await send(bare, method, path, body)).status).toBe(503);
    }
  });
});

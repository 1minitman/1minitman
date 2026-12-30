import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import type { Logger } from '../../platform/logger';
import { createGroupSystemMessages } from './index';
import type { GroupsMessagesStore } from './index';

// MOD-12-API-07 (P-0576): postGroupSystemMessage with a fake store. A new card is read back and
// announced as group.message.new to the message's audience; a replay is answered, not announced;
// each refusal is its contract problem; a card that cannot be read back is not found.

const ACTOR = '0190a5a0-0000-7000-8000-0000000000aa';
const G = '0190a5a0-0000-7000-8000-0000000000cc';
const MEETUP = '0190a5a0-0000-7000-8000-0000000000dd';
const M = '0190a5a0-0000-7000-8000-0000000000ee';
const U = '0190a5a0-0000-7000-8000-0000000000ff';
const AT = '2026-12-15T10:00:00.000000Z';
const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;
const card = {
  id: M,
  groupId: G,
  senderId: null,
  senderNickname: null,
  kind: 'system',
  body: null,
  replyToId: null,
  meetupId: MEETUP,
  isPinned: true,
  reactions: [],
  createdAt: AT,
  deletedAt: null,
  sortKey: '1797328800000000',
};

const serviceWith = (store: Partial<GroupsMessagesStore>, enabled = true) => {
  const published: [string, string][] = [];
  const calls: unknown[] = [];
  const full = {
    postSystem: (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve({
        ok: true as const,
        value: { messageId: M, createdAt: AT, replayed: false },
      });
    },
    message: () => Promise.resolve(card),
    audience: () => Promise.resolve([ACTOR, U]),
    ...store,
  } as unknown as GroupsMessagesStore;
  const service = createGroupSystemMessages({
    store: full,
    publish: (userId, frame) => {
      published.push([userId, frame.type]);
      return Promise.resolve();
    },
    logger,
    flags: { isOn: () => Promise.resolve(enabled) },
  });
  return { service, published, calls };
};
const problem = (pending: Promise<unknown>) =>
  pending.then(
    () => 'ok',
    (error: unknown) => (error instanceof ProblemError ? error.code : 'thrown'),
  );

describe('postGroupSystemMessage', () => {
  test('a new card: written as the actor, read back, announced to the audience; a replay is not announced', async () => {
    const fresh = serviceWith({});
    const posted = await fresh.service.postGroupSystemMessage(G, {
      meetupId: MEETUP,
      pinned: true,
      actorId: ACTOR,
    });
    const replay = serviceWith({
      postSystem: () =>
        Promise.resolve({ ok: true, value: { messageId: M, createdAt: AT, replayed: true } }),
    });
    const again = await replay.service.postGroupSystemMessage(G, {
      meetupId: MEETUP,
      pinned: true,
      actorId: ACTOR,
    });
    expect({
      calls: fresh.calls,
      message: [
        posted.message.kind,
        posted.message.sender_id,
        posted.message.body,
        posted.message.meetup_id,
        posted.message.is_pinned,
      ],
      replayed: [posted.replayed, again.replayed],
      published: [fresh.published, replay.published],
    }).toEqual({
      calls: [[ACTOR, G, MEETUP, true]],
      message: ['system', null, null, MEETUP, true],
      replayed: [false, true],
      published: [
        [
          [ACTOR, 'group.message.new'],
          [U, 'group.message.new'],
        ],
        [],
      ],
    });
  });

  test('rule 1 (member-facing): with groups.enabled off the card is still written and read back, and no member gets a frame', async () => {
    const off = serviceWith({}, false);
    const posted = await off.service.postGroupSystemMessage(G, {
      meetupId: MEETUP,
      pinned: false,
      actorId: ACTOR,
    });
    expect({ calls: off.calls, kind: posted.message.kind, published: off.published }).toEqual({
      calls: [[ACTOR, G, MEETUP, false]],
      kind: 'system',
      published: [],
    });
  });

  test('refusals are the contract problems; a card that cannot be read back is not found', async () => {
    const refused = (refusal: 'not found' | 'group role required' | 'group paused') =>
      problem(
        serviceWith({
          postSystem: () => Promise.resolve({ ok: false, refusal }),
        }).service.postGroupSystemMessage(G, { meetupId: MEETUP, pinned: false, actorId: ACTOR }),
      );
    expect([
      await refused('not found'),
      await refused('group role required'),
      await refused('group paused'),
      await problem(
        serviceWith({ message: () => Promise.resolve(null) }).service.postGroupSystemMessage(G, {
          meetupId: MEETUP,
          pinned: false,
          actorId: ACTOR,
        }),
      ),
    ]).toEqual(['not_found', 'group_role_required', 'group_paused', 'not_found']);
  });
});

// P-1288 (GAP-MOD13-16): MOD-13 posts the card in its create's transaction, then announces it.
describe('announcePosted', () => {
  test('after MOD-13’s create commits: the card read back and announced; an unreadable card or a failing read sends nothing and never throws', async () => {
    const fresh = serviceWith({});
    await fresh.service.announcePosted(ACTOR, G, M);
    const gone = serviceWith({ message: () => Promise.resolve(null) });
    await gone.service.announcePosted(ACTOR, G, M);
    const broken = serviceWith({ message: () => Promise.reject(new Error('db')) });
    await broken.service.announcePosted(ACTOR, G, M);
    const off = serviceWith({}, false);
    await off.service.announcePosted(ACTOR, G, M);
    expect({
      fresh: fresh.published,
      gone: gone.published,
      broken: broken.published,
      off: off.published,
      written: fresh.calls,
    }).toEqual({
      fresh: [
        [ACTOR, 'group.message.new'],
        [U, 'group.message.new'],
      ],
      gone: [],
      broken: [],
      off: [],
      written: [],
    });
  });
});

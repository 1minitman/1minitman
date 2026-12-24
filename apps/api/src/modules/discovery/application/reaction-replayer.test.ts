import { describe, expect, test } from 'bun:test';
import type { PendingActionReplayer, PendingActionToReplay } from '../../verification';
import { reactionReplayer } from './reaction-replayer';
import type { Reactions } from './reactions';

// GAP-MOD07-19 (P-0776, TRX-551): `reactionReplayer` implements MOD-06's `PendingActionReplayer`
// itself (no copied shape left to drift) and is registered with `postgresPendingReplay` in
// `main.ts`; the end-to-end replay is `reactions.integration.test.ts`.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const TARGET = '01936f8e-0000-7000-8000-000000000002';
const ACTION = '01936f8e-0000-7000-8000-000000000003';

const fakeReactions = (answer: 'done' | 'dropped' | Error = 'done') => {
  const calls: unknown[] = [];
  const reactions = {
    replayPending: (input: unknown) => {
      calls.push(input);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  } as unknown as Reactions;
  return { reactions, calls };
};

const action = (kind: string, targetUserId: string | null = TARGET): PendingActionToReplay => ({
  id: ACTION,
  memberId: MEMBER,
  kind,
  targetUserId,
  targetRef: null,
});

describe('reactionReplayer (MOD-06 PendingActionReplayer)', () => {
  test('is a PendingActionReplayer for like and somewhat', () => {
    const replayer: PendingActionReplayer = reactionReplayer(fakeReactions().reactions);
    expect([...replayer.kinds]).toEqual(['like', 'somewhat']);
  });

  test('replays a Like or Somewhat with the idempotency key as its client id', async () => {
    const { reactions, calls } = fakeReactions('done');
    const replayer = reactionReplayer(reactions);
    expect(await replayer.replay(action('like'), { idempotencyKey: ACTION })).toBe('done');
    expect(await replayer.replay(action('somewhat'), { idempotencyKey: 'key-2' })).toBe('done');
    expect(calls).toEqual([
      { memberId: MEMBER, kind: 'like', targetId: TARGET, clientReactionId: ACTION },
      { memberId: MEMBER, kind: 'somewhat', targetId: TARGET, clientReactionId: 'key-2' },
    ]);
  });

  test('passes on dropped, drops what it cannot replay, and throws a transient error', async () => {
    const dropped = fakeReactions('dropped');
    expect(
      await reactionReplayer(dropped.reactions).replay(action('like'), { idempotencyKey: ACTION }),
    ).toBe('dropped');
    const { reactions, calls } = fakeReactions('done');
    const replayer = reactionReplayer(reactions);
    expect(await replayer.replay(action('open_profile'), { idempotencyKey: ACTION })).toBe(
      'dropped',
    );
    expect(await replayer.replay(action('like', null), { idempotencyKey: ACTION })).toBe('dropped');
    expect(calls).toEqual([]);
    const failing = reactionReplayer(fakeReactions(new Error('connection reset')).reactions);
    await expect(failing.replay(action('like'), { idempotencyKey: ACTION })).rejects.toThrow(
      'connection reset',
    );
  });
});

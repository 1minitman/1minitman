import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reactionReplayer, type PendingActionReplayerShape } from './reaction-replayer';
import type { Reactions } from './reactions';

// Contract test for GAP-MOD07-19 (coordinator, P-0430). The interface below is copied from
// `apps/api/src/modules/verification/application/pending-replay.ts` on MOD-06-API-08 (#420,
// commit 448cf591), which is not on this branch's base. `reactionReplayer` must satisfy it at
// compile time and at run time; once #420's file is on the same tree, the last test compares the
// copy with it, so a change on either side fails here until the two agree again.

// ---- copied from #420 (448cf591) ----
interface PendingActionToReplay {
  id: string;
  memberId: string;
  kind: string;
  targetUserId: string | null;
  targetRef: string | null;
}
type ReplayOutcome = 'done' | 'dropped';
interface PendingActionReplayer {
  readonly kinds: readonly string[];
  replay(
    action: PendingActionToReplay,
    options: { idempotencyKey: string },
  ): Promise<ReplayOutcome>;
}
// ---- end of copy ----

const COPIED_DECLARATIONS = [
  `export interface PendingActionToReplay { id: string; memberId: string; kind: string; targetUserId: string | null; targetRef: string | null; }`,
  `export type ReplayOutcome = 'done' | 'dropped';`,
  `export interface PendingActionReplayer { readonly kinds: readonly string[]; replay( action: PendingActionToReplay, options: { idempotencyKey: string }, ): Promise<ReplayOutcome>; }`,
];

/** Run-time guard of #420's interface shape. */
const isPendingActionReplayer = (value: unknown): value is PendingActionReplayer => {
  const candidate = value as Partial<PendingActionReplayer> | null;
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    Array.isArray(candidate.kinds) &&
    candidate.kinds.every((kind) => typeof kind === 'string') &&
    typeof candidate.replay === 'function' &&
    candidate.replay.length === 2
  );
};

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

describe("reactionReplayer against #420's PendingActionReplayer", () => {
  test('satisfies the copied interface (compile time) and its guard (run time)', () => {
    const replayer = reactionReplayer(fakeReactions().reactions) satisfies PendingActionReplayer;
    const shape: PendingActionReplayerShape = replayer;
    const copied: PendingActionReplayer = shape;
    expect(isPendingActionReplayer(copied)).toBe(true);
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

  const source = join(import.meta.dir, '../../verification/application/pending-replay.ts');
  test.skipIf(!existsSync(source))("the copy still matches #420's file", () => {
    const normalised = readFileSync(source, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
      .replace(/\s+/g, ' ');
    for (const declaration of COPIED_DECLARATIONS) expect(normalised).toContain(declaration);
  });
});

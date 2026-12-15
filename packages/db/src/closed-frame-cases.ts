// The `conversation.closed` frame rule as cases (MOD-09-WRK-02, P-0497; coordinator, 14 Dec 2026).
// The rule lives twice until GAP-MOD09-52 moves it to a shared package: in the API
// (apps/api/src/modules/messaging/domain/close.ts, `closedFrames`) and in the worker
// (apps/worker/src/realtime/closed-frames.ts). Both copies' tests run every case below, so the two
// cannot drift apart unnoticed. Members are labels: `a` and `b` are the pair in stored order.

export type ClosedFrameMember = 'a' | 'b';

export type ClosedFrameReason =
  'blocked' | 'unmatched' | 'declined' | 'moderation' | 'account_deleted' | 'expired';

export interface ClosedFrameCase {
  name: string;
  reason: ClosedFrameReason;
  actor: ClosedFrameMember;
  /** One frame per member, in pair order, with the reason each is told. */
  expected: { member: ClosedFrameMember; reason: ClosedFrameReason }[];
}

export const CLOSED_FRAME_CASES: readonly ClosedFrameCase[] = [
  {
    name: 'a blocks b: a is told blocked, b only unmatched',
    reason: 'blocked',
    actor: 'a',
    expected: [
      { member: 'a', reason: 'blocked' },
      { member: 'b', reason: 'unmatched' },
    ],
  },
  {
    name: 'b blocks a: b is told blocked, a only unmatched',
    reason: 'blocked',
    actor: 'b',
    expected: [
      { member: 'a', reason: 'unmatched' },
      { member: 'b', reason: 'blocked' },
    ],
  },
  // Both block each other: the conversation is closed once, by whichever finalize runs first; that
  // block's blocker is the actor, so the other member is still told only unmatched.
  {
    name: 'both block each other, b finalized first: as b blocks a',
    reason: 'blocked',
    actor: 'b',
    expected: [
      { member: 'a', reason: 'unmatched' },
      { member: 'b', reason: 'blocked' },
    ],
  },
  ...(['unmatched', 'declined', 'moderation', 'account_deleted', 'expired'] as const).map(
    (reason): ClosedFrameCase => ({
      name: `${reason}: both are told ${reason}`,
      reason,
      actor: 'a',
      expected: [
        { member: 'a', reason },
        { member: 'b', reason },
      ],
    }),
  ),
];

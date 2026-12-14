import { describe, expect, test } from 'bun:test';
import { CLOSED_FRAME_CASES } from '@1minitman/db/test-support';
import { closedFrames, conversationClosedFrames } from './closed-frames';

// The worker's copy of the conversation.closed rule runs the same cases as the API's
// (apps/api/src/modules/messaging/close.test.ts), so the two cannot drift (GAP-MOD09-52).

const A = '00000000-0000-7000-8000-00000000000a';
const B = '00000000-0000-7000-8000-00000000000b';
const ids = { a: A, b: B } as const;

describe('closedFrames (worker copy)', () => {
  test.each(CLOSED_FRAME_CASES.map((c) => [c.name, c] as const))('shared case: %s', (_name, c) => {
    expect(closedFrames({ userA: A, userB: B }, c.reason, ids[c.actor])).toEqual(
      c.expected.map((e) => ({ userId: ids[e.member], reason: e.reason })),
    );
  });

  test('the socket frames carry the conversation and each member’s reason', () => {
    expect(conversationClosedFrames('conv-1', { userA: A, userB: B }, 'blocked', B)).toEqual([
      {
        userId: A,
        type: 'conversation.closed',
        data: { conversation_id: 'conv-1', reason: 'unmatched' },
      },
      {
        userId: B,
        type: 'conversation.closed',
        data: { conversation_id: 'conv-1', reason: 'blocked' },
      },
    ]);
  });
});

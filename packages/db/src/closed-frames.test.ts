import { describe, expect, test } from 'bun:test';
import { CLOSED_FRAME_CASES } from './closed-frame-cases';
import { closedFrames } from './closed-frames';
import { CONVERSATION_CLOSED_REASONS } from './schema/messaging';

// The shared `conversation.closed` frame rule (GAP-MOD09-52, P-1371) against every shared case.
// The API's and the worker's tests check that they use this function itself, not a copy.

const A = '00000000-0000-7000-8000-00000000000a';
const B = '00000000-0000-7000-8000-00000000000b';
const ids = { a: A, b: B } as const;

describe('closedFrames (shared)', () => {
  test.each(CLOSED_FRAME_CASES.map((c) => [c.name, c] as const))('case: %s', (_name, c) => {
    expect(closedFrames({ userA: A, userB: B }, c.reason, ids[c.actor])).toEqual(
      c.expected.map((e) => ({ userId: ids[e.member], reason: e.reason })),
    );
  });

  test('the cases cover every close reason the schema allows', () => {
    expect(new Set(CLOSED_FRAME_CASES.map((c) => c.reason))).toEqual(
      new Set(CONVERSATION_CLOSED_REASONS),
    );
  });
});

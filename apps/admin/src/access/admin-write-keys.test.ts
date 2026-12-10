import { describe, expect, it } from 'vitest';
import { createActionKey, IDEMPOTENCY_HEADER, type IdempotencyHeader } from '../lib/idempotency';
import { ApiError } from '../lib/problem';
import { createWriteKeys, type AdminWrite } from './admin-actions';

// The A08 key slots (#220 review): a write left open on one admin keeps its key while another
// admin is acted on, so its retry is the same request and the API makes one approval, not two.

const counter = () => {
  let next = 0;
  return () => `key-${(next += 1)}`;
};
const unanswered = () => new ApiError({ status: 0, reason: 'no_connection', errors: [] });

const suspend = (adminId: string): AdminWrite => ({
  op: 'suspend',
  adminId,
  body: { reason: 'a synthetic reason for the test' },
});

describe('createWriteKeys', () => {
  it("keeps an open write's key while another admin is acted on", async () => {
    const newKey = counter();
    const keyFor = createWriteKeys(() => createActionKey(newKey));
    const sent: string[] = [];
    const send = (fail: boolean) => async (header: IdempotencyHeader) => {
      sent.push(header[IDEMPOTENCY_HEADER]);
      if (fail) throw unanswered();
      return 'ok';
    };

    // Admin A: no answer, so the action stays open.
    await expect(keyFor(suspend('a')).run(suspend('a'), send(true))).rejects.toThrow();
    // Admin B, the same kind of write: answered.
    await keyFor(suspend('b')).run(suspend('b'), send(false));
    // A again: the same key as its first try.
    await keyFor(suspend('a')).run(suspend('a'), send(false));
    expect(sent).toEqual(['key-1', 'key-2', 'key-1']);
  });

  it('gives an invite, which names no admin, one slot of its own', () => {
    const keyFor = createWriteKeys();
    const invite = { op: 'invite', body: {} } as unknown as AdminWrite;
    expect(keyFor(invite)).toBe(keyFor(invite));
    expect(keyFor(invite)).not.toBe(keyFor(suspend('a')));
    expect(keyFor(suspend('a'))).not.toBe(keyFor(suspend('b')));
  });
});

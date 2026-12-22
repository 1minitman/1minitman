import { describe, expect, test } from 'bun:test';
import { decideResendEvent } from './resend-events';

// P-0828 (TRX-602; MOD-11 rule 13): which stored Resend events suppress an address, and how the
// address is read (Resend's `data.to`, an array; `data.bounce.type`).

describe('decideResendEvent (P-0828)', () => {
  test('rule 13: a permanent bounce, or one with no type, is a hard bounce; a complaint is a complaint', () => {
    expect(
      decideResendEvent('email.bounced', {
        data: { to: ['A@Example.test '], bounce: { type: 'Permanent' } },
      }),
    ).toEqual({ kind: 'suppress', reason: 'hard_bounce', addresses: ['a@example.test'] });
    expect(decideResendEvent('email.bounced', { data: { to: ['b@example.test'] } })).toEqual({
      kind: 'suppress',
      reason: 'hard_bounce',
      addresses: ['b@example.test'],
    });
    expect(
      decideResendEvent('email.complained', { data: { to: ['c@example.test', 'd@example.test'] } }),
    ).toEqual({
      kind: 'suppress',
      reason: 'complaint',
      addresses: ['c@example.test', 'd@example.test'],
    });
  });

  test('a soft or undetermined bounce suppresses nothing', () => {
    for (const type of ['Transient', 'Temporary', 'Undetermined']) {
      expect({
        type,
        decision: decideResendEvent('email.bounced', {
          data: { to: ['e@example.test'], bounce: { type } },
        }),
      }).toEqual({ type, decision: { kind: 'soft_bounce' } });
    }
  });

  test('another event is not handled; no readable recipient is unreadable', () => {
    expect(decideResendEvent('email.delivered', { data: { to: ['f@example.test'] } })).toEqual({
      kind: 'not_handled',
    });
    for (const payload of [null, {}, { data: {} }, { data: { to: [] } }, { data: { to: [7] } }]) {
      expect(decideResendEvent('email.bounced', payload)).toEqual({ kind: 'unreadable' });
    }
    // A single address given as a string is read too.
    expect(decideResendEvent('email.complained', { data: { to: 'g@example.test' } })).toEqual({
      kind: 'suppress',
      reason: 'complaint',
      addresses: ['g@example.test'],
    });
  });
});

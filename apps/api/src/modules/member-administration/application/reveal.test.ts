import { describe, expect, test } from 'bun:test';
import {
  createMemberReveals,
  revealSeconds,
  SEEDED_REVEAL_SECONDS,
  type RevealInput,
  type RevealStore,
} from './reveal';

const context = { actorKind: 'admin', adminId: 'admin-1', reason: 'a synthetic reason' } as const;
const MEMBER = '00000000-0000-4000-8000-000000000001';

describe('revealSeconds', () => {
  test('the key within its bounds', () => {
    expect(revealSeconds({ value: 300, min: 60, max: 1800 })).toBe(300);
    expect(revealSeconds({ value: '120', min: '60', max: '1800' })).toBe(120);
    expect(revealSeconds({ value: 90, min: null, max: null })).toBe(90);
  });
  test('missing, malformed or out of bounds: the seeded 300', () => {
    expect(SEEDED_REVEAL_SECONDS).toBe(300);
    expect(revealSeconds(undefined)).toBe(300);
    expect(revealSeconds(null)).toBe(300);
    expect(revealSeconds({ value: null, min: 60, max: 1800 })).toBe(300);
    expect(revealSeconds({ value: { s: 1 }, min: 60, max: 1800 })).toBe(300);
    expect(revealSeconds({ value: 'soon', min: 60, max: 1800 })).toBe(300);
    expect(revealSeconds({ value: 1.5, min: null, max: null })).toBe(300);
    expect(revealSeconds({ value: 0, min: null, max: null })).toBe(300);
    expect(revealSeconds({ value: 30, min: 60, max: 1800 })).toBe(300);
    expect(revealSeconds({ value: 3600, min: 60, max: 1800 })).toBe(300);
  });
});

describe('createMemberReveals', () => {
  const now = () => new Date('2026-12-12T10:00:00.000Z');
  test('answers exactly the fields asked, null for none, and the window from now', async () => {
    const seen: RevealInput[] = [];
    const store: RevealStore = {
      reveal: (input) => {
        seen.push(input);
        return Promise.resolve({
          ok: true,
          values: { email: 'synthetic@example.test', phone: null, first_name: 'Never' },
          seconds: 120,
        });
      },
    };
    const result = await createMemberReveals({ store, now }).reveal({
      context,
      memberId: MEMBER,
      fields: ['email', 'phone', 'birth_date'],
    });
    expect(result).toEqual({
      ok: true,
      value: {
        member_id: MEMBER,
        fields: { email: 'synthetic@example.test', phone: null, birth_date: null },
        reveal_until: '2026-12-12T10:02:00.000Z',
      },
    });
    expect(seen.map((input) => input.fields)).toEqual([['email', 'phone', 'birth_date']]);
  });
  test('the clock defaults to now', async () => {
    const store: RevealStore = {
      reveal: () => Promise.resolve({ ok: true, values: {}, seconds: 300 }),
    };
    const before = Date.now();
    const result = await createMemberReveals({ store }).reveal({
      context,
      memberId: MEMBER,
      fields: ['last_name'],
    });
    if (!result.ok) throw new Error('expected a reveal');
    expect(result.value.fields).toEqual({ last_name: null });
    expect(Date.parse(result.value.reveal_until) - before).toBeGreaterThanOrEqual(300_000);
  });
  test('passes not_found on', async () => {
    const store: RevealStore = {
      reveal: () => Promise.resolve({ ok: false, code: 'not_found' }),
    };
    expect(
      await createMemberReveals({ store }).reveal({ context, memberId: MEMBER, fields: ['email'] }),
    ).toEqual({ ok: false, code: 'not_found' });
  });
});

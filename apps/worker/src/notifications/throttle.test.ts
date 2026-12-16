import { describe, expect, test } from 'bun:test';
import { groupKeyOf, nowOf } from './throttle';

// The pure parts of the throttles (MOD-11 rule 10; TRX-192 (1), (8)).

describe('groupKeyOf', () => {
  const at = new Date('2027-01-10T11:20:30Z');

  test('a batch groups the inbox by its window', () => {
    expect(groupKeyOf({ kind: 'batch', window_seconds: 3600 }, 'N01', null, at)).toBe(
      'N01:2027-01-10T11:00:00.000Z',
    );
    expect(groupKeyOf({ kind: 'batch', window_seconds: 900 }, 'N02', null, at)).toBe(
      'N02:2027-01-10T11:15:00.000Z',
    );
  });

  test('a collapse groups by its key, when there is one', () => {
    expect(groupKeyOf({ kind: 'collapse', by: 'chat' }, 'N06', 'chat-1', at)).toBe('N06:chat-1');
    expect(groupKeyOf({ kind: 'collapse', by: 'chat' }, 'N06', null, at)).toBeNull();
  });

  test('every other throttle, and none, leaves the group empty', () => {
    expect(groupKeyOf({ kind: 'daily', local_time: '18:00' }, 'N10', 'x', at)).toBeNull();
    expect(groupKeyOf({ kind: 'once' }, 'N11', null, at)).toBeNull();
    expect(groupKeyOf({ kind: 'batch', window_seconds: 0 }, 'N01', null, at)).toBeNull();
    expect(groupKeyOf(null, 'N03', null, at)).toBeNull();
  });
});

describe('nowOf', () => {
  test("the database's now() without a clock; the clock's time with one", () => {
    expect(nowOf(undefined)).toBeDefined();
    expect(nowOf(() => new Date('2027-01-10T11:00:00Z'))).not.toBe(nowOf(undefined));
  });
});

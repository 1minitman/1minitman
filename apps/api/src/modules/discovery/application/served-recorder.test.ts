import { describe, expect, test } from 'bun:test';
import { createServedRecorder } from './served-recorder';
import type { ServedSet } from './served-set';

// P-0775 (GAP-MOD07-20): the recorder D7 and D4 use.

const fakeSet = (fails = false) => {
  const added: [string, string[], string][] = [];
  const set: ServedSet = {
    has: () => Promise.resolve(false),
    which: () => Promise.resolve(new Set()),
    add: (memberId, ids, day) => {
      if (fails) return Promise.reject(new Error('redis down'));
      added.push([memberId, ids, day]);
      return Promise.resolve();
    },
  };
  return { set, added };
};

describe('the served recorder (P-0775)', () => {
  test('adds the ids once each, never the member, on the member’s local day', async () => {
    const { set, added } = fakeSet();
    const recorder = createServedRecorder({
      served: set,
      localDay: () => Promise.resolve('2026-12-21'),
    });
    await recorder.record('me', ['a', 'b', 'a', 'me']);
    expect(added).toEqual([['me', ['a', 'b'], '2026-12-21']]);
  });

  test('nothing to add reads no day and writes nothing', async () => {
    const { set, added } = fakeSet();
    let asked = 0;
    const recorder = createServedRecorder({
      served: set,
      localDay: () => {
        asked += 1;
        return Promise.resolve('2026-12-21');
      },
    });
    await recorder.record('me', ['me']);
    expect([asked, added]).toEqual([0, []]);
  });

  test('a failed add is reported and never thrown: the read stands', async () => {
    const errors: unknown[] = [];
    const recorder = createServedRecorder({
      served: fakeSet(true).set,
      localDay: () => Promise.resolve('2026-12-21'),
      onError: (error) => errors.push(error),
    });
    await recorder.record('me', ['a']);
    expect(errors).toHaveLength(1);
  });
});

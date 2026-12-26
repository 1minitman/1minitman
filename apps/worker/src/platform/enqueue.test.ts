import { describe, expect, test } from 'bun:test';
import { enqueueOnce, type KeyedQueue } from './enqueue';

// P-1025 (TRX-801): enqueueOnce queues by key through upsert() and says whether a job was added.
// A waiting job that was only updated is not a new one, so a poller does not count it as sent.

const queue = (answer: { inserted: number; updated: number }) => {
  const calls: unknown[][] = [];
  const keyed: KeyedQueue = {
    upsert: ((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve({ jobs: ['job'], ...answer });
    }) as unknown as KeyedQueue['upsert'],
  };
  return { keyed, calls };
};

describe('enqueueOnce', () => {
  test('upserts by the key and is true only when a job was added', async () => {
    const added = queue({ inserted: 1, updated: 0 });
    expect(await enqueueOnce(added.keyed, 'media.process', { media_id: 'm1' }, 'm1')).toBe(true);
    expect(added.calls).toEqual([['media.process', { media_id: 'm1' }, { singletonKey: 'm1' }]]);
    const waiting = queue({ inserted: 0, updated: 1 });
    expect(await enqueueOnce(waiting.keyed, 'media.process', { media_id: 'm1' }, 'm1')).toBe(false);
  });
});

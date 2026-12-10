import { describe, expect, test } from 'bun:test';
import { INBOX_CHANGED_EVENT, ServerFrameSchema } from '@1minitman/contracts';
import {
  badgeKey,
  createInboxSignal,
  INBOX_CHANGED_FRAME,
  userChannel,
  type InboxRedis,
} from './inbox-signal';

// MOD-11-WRK-01b, GAP-MOD11-16: the signal after an inbox row commits.

describe('createInboxSignal', () => {
  test('clears the badge first, then publishes inbox.changed with empty data', async () => {
    const calls: [string, string, string?][] = [];
    const redis: InboxRedis = {
      del: async (key) => calls.push(['del', key]),
      publish: async (channel, message) => calls.push(['publish', channel, message]),
      close: () => {},
    };
    await createInboxSignal(redis).changed('0193a000-0000-7000-8000-000000000001');
    expect(calls).toEqual([
      ['del', 'badge:0193a000-0000-7000-8000-000000000001'],
      ['publish', 'ch:user:0193a000-0000-7000-8000-000000000001', INBOX_CHANGED_FRAME],
    ]);
    expect(ServerFrameSchema.parse(JSON.parse(INBOX_CHANGED_FRAME))).toEqual({
      type: INBOX_CHANGED_EVENT,
      data: {},
    });
    expect([badgeKey('u'), userChannel('u')]).toEqual(['badge:u', 'ch:user:u']);
  });

  test('a Redis that does not answer times out, and nothing is published', async () => {
    const published: string[] = [];
    const redis: InboxRedis = {
      del: () => new Promise(() => {}),
      publish: async (channel) => published.push(channel),
      close: () => {},
    };
    await expect(createInboxSignal(redis, 5).changed('u')).rejects.toThrow(
      'badge clear timed out after 5 ms',
    );
    await Bun.sleep(20);
    expect(published).toEqual([]);
  });

  test('a failed publish rejects; close closes the client', async () => {
    let closed = false;
    const redis: InboxRedis = {
      del: async () => 1,
      publish: async () => {
        throw new Error('connection closed');
      },
      close: () => {
        closed = true;
      },
    };
    const signal = createInboxSignal(redis);
    await expect(signal.changed('u')).rejects.toThrow('connection closed');
    signal.close();
    expect(closed).toBe(true);
  });
});

import { describe, expect, test } from 'bun:test';
import {
  createMemberEvents,
  memberEventsFromEnv,
  memberEventsFromProcess,
  type MemberEventRedis,
} from './member-events';

// Member frames from worker jobs (MOD-08-WRK-01, -03; TRX-242).

const fakeRedis = (behaviour: (channel: string) => Promise<unknown> = () => Promise.resolve(1)) => {
  const sent: [string, unknown][] = [];
  let closed = 0;
  const redis: MemberEventRedis = {
    publish: (channel, message) => {
      sent.push([channel, JSON.parse(message)]);
      return behaviour(channel);
    },
    close: () => {
      closed += 1;
    },
  };
  return { redis, sent, closed: () => closed };
};

describe('member events', () => {
  test('each frame is {type, data} on the member channel; failures and timeouts are counted', async () => {
    const { redis, sent, closed } = fakeRedis((channel) =>
      channel.endsWith(':b')
        ? Promise.reject(new Error('down'))
        : channel.endsWith(':c')
          ? new Promise(() => undefined)
          : Promise.resolve(1),
    );
    const events = createMemberEvents(redis, 20);
    const failed = await events.publish([
      { userId: 'a', type: 'intro.ended', data: { x: 1 } },
      { userId: 'b', type: 'intro.ended', data: {} },
      { userId: 'c', type: 'intro.ended', data: {} },
    ]);
    expect(failed).toBe(2);
    expect(sent[0]).toEqual(['ch:user:a', { type: 'intro.ended', data: { x: 1 } }]);
    events.close();
    expect(closed()).toBe(1);
  });

  test('from REDIS_URL, or none', () => {
    expect(memberEventsFromEnv({})).toBeNull();
    expect(memberEventsFromEnv({ REDIS_URL: ' ' })).toBeNull();
    // P-1367: the process's own environment, as the jobs read it at a run.
    const saved = process.env.REDIS_URL;
    try {
      delete process.env.REDIS_URL;
      expect(memberEventsFromProcess()).toBeNull();
    } finally {
      if (saved !== undefined) process.env.REDIS_URL = saved;
    }
    const urls: string[] = [];
    const events = memberEventsFromEnv({ REDIS_URL: 'redis://example.invalid:6379' }, (url) => {
      urls.push(url);
      return fakeRedis().redis;
    });
    expect(events).not.toBeNull();
    expect(urls).toEqual(['redis://example.invalid:6379']);
    const real = memberEventsFromEnv({ REDIS_URL: 'redis://127.0.0.1:1' });
    expect(real).not.toBeNull();
    real!.close();
  });
});

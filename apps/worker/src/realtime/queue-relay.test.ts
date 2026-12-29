import { CASE_KINDS } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { ADMIN_ALL_CHANNEL } from './admin-events';
import {
  ANNOUNCED_QUEUES,
  createQueueRelay,
  parseQueueChange,
  queueCountsMessage,
  queueRelayOnceKey,
  QUEUE_RELAY_ONCE_SECONDS,
  RELAYED_QUEUES,
  UNRELAYED_QUEUES,
} from './queue-relay';

// P-1248 (TRX-1022): the relay from migration 0347's `admin_queue_changed` to the admin stream.

const N = '0190a000-0000-7000-8000-000000001248';
const AT = new Date('2026-12-29T19:00:00.000Z');
const payload = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ kind: 'report', country: 'NG', n: N, ...over });

/** A Redis that records commands; SET NX answers OK the first time a key is set, then null. */
const fakeRedis = (fail?: 'set' | 'publish') => {
  const keys = new Set<string>();
  const sets: string[][] = [];
  const published: [string, string][] = [];
  return {
    sets,
    published,
    send: (command: string, args: string[]) => {
      if (fail === 'set') return Promise.reject(new Error('down'));
      sets.push([command, ...args]);
      if (keys.has(args[0]!)) return Promise.resolve(null);
      keys.add(args[0]!);
      return Promise.resolve('OK');
    },
    publish: (channel: string, message: string) => {
      if (fail === 'publish') return Promise.reject(new Error('down'));
      published.push([channel, message]);
      return Promise.resolve(1);
    },
  };
};

describe('the queues relayed (guard)', () => {
  test('every queue 0347 announces is listed once, relayed or not: a new case kind must be placed', () => {
    const listed = [...Object.keys(RELAYED_QUEUES), ...UNRELAYED_QUEUES];
    expect([...listed].sort()).toEqual([...ANNOUNCED_QUEUES].sort());
    expect(new Set(listed).size).toBe(listed.length);
    expect(ANNOUNCED_QUEUES).toEqual([...CASE_KINDS, 'prompts']);
  });

  test('each relayed queue carries its page’s permission and the API’s read rule (P-1236)', () => {
    expect(RELAYED_QUEUES).toEqual({
      report: { permission: 'cases.read', rule: 'cases' },
      safety_escalation: { permission: 'cases.read', rule: 'cases' },
      abuse_rule_hit: { permission: 'cases.read', rule: 'cases' },
      payment_risk: { permission: 'cases.read', rule: 'cases' },
      media_review: { permission: 'media.moderate', rule: 'review' },
      face_mismatch_review: { permission: 'media.moderate', rule: 'review' },
      prompts: { permission: 'media.moderate', rule: 'review' },
      badge_review: { permission: 'badges.review', rule: 'review' },
    });
  });
});

describe('parseQueueChange', () => {
  test('the queue, the country (or null) and the id; anything else is refused', () => {
    expect(parseQueueChange(payload())).toEqual({ kind: 'report', country: 'NG', n: N });
    expect(parseQueueChange(payload({ country: null }))).toEqual({
      kind: 'report',
      country: null,
      n: N,
    });
    expect(parseQueueChange('not json')).toBeUndefined();
    expect(parseQueueChange(payload({ n: 'x' }))).toBeUndefined();
    expect(parseQueueChange(payload({ case_id: N }))).toBeUndefined();
    expect(parseQueueChange(JSON.stringify({ kind: 'report', n: N }))).toBeUndefined();
  });
});

describe('the relay', () => {
  test('claims the id once in Redis, then publishes the API’s queue.counts, scoped', async () => {
    const redis = fakeRedis();
    const relay = createQueueRelay(redis, { now: () => AT });
    expect(await relay.relay(payload())).toBe('published');
    expect(redis.sets).toEqual([
      ['SET', queueRelayOnceKey(N), '1', 'NX', 'EX', String(QUEUE_RELAY_ONCE_SECONDS)],
    ]);
    expect(redis.published).toEqual([
      [
        ADMIN_ALL_CHANNEL,
        queueCountsMessage(parseQueueChange(payload())!, RELAYED_QUEUES.report!, AT),
      ],
    ]);
    expect(JSON.parse(redis.published[0]![1])).toEqual({
      type: 'queue.counts',
      data: { queue: 'report' },
      permission: 'cases.read',
      scope: { rule: 'cases', queue: 'report', country: 'NG' },
      at: AT.toISOString(),
    });
  });

  test('a second replica hearing the same notification publishes nothing', async () => {
    const redis = fakeRedis();
    const relay = createQueueRelay(redis, { now: () => AT });
    expect(await relay.relay(payload())).toBe('published');
    expect(await relay.relay(payload())).toBe('duplicate');
    expect(redis.published).toHaveLength(1);
  });

  test('prompts and a country-less case: the review rule, no country in the scope', async () => {
    const redis = fakeRedis();
    const relay = createQueueRelay(redis, { now: () => AT });
    await relay.relay(payload({ kind: 'prompts', country: null }));
    expect(JSON.parse(redis.published[0]![1])).toMatchObject({
      data: { queue: 'prompts' },
      permission: 'media.moderate',
      scope: { rule: 'review', queue: 'prompts' },
    });
  });

  test('a queue with no page is left, and a malformed payload is dropped, both before Redis', async () => {
    const redis = fakeRedis();
    const relay = createQueueRelay(redis, { now: () => AT });
    expect(await relay.relay(payload({ kind: 'appeal' }))).toBe('unrelayed');
    expect(await relay.relay('{}')).toBe('malformed');
    expect(redis.sets).toEqual([]);
    expect(redis.published).toEqual([]);
  });

  test('Redis failing rejects, for the caller to log', async () => {
    await expect(createQueueRelay(fakeRedis('set')).relay(payload())).rejects.toThrow('down');
    await expect(createQueueRelay(fakeRedis('publish')).relay(payload())).rejects.toThrow('down');
    const hung = {
      send: () => new Promise<unknown>(() => {}),
      publish: () => Promise.resolve(1),
    };
    await expect(createQueueRelay(hung, { timeoutMs: 20 }).relay(payload())).rejects.toThrow(
      'relay timed out after 20 ms',
    );
  });
});

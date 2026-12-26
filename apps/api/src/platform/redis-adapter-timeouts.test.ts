import { Glob } from 'bun';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redisLivePresence, redisUnreadBadge } from '../modules/discovery';
import { createRedisResetTokens, redisSessionCleanup } from '../modules/member-identity';
import { redisIntroPresence } from '../modules/messaging';

// P-1022 (TRX-798): every Redis adapter of the API has a timeout (1MM-STD-16 §6), so the next one
// cannot be missed as these seven were.

/** An exported `createRedis…` or `redis…` factory: the API's Redis adapters by name. */
const ADAPTER = /^export (?:const|function) ((?:createRedis|redis)[A-Z]\w*)\b/gm;
const NEXT_EXPORT = /^export /m;
/** What a timed adapter's body shows: the shared helper, or a timeout of its own. */
const TIMED = /withTimeout\(|timeoutMs|TIMEOUT_MS/;

/** Each adapter in a source with whether its body (up to the next export) has a timeout. */
const adaptersIn = (source: string): { name: string; timed: boolean }[] =>
  [...source.matchAll(ADAPTER)].map((match) => {
    const start = match.index + match[0].length;
    const next = source.slice(start).search(NEXT_EXPORT);
    const body = source.slice(start, next === -1 ? undefined : start + next);
    return { name: match[1]!, timed: TIMED.test(body) };
  });

const SRC = join(import.meta.dir, '..');
const sources = [...new Glob('**/*.ts').scanSync(SRC)]
  .filter((file) => !file.endsWith('.test.ts') && !file.includes('test-support'))
  .map((file) => ({ file, adapters: adaptersIn(readFileSync(join(SRC, file), 'utf8')) }));
const all = sources.flatMap(({ file, adapters }) => adapters.map((a) => ({ file, ...a })));

describe('every API Redis adapter has a timeout (P-1022)', () => {
  test('positive control: the scan finds the adapters, the seven of P-1022 among them', () => {
    expect(all.length).toBeGreaterThanOrEqual(25);
    const names = all.map((a) => a.name);
    for (const name of [
      'createRedisResetTokens',
      'redisLivePresence',
      'redisUnreadBadge',
      'redisIntroPresence',
      'redisProbe',
      'redisSessionCleanup',
      'createRedisSignInState',
    ]) {
      expect(names).toContain(name);
    }
  });

  test('positive control: an untimed adapter is caught, a timed one is not', () => {
    const fixture = [
      'export const redisTimed = (redis: R, timeoutMs = 100) => ({',
      "  get: (k: string) => withTimeout(redis.get(k), timeoutMs, 'x'),",
      '});',
      'export const redisUntimed = (redis: R) => ({ get: (k: string) => redis.get(k) });',
      'export const unrelated = 1;',
    ].join('\n');
    expect(adaptersIn(fixture)).toEqual([
      { name: 'redisTimed', timed: true },
      { name: 'redisUntimed', timed: false },
    ]);
  });

  test('no adapter is without a timeout', () => {
    expect(all.filter((a) => !a.timed).map((a) => `${a.file}: ${a.name}`)).toEqual([]);
  });
});

/** A Redis that never answers. */
const hung = () => new Promise<never>(() => {});
const failure = (work: Promise<unknown>) =>
  work.then(
    () => '',
    (error: unknown) => (error as Error).message,
  );
const TIMED_OUT = 'timed out after 20 ms';
const TOKEN = 'a'.repeat(43);
const ID = '00000000-0000-4000-8000-000000000001';

describe('the P-1022 stores give up after the command timeout', () => {
  test('reset tokens: issue, peek and take', async () => {
    const tokens = createRedisResetTokens({ set: hung, get: hung, send: hung }, 20);
    expect(await failure(tokens.issue({ resetId: ID, userId: ID }, 60))).toContain(TIMED_OUT);
    expect(await failure(tokens.peek(TOKEN))).toContain(TIMED_OUT);
    expect(await failure(tokens.take(TOKEN))).toContain(TIMED_OUT);
  });

  test('live presence: put, drop and the preference cache', async () => {
    const live = redisLivePresence({ send: hung, del: hung, get: hung }, 20);
    expect(await failure(live.put(ID, 'online', false))).toContain(TIMED_OUT);
    expect(await failure(live.drop(ID))).toContain(TIMED_OUT);
    expect(await failure(live.cachedPreference(ID))).toContain(TIMED_OUT);
    expect(await failure(live.cachePreference(ID, 'online'))).toContain(TIMED_OUT);
  });

  test('the unread badge, intro presence and session cleanup', async () => {
    expect(await failure(redisUnreadBadge({ del: hung }, 20).clear(ID))).toContain(TIMED_OUT);
    const intro = redisIntroPresence({ send: hung }, 20);
    expect(await failure(intro.mark(ID, ID))).toContain(TIMED_OUT);
    expect(await failure(intro.isPresent(ID, ID))).toContain(TIMED_OUT);
    const cleanup = redisSessionCleanup({ set: hung, del: hung }, 20);
    expect(await failure(cleanup.denySession(ID))).toContain(TIMED_OUT);
    expect(await failure(cleanup.clearEntitlements(ID))).toContain(TIMED_OUT);
  });

  test('a getter is read at each command', async () => {
    let reads = 0;
    const badge = redisUnreadBadge({ del: hung }, () => {
      reads += 1;
      return 20;
    });
    await failure(badge.clear(ID));
    await failure(badge.clear(ID));
    expect(reads).toBe(2);
  });
});

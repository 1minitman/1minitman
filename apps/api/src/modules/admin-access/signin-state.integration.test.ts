import { afterAll, describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { createHash } from 'node:crypto';
import { createRedisSignInState } from './index';
import { PENDING_SIGNIN_SECONDS } from './infrastructure/signin-state';

const url = process.env.REDIS_URL;
/** `password_set_at` of the row a pending sign-in was checked against, in ms. */
const SET_AT = Date.UTC(2026, 11, 1);

describe.skipIf(!url)('sign-in state in Redis (MOD-01-API-04b)', () => {
  const redis = new RedisClient(url ?? '');
  const state = createRedisSignInState(redis);
  afterAll(() => redis.close());

  test('a pending sign-in and a passkey challenge live admin.pending_signin_seconds, read on each write (P-1003)', async () => {
    let life = 120;
    const live = createRedisSignInState(redis, undefined, { pendingSeconds: () => life });
    const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
    const ttl = async (key: string) => Number(await redis.send('TTL', [key]));
    const token = await live.begin({ adminId: crypto.randomUUID(), passwordSetAt: SET_AT });
    const pending = await ttl(`admin:signin:${sha(token)}`);
    expect(pending).toBeGreaterThan(100);
    expect(pending).toBeLessThanOrEqual(120);
    life = 90;
    const key = `p1003-${crypto.randomUUID()}`;
    await live.putChallenge(key, 'a-challenge');
    const challenge = await ttl(`admin:webauthn:${sha(key)}`);
    expect(challenge).toBeGreaterThan(70);
    expect(challenge).toBeLessThanOrEqual(90);
    await live.end(token);
    await live.takeChallenge(key);
  });

  test('a pending sign-in is read back until it is ended; a malformed token reads nothing', async () => {
    const adminId = crypto.randomUUID();
    const token = await state.begin({ adminId, passwordSetAt: SET_AT });
    expect(await state.read(token)).toEqual({ adminId, passwordSetAt: SET_AT });
    expect(await state.read('not-a-token')).toBeNull();
    await state.end(token);
    expect(await state.read(token)).toBeNull();
  });

  test('a pending sign-in stored before the password time existed reads it as null', async () => {
    const adminId = crypto.randomUUID();
    const token = await state.begin({ adminId, passwordSetAt: SET_AT });
    // Rewrite it as an older release wrote it: the admin and the start time only.
    const names = (await redis.send('KEYS', ['admin:signin:*'])) as string[];
    let rewritten = 0;
    for (const name of names) {
      const value = await redis.get(name);
      if (!value?.includes(adminId)) continue;
      const stored = JSON.parse(value) as Record<string, unknown>;
      delete stored.passwordSetAt;
      await redis.send('SET', [name, JSON.stringify(stored), 'KEEPTTL']);
      rewritten += 1;
    }
    expect(rewritten).toBe(1);
    expect(await state.read(token)).toEqual({ adminId, passwordSetAt: null });
    await state.end(token);
  });

  test("the times are the Redis server's, not this process's (review of #113)", async () => {
    // A process whose clock is an hour behind must not be able to stamp a mark earlier than a
    // sign-in already begun: with no clock injected, both times come from Redis `TIME`.
    const realNow = Date.now;
    const adminId = crypto.randomUUID();
    const timeOf = async () => {
      const [seconds, micros] = (await redis.send('TIME', [])) as [string, string];
      return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
    };
    const from = await timeOf();
    Date.now = () => realNow() - 3_600_000;
    try {
      const token = await state.begin({ adminId, passwordSetAt: SET_AT });
      await state.voidPending(adminId);
      const mark = Number(await redis.get(`admin:signin:revoked:${adminId}`));
      const to = await timeOf();
      expect(mark).toBeGreaterThanOrEqual(from);
      expect(mark).toBeLessThanOrEqual(to);
      expect(await state.read(token)).toBeNull();
    } finally {
      Date.now = realNow;
      await redis.del(`admin:signin:revoked:${adminId}`);
    }
  });

  test("ending an admin's pending sign-ins refuses those begun so far, not later ones or another admin's (GAP-MOD01-24)", async () => {
    let at = 1_000;
    const timed = createRedisSignInState(redis, () => at);
    const adminId = crypto.randomUUID();
    const other = crypto.randomUUID();
    const before = await timed.begin({ adminId, passwordSetAt: SET_AT });
    const sameInstant = await timed.begin({ adminId, passwordSetAt: SET_AT });
    const theirs = await timed.begin({ adminId: other, passwordSetAt: SET_AT });
    expect(await timed.read(before)).toEqual({ adminId, passwordSetAt: SET_AT });

    await timed.voidPending(adminId);
    expect(await timed.read(before)).toBeNull();
    // Begun in the same millisecond as the mark: refused, the safe side of the tie.
    expect(await timed.read(sameInstant)).toBeNull();
    expect(await timed.read(theirs)).toEqual({ adminId: other, passwordSetAt: SET_AT });
    // The refused ones are deleted, not only hidden.
    expect(await redis.exists(`admin:signin:revoked:${adminId}`)).toBe(true);
    const ttl = (await redis.ttl(`admin:signin:revoked:${adminId}`)) as number;
    expect(ttl).toBeGreaterThan(PENDING_SIGNIN_SECONDS - 10);
    expect(ttl).toBeLessThanOrEqual(PENDING_SIGNIN_SECONDS);

    at += 1;
    const after = await timed.begin({ adminId, passwordSetAt: SET_AT });
    expect(await timed.read(after)).toEqual({ adminId, passwordSetAt: SET_AT });
    await timed.end(after);
    await timed.end(theirs);
    await redis.del(`admin:signin:revoked:${adminId}`);
  });

  test('a TOTP step is claimed once (rule 12)', async () => {
    const factor = crypto.randomUUID();
    expect(await state.claimTotpStep(factor, 42)).toBe(true);
    expect(await state.claimTotpStep(factor, 42)).toBe(false);
    expect(await state.claimTotpStep(factor, 43)).toBe(true);
  });

  test('one turn at a time; only its holder ends it', async () => {
    const subject = `test-${crypto.randomUUID()}`;
    const first = await state.takeTurn(subject);
    expect(first).not.toBeNull();
    expect(await state.takeTurn(subject)).toBeNull();
    await state.endTurn(subject, 'someone-else');
    expect(await state.takeTurn(subject)).toBeNull();
    await state.endTurn(subject, first!);
    const next = await state.takeTurn(subject);
    expect(next).not.toBeNull();
    await state.endTurn(subject, next!);
  });
});

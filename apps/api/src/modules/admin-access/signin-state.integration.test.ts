import { afterAll, describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { createRedisSignInState } from './index';

const url = process.env.REDIS_URL;

describe.skipIf(!url)('sign-in state in Redis (MOD-01-API-04b)', () => {
  const redis = new RedisClient(url ?? '');
  const state = createRedisSignInState(redis);
  afterAll(() => redis.close());

  test('a pending sign-in is read back until it is ended; a malformed token reads nothing', async () => {
    const adminId = crypto.randomUUID();
    const token = await state.begin({ adminId });
    expect(await state.read(token)).toEqual({ adminId });
    expect(await state.read('not-a-token')).toBeNull();
    await state.end(token);
    expect(await state.read(token)).toBeNull();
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

import type { RedisClient } from 'bun';
import { describe, expect, test } from 'bun:test';
import type { FieldCipher } from '../../platform/crypto';
import { checkTotp } from './application/factor-checks';
import type { SignInFactor } from './application/sign-in-ports';
import { generateTotpSecret, totpCode, totpStep } from './domain/totp';
import { createRedisSignInState } from './infrastructure/signin-state';

// P-1022 (TRX-798): every admin sign-in Redis command has the command timeout, and a timeout
// refuses the sign-in: a pending sign-in is never read as present, a TOTP step never counts as
// claimed, no turn is granted.

const silent = () => new Promise<never>(() => {});
const hanging = { send: silent, get: silent, del: silent } as unknown as RedisClient;
/** Answers like Redis: SET … NX is OK, GET finds nothing. */
const answering = {
  send: () => Promise.resolve('OK'),
  get: () => Promise.resolve(null),
  del: () => Promise.resolve(1),
} as unknown as RedisClient;

const TOKEN = 'a'.repeat(43);
const FACTOR = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-25T12:00:00.000Z');

const totpCheck = (client: RedisClient) => {
  const secret = generateTotpSecret();
  const cipher = {
    decrypt: () => Promise.resolve(Uint8Array.from(secret)),
  } as unknown as FieldCipher;
  const factors: SignInFactor[] = [
    { id: FACTOR, kind: 'totp', label: 'Phone', totpSecretEnc: new Uint8Array(1), passkey: null },
  ];
  const state = createRedisSignInState(client, () => NOW.getTime(), { timeoutMs: 20 });
  return checkTotp({ cipher, state, now: NOW }, factors, FACTOR, totpCode(secret, totpStep(NOW)));
};

describe('admin sign-in state with a Redis that does not answer (P-1022)', () => {
  const state = createRedisSignInState(hanging, () => NOW.getTime(), { timeoutMs: 20 });

  test('a pending sign-in read times out instead of answering', async () => {
    await expect(state.read(TOKEN)).rejects.toThrow('timed out after 20 ms');
  });

  test('a TOTP step claim and a turn time out instead of being granted', async () => {
    await expect(state.claimTotpStep(FACTOR, 1)).rejects.toThrow('timed out');
    await expect(state.takeTurn('subject')).rejects.toThrow('timed out');
  });

  test('the Redis clock read has the timeout too', async () => {
    const clockless = createRedisSignInState(hanging, undefined, { timeoutMs: 20 });
    await expect(clockless.begin({ adminId: FACTOR, passwordSetAt: null })).rejects.toThrow(
      'timed out',
    );
  });

  test('a right TOTP code is never accepted when its step cannot be claimed', async () => {
    await expect(totpCheck(hanging)).rejects.toThrow('timed out');
  });

  test('positive control: the same code passes when Redis answers', async () => {
    expect(await totpCheck(answering)).toEqual({ factorId: FACTOR });
  });

  test('the timeout is read at each command when it is a getter', async () => {
    let reads = 0;
    const live = createRedisSignInState(hanging, () => NOW.getTime(), {
      timeoutMs: () => {
        reads += 1;
        return 20;
      },
    });
    await live.end(TOKEN).catch(() => {});
    await live.end(TOKEN).catch(() => {});
    expect(reads).toBe(2);
  });
});

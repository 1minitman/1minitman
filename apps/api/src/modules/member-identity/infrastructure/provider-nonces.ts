import type { RedisClient } from 'bun';
import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { NonceLedger } from '../application/oauth-ports';
import type { OAuthProvider } from '../domain/provider-token';

export type { NonceLedger } from '../application/oauth-ports';
import { CLOCK_SKEW_SECONDS } from './provider-tokens';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// GAP-MOD03-27: a provider nonce is spent once. The first use stores its hash until the id token
// that carries it expires (plus the clock skew), so a replayed token is refused; the raw nonce is
// never stored.

/** `oauth:nonce:{provider}:{sha256(nonce)}` (GAP-MOD03-27). */
export const nonceKey = (provider: OAuthProvider, rawNonce: string) =>
  `oauth:nonce:${provider}:${createHash('sha256').update(rawNonce).digest('hex')}`;

/**
 * Redis reads give up after this, as the credential core's do; the sign-in then refuses (503).
 * The coded default; P-1006 (TRX-782) may pass the live `vendors.redis.command_timeout_ms`.
 */
export const NONCE_TIMEOUT_MS = 100;

const ttlSeconds = (tokenExpiresAt: number, now: number) =>
  Math.max(1, Math.ceil(tokenExpiresAt + CLOCK_SKEW_SECONDS - now));

export const createRedisNonceLedger = (
  redis: Pick<RedisClient, 'send'>,
  now: () => number = () => Date.now() / 1000,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): NonceLedger => ({
  async spend(provider, rawNonce, tokenExpiresAt) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const set: unknown = await Promise.race([
        redis.send('SET', [
          nonceKey(provider, rawNonce),
          '1',
          'NX',
          'EX',
          String(ttlSeconds(tokenExpiresAt, now())),
        ]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('nonce ledger timed out')),
            liveValue(timeoutMs),
          );
        }),
      ]);
      return set === 'OK';
    } catch {
      // Fail closed: a nonce that cannot be checked is never accepted.
      throw new ProblemError('dependency_unavailable');
    } finally {
      clearTimeout(timer);
    }
  },
});

/** The same ledger in memory, for tests and single-process tools. */
export const createMemoryNonceLedger = (
  now: () => number = () => Date.now() / 1000,
): NonceLedger => {
  const until = new Map<string, number>();
  return {
    spend(provider, rawNonce, tokenExpiresAt) {
      const key = nonceKey(provider, rawNonce);
      const at = now();
      const ends = until.get(key);
      if (ends !== undefined && ends > at) return Promise.resolve(false);
      until.set(key, at + ttlSeconds(tokenExpiresAt, at));
      return Promise.resolve(true);
    },
  };
};

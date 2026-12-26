import type { RedisClient } from 'bun';

/**
 * P-1006 (TRX-782): `redis` with the provider-nonce SET answering `delayMs` late, every other
 * command as it is. With the module's `redisTimeoutMs` below the delay the nonce step fails closed;
 * a factory that drops the timeout falls back to the ledger's coded 100 ms, waits the delay out and
 * spends the nonce. Keep `delayMs` between the two.
 */
export const slowNonceRedis = (redis: RedisClient, delayMs: number): RedisClient =>
  new Proxy(redis, {
    get(target, property) {
      if (property === 'send') {
        return async (command: string, args: string[]) => {
          if (command === 'SET' && String(args[0]).startsWith('oauth:nonce:')) {
            await Bun.sleep(delayMs);
          }
          return target.send(command, args);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });

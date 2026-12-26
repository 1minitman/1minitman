import type { RedisClient } from 'bun';

/**
 * P-1006 (TRX-782): `redis` with the provider-nonce SET answering `delayMs` late, every other
 * command passed straight through. With the module's `redisTimeoutMs` below the delay the nonce
 * step fails closed; a factory that drops the timeout falls back to the ledger's coded 100 ms,
 * waits the delay out and spends the nonce. Keep `delayMs` between the two.
 */
export const slowNonceRedis = (redis: RedisClient, delayMs: number): RedisClient => {
  const send = async (command: string, args: string[]): Promise<unknown> => {
    if (command === 'SET' && String(args[0]).startsWith('oauth:nonce:')) await Bun.sleep(delayMs);
    return (await redis.send(command, args)) as unknown;
  };
  // Only `send` is replaced; anything else is read from the client itself.
  return Object.assign(Object.create(redis) as RedisClient, { send });
};

import type { RedisClient } from 'bun';
import { createHash, randomBytes } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { LinkTokens, PendingLink } from '../application/oauth-ports';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

export type { LinkTokens, PendingLink } from '../application/oauth-ports';

// The S2 link token (GAP-MOD03-29): an opaque 32-byte token, kept in Redis only as its SHA-256,
// alive 10 minutes, spent once by `POST /v1/auth/oauth/link`. It remembers the provider identity
// the member proved and the member it will be linked to; wrong passwords count through the
// sign-in lockout, wrong codes through the code's own tries.

/** GAP-MOD03-29: ten minutes. */
export const LINK_TOKEN_SECONDS = 600;

/** `oauth:link:{sha256 hex of the token}`. */
export const linkTokenKey = (token: string) =>
  `oauth:link:${createHash('sha256').update(token).digest('hex')}`;

/** A link token is 43 base64url characters; anything else is not looked up. */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Every Redis command on a request has a timeout (1MM-STD-16 §6). */
export const LINK_TIMEOUT_MS = 100;

const parse = (raw: unknown): PendingLink | null => {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw) as PendingLink;
    return typeof value.memberId === 'string' && typeof value.sub === 'string' ? value : null;
  } catch {
    return null;
  }
};

export const createRedisLinkTokens = (deps: {
  redis: Pick<RedisClient, 'send'>;
  timeoutMs?: LiveNumber;
  now?: () => Date;
}): LinkTokens => {
  const timeoutMs = deps.timeoutMs ?? defaultRedisCommandTimeout;
  const now = deps.now ?? (() => new Date());
  // Redis failing is a 503: a link never goes on without its state. P-1006, TRX-782: the timeout
  // may be the live `vendors.redis.command_timeout_ms`, read at each command.
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('link token timed out')), liveValue(timeoutMs));
        }),
      ]);
    } catch {
      throw new ProblemError('dependency_unavailable');
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async create(link) {
      const token = randomBytes(32).toString('base64url');
      await run(() =>
        deps.redis.send('SET', [
          linkTokenKey(token),
          JSON.stringify(link),
          'EX',
          String(LINK_TOKEN_SECONDS),
        ]),
      );
      return { token, expiresAt: new Date(now().getTime() + LINK_TOKEN_SECONDS * 1000) };
    },

    async read(token) {
      if (!LINK_TOKEN.test(token)) return null;
      return parse(await run(() => deps.redis.send('GET', [linkTokenKey(token)])));
    },

    async update(token, link) {
      await run(() =>
        deps.redis.send('SET', [linkTokenKey(token), JSON.stringify(link), 'XX', 'KEEPTTL']),
      );
    },

    async take(token) {
      if (!LINK_TOKEN.test(token)) return false;
      const removed: unknown = await run(() => deps.redis.send('DEL', [linkTokenKey(token)]));
      return removed === 1;
    },
  };
};

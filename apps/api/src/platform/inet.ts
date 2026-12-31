import { isIP } from 'node:net';

/**
 * P-1332 (TRX-1106): a request-derived address as PostgreSQL `inet` takes it, or null. The value
 * is parsed (`isIP`), not filtered by its characters, so `1.2.3`, `999.1.1.1` or a header list
 * never reach an `::inet` cast. An IPv6 zone id (`fe80::1%eth0`) is accepted by `isIP` but not by
 * `inet`, so it gives null too. Nothing is trimmed, unbracketed or guessed: the edge passes a
 * bare address. Rate-limit keys keep the raw `clientIp` value; only what is stored goes through
 * this. It lives outside `http/` so domain and application code can use it (P-1355).
 */
export const inetOrNull = (value: string | null | undefined): string | null =>
  typeof value === 'string' && !value.includes('%') && isIP(value) !== 0 ? value : null;

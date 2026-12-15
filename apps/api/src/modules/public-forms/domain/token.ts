import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// The per-form token of the public form pipeline (MOD-14 plan rule 13; MOD-14-API-05, P-0554,
// TRX-339; GAP-MOD14-27, as ruled by api-coordinator on 15 Dec 2026). Stateless: the token is the
// time it was issued, a random nonce and an HMAC-SHA256 over the form, that time and the nonce,
// under PUBLIC_FORM_TOKEN_KEY. Nothing is stored. The issue time also gives the time-to-submit,
// so no timing field sent by the browser is trusted.

/** The fixed key `local` signs with when PUBLIC_FORM_TOKEN_KEY is empty; never another environment. */
export const LOCAL_FORM_TOKEN_KEY = Buffer.alloc(32, 'local-form-token').toString('base64');

const b64url = (bytes: Buffer) => bytes.toString('base64url');

const macOf = (key: Buffer, form: string, issuedAt: number, nonce: string) =>
  createHmac('sha256', key).update(`${form}|${issuedAt}|${nonce}`).digest();

export type TokenCheck =
  { ok: true; issuedAt: number } | { ok: false; reason: 'invalid' | 'expired' };

export interface FormTokens {
  /** A token for `form`, issued at `now` (ms). */
  issue(form: string, now?: number): string;
  /** Whether `token` was issued for `form` by this key and is no older than `ttlSeconds`. */
  check(token: string, form: string, ttlSeconds: number, now?: number): TokenCheck;
}

/** Form tokens under `key` (32 bytes, base64). */
export const createFormTokens = (key: string): FormTokens => {
  const secret = Buffer.from(key, 'base64');
  if (secret.byteLength !== 32) throw new Error('PUBLIC_FORM_TOKEN_KEY must be 32 bytes');
  return {
    issue(form, now = Date.now()) {
      const nonce = b64url(randomBytes(16));
      return `${now}.${nonce}.${b64url(macOf(secret, form, now, nonce))}`;
    },
    check(token, form, ttlSeconds, now = Date.now()) {
      const parts = token.split('.');
      if (parts.length !== 3) return { ok: false, reason: 'invalid' };
      const [at, nonce, mac] = parts as [string, string, string];
      if (!/^\d{1,15}$/.test(at) || nonce.length === 0) return { ok: false, reason: 'invalid' };
      const issuedAt = Number(at);
      const expected = macOf(secret, form, issuedAt, nonce);
      const given = Buffer.from(mac, 'base64url');
      if (given.byteLength !== expected.byteLength || !timingSafeEqual(given, expected)) {
        return { ok: false, reason: 'invalid' };
      }
      // A token from the future was not issued by this clock: refuse it as forged.
      if (issuedAt > now + 60_000) return { ok: false, reason: 'invalid' };
      if (now - issuedAt > ttlSeconds * 1000) return { ok: false, reason: 'expired' };
      return { ok: true, issuedAt };
    },
  };
};

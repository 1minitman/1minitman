import { createHash } from 'node:crypto';
import { ProblemError } from '../errors';
import { withOutboundTimeout } from '../outbound';
import { normalisePassword } from './hash';

/**
 * The breached-password check ([TR §13.2], THR-02): one k-anonymity range API shared by the admin
 * and member APIs (GAP-MOD01-08, DEC-009). Only the first five hex digits of the password's SHA-1
 * leave the API; the service answers every suffix in that range and the match is made here.
 * Padding is asked for, so the answer's size does not reveal the range either.
 *
 * The service is Pwned Passwords (free, no key). The owner confirms the dependency
 * (GAP-MOD01-08); until then it is the decided default.
 */
export const PWNED_RANGE_URL = 'https://api.pwnedpasswords.com/range/';

/**
 * **Recommendation** (GAP-MOD01-15): the timeout of one range call when no reader of
 * `vendors.pwned.timeout_ms` is passed (P-1005, TRX-781; seeded at the same value by 0293).
 */
export const BREACH_CHECK_TIMEOUT_MS = 3000;

export interface BreachCheck {
  /** True when the password appears in the breached list. Throws when the list cannot be read. */
  isBreached(password: string): Promise<boolean>;
}

export interface RangeBreachCheckOptions {
  baseUrl?: string;
  /** The timeout of one call, or a reader of `vendors.pwned.timeout_ms` asked on every call. */
  timeoutMs?: number | (() => Promise<number>);
  fetch?: typeof fetch;
}

/**
 * The range API client. A failure is not read as "not breached": it throws
 * `dependency_unavailable` (503), so a password is never accepted unchecked.
 */
export const createRangeBreachCheck = (options: RangeBreachCheckOptions = {}): BreachCheck => {
  const baseUrl = options.baseUrl ?? PWNED_RANGE_URL;
  const doFetch = options.fetch ?? fetch;
  const timeoutOf = async (): Promise<number> =>
    typeof options.timeoutMs === 'function'
      ? options.timeoutMs()
      : (options.timeoutMs ?? BREACH_CHECK_TIMEOUT_MS);
  return {
    async isBreached(password) {
      const digest = createHash('sha1')
        .update(normalisePassword(password), 'utf8')
        .digest('hex')
        .toUpperCase();
      const prefix = digest.slice(0, 5);
      const suffix = digest.slice(5);
      const timeoutMs = await timeoutOf();
      const body = await withOutboundTimeout({ provider: 'pwned', timeoutMs }, async (signal) => {
        const res = await doFetch(`${baseUrl}${prefix}`, {
          headers: { 'add-padding': 'true' },
          signal,
        });
        if (!res.ok) {
          throw new ProblemError('dependency_unavailable', {
            detail: `breached-password check answered ${res.status}`,
          });
        }
        return res.text();
      });
      // Every line must be `<35 hex>:<count>`: anything else (a portal page, an error text) is
      // not a range, and is refused rather than read as "not breached".
      const lines = body
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0 || !lines.every((line) => /^[0-9A-F]{35}:\d+$/.test(line))) {
        throw new ProblemError('dependency_unavailable', {
          detail: 'breached-password check answered something that is not a range',
        });
      }
      // Padding lines carry a count of 0.
      return lines.some((line) => line.startsWith(`${suffix}:`) && Number(line.slice(36)) > 0);
    },
  };
};

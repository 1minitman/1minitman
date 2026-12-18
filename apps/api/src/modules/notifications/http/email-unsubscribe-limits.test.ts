import { describe, expect, test } from 'bun:test';
import { createLogger } from '../../../platform/logger';
import {
  checkRateLimit,
  createMemoryRateLimiter,
  createPolicyStore,
  rateLimitKeys,
  staticPolicySource,
  type RateLimits,
} from '../../../platform/rate-limit';
import { unsubscribeTokenHash } from '../infrastructure/member-preferences';

// P-0610 (TRX-395, GAP-MOD11-82; api-coordinator, 17 Dec 2026): `public.unsubscribe.token` uses
// the `account` scope with the link's token hash as the identity. Its counter can never be a real
// account's: every key carries its policy name.

const account = (key: string) => ({
  key,
  scope: 'account' as const,
  maxRequests: 1,
  windowSeconds: 60,
  lockoutSeconds: null,
  algorithm: 'sliding_window' as const,
  isActive: true,
});

describe('the unsubscribe token policy and real account policies', () => {
  test('every key carries the policy name', () => {
    const subject = unsubscribeTokenHash('a'.repeat(43)).toString('hex');
    const token = rateLimitKeys('public.unsubscribe.token', subject);
    expect(token).toEqual({
      counter: `rl:public.unsubscribe.token:${subject}`,
      lock: `lock:public.unsubscribe.token:${subject}`,
    });
    expect(token.counter).not.toBe(rateLimitKeys('chat.actions', subject).counter);
  });

  test('a link spent to its limit leaves an account policy with the same subject untouched', async () => {
    const policies = createPolicyStore(
      staticPolicySource([account('public.unsubscribe.token'), account('chat.actions')]),
    );
    await policies.reload();
    const limits: RateLimits = { policies, limiter: createMemoryRateLimiter() };
    const logger = createLogger('error');
    const subject = 'same-subject';
    const outcomes = [
      (await checkRateLimit(limits, 'public.unsubscribe.token', subject, logger)).outcome,
      (await checkRateLimit(limits, 'public.unsubscribe.token', subject, logger)).outcome,
      (await checkRateLimit(limits, 'chat.actions', subject, logger)).outcome,
    ];
    expect(outcomes).toEqual(['allowed', 'limited', 'allowed']);
  });
});

import { describe, expect, test } from 'bun:test';
import { AdminDetectionProposeSchema } from './admin-network-detections';
import {
  AdminIpRuleCreateSchema,
  AdminIpRulePatchSchema,
  IP_RULE_LISTS,
} from './admin-network-rules';

// MOD-17 rule 6 (P-0944, the gate map): no CAPTCHA, and `challenge` is not offered in v1
// (GAP-MOD17-01, TRX-089): an IP rule is allow or deny, and a detection's response is a block, an
// allow-list entry or a rate limit; anything named challenge is refused by the contract.

const REASON = 'a synthetic reason for the contract test';
const rule = {
  cidr: '198.51.100.0/24',
  list: 'deny',
  scope: 'api',
  reason: REASON,
  expires_at: '2027-01-10T12:00:00.000Z',
};

describe('MOD-17 rule 6: no challenge', () => {
  test('rule 6: an IP rule is allow or deny; a challenge rule or a challenge response is refused', () => {
    expect(IP_RULE_LISTS).toEqual(['allow', 'deny']);
    expect([
      AdminIpRuleCreateSchema.safeParse(rule).success,
      AdminIpRuleCreateSchema.safeParse({ ...rule, list: 'challenge' }).success,
      AdminDetectionProposeSchema.safeParse({
        type: 'block_ip',
        reason: REASON,
        scope: 'api',
        expires_at: rule.expires_at,
      }).success,
      AdminDetectionProposeSchema.safeParse({ type: 'challenge', reason: REASON, scope: 'api' })
        .success,
    ]).toEqual([true, false, true, false]);
  });

  test('rules 4 and 5: a change moves the expiry or the label, or removes the rule, and removing changes nothing else', () => {
    const patch = (body: object) =>
      AdminIpRulePatchSchema.safeParse({ reason: REASON, ...body }).success;
    expect([
      patch({ expires_at: rule.expires_at }),
      patch({ label: 'extended' }),
      patch({ remove: true }),
      patch({}),
      patch({ remove: true, expires_at: rule.expires_at }),
      patch({ remove: true, label: 'gone' }),
    ]).toEqual([true, true, true, false, false, false]);
  });
});

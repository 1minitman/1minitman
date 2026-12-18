import { describe, expect, test } from 'bun:test';
import { RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { GROUP_MEMBER_ROUTES, groupMessageSendRoute } from './groups';

// MOD-12-API-01 (P-0533): group posts carry their own policy (GAP-MOD12-04, 0134); every other
// Groups route the default (review, 15 Dec 2026).
describe('Groups route policies', () => {
  test('posting uses group_messages.user; every other member route the default', () => {
    const policies = Object.fromEntries(
      GROUP_MEMBER_ROUTES.map((route) => [
        `${route.method.toUpperCase()} ${route.path}`,
        (route as unknown as Record<string, unknown>)[RATE_LIMIT_POLICY_EXTENSION],
      ]),
    );
    expect(
      (groupMessageSendRoute as unknown as Record<string, unknown>)[RATE_LIMIT_POLICY_EXTENSION],
    ).toBe('group_messages.user');
    expect(Object.entries(policies).filter(([, policy]) => policy !== null)).toEqual([
      ['POST /groups/{id}/messages', 'group_messages.user'],
    ]);
  });
});

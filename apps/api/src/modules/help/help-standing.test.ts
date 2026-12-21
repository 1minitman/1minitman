import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_MEMBER_STATUSES,
  memberStatusRefusal,
  type AccountStatus,
} from '@1minitman/contracts/routes';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { createMemoryRateLimiter } from '../../platform/rate-limit';
import { mountSupportRoutes } from '../support';
import { mountHelpRoutes, type HelpStore } from './index';

// GAP-MOD14-64 (P-0784): a suspended or banned member reads help and votes on it, while feedback
// still refuses them. The guard stub applies the rule the real guard applies (P-0604): the
// statuses a route passes in `allow`, or the defaults, and `memberStatusRefusal` for the others;
// the member's status comes in on a test header. The real guard's own checks: member.test.ts.

const MEMBER = '0190a8a4-0000-7000-8000-000000000016';
const guards: MemberGuards = {
  requireMember: (options) =>
    createMiddleware<AppEnv>(async (c, next) => {
      const status = c.req.header('x-test-status') as AccountStatus | undefined;
      if (!c.req.header('authorization') || !status) return problemResponse(c, 'unauthenticated');
      const allow = options?.allow ?? DEFAULT_MEMBER_STATUSES;
      if (!allow.includes(status)) return problemResponse(c, memberStatusRefusal(status));
      c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const store: HelpStore = {
  categories: () =>
    Promise.resolve([
      { key: 'appeals', title_key: 'help.appeals', icon: 'scale', deep_link: null },
    ]),
  list: () => Promise.resolve([]),
  get: () => Promise.resolve(null),
  vote: () => Promise.resolve(true),
};

const app = () => {
  const router = createRouter().basePath('/v1');
  router.use('*', requestContext(createLogger('error')));
  router.onError(errorHandler);
  mountHelpRoutes(router, { guards, store });
  mountSupportRoutes(router, {
    guards,
    rateLimits: {
      policies: { get: () => undefined, reload: () => Promise.resolve(), loaded: true },
      limiter: createMemoryRateLimiter(),
    },
  });
  return router;
};

const as = (status: AccountStatus) => ({
  authorization: 'Bearer t',
  'x-test-status': status,
  'Content-Type': 'application/json',
});

describe('help for a suspended or banned member (P-0784)', () => {
  for (const status of ['suspended', 'banned'] as const) {
    test(`${status}: reads help and votes; feedback is still refused`, async () => {
      const router = app();
      const read = await router.request('/v1/help/categories', { headers: as(status) });
      expect(read.status).toBe(200);
      const voted = await router.request('/v1/help/articles/how-appeals-work/vote?locale=en', {
        method: 'POST',
        headers: as(status),
        body: JSON.stringify({ helpful: true }),
      });
      expect(voted.status).toBe(204);
      const feedback = await router.request('/v1/feedback', {
        method: 'POST',
        headers: as(status),
        body: JSON.stringify({ client_id: crypto.randomUUID(), rating: 5, platform: 'ios' }),
      });
      expect(feedback.status).toBe(403);
      expect(((await feedback.json()) as { reason: string }).reason).toBe('suspended');
    });
  }

  test('nothing else widens: a member in deletion or onboarding still cannot vote', async () => {
    for (const status of ['deletion_pending', 'onboarding'] as const) {
      const voted = await app().request('/v1/help/articles/how-appeals-work/vote?locale=en', {
        method: 'POST',
        headers: as(status),
        body: JSON.stringify({ helpful: true }),
      });
      // Refused as the guard refuses that status (403 onboarding_incomplete, 409 deletion_state).
      expect(voted.status).toBeGreaterThanOrEqual(400);
      expect([status, ((await voted.json()) as { reason: string }).reason]).toEqual([
        status,
        memberStatusRefusal(status),
      ]);
    }
  });
});

import {
  meetupCheckinRoute,
  meetupCheckinSnoozeRoute,
  safetyHelpRoute,
  meetupCancelRoute,
  meetupCreateRoute,
  meetupDetailRoute,
  meetupFeedbackRoute,
  meetupProposalRoute,
  meetupRsvpRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { Meetups } from '../application/meetups';

// EV3, EV4 and GC5's meet-up routes (MOD-13-API-03, P-0555), EV5's check-in and "I need help"
// (MOD-13-API-04, P-0563), and EV6's feedback (MOD-13-API-08, P-0768). The check-in, snooze and help routes are exempt from read-only
// mode (READ_ONLY_EXEMPT_ROUTES) and have no rate limit: a safety answer is never refused for load.

export interface MeetupsRoutesDeps {
  guards: MemberGuards;
  idempotency: IdempotencyStore;
  /** P-1050 (TRX-826): `safety.help` on the help request; absent (unit tests), uncapped. */
  rateLimits?: RateLimits;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  meetups?: Meetups;
}

const ID = '/meetups/:id{[0-9a-fA-F-]{36}}';

export const mountMeetupsRoutes = (router: Router, deps: MeetupsRoutesDeps): Router => {
  const need = () => {
    if (!deps.meetups) throw new ProblemError('dependency_unavailable');
    return deps.meetups;
  };
  const member = deps.guards.requireMember();
  router.on('POST', '/meetups', member, idempotent(deps.idempotency, { required: true }));
  router.on('GET', ID, member);
  router.on(
    'POST',
    [
      `${ID}/rsvp`,
      `${ID}/proposals`,
      `${ID}/cancel`,
      `${ID}/checkin`,
      `${ID}/checkin/snooze`,
      `${ID}/feedback`,
    ],
    member,
  );
  router.on('POST', '/safety/help', member);
  // P-1050 (TRX-826): the help request (an escalation and a notice each) is capped per member,
  // as its contract and seeded policy always said (`safety.help`).
  if (deps.rateLimits) router.on('POST', '/safety/help', rateLimit(deps.rateLimits, 'safety.help'));

  router.openapi(meetupCreateRoute, async (c) =>
    c.json((await need().create(currentMember(c).memberId, c.req.valid('json'))) as never, 201),
  );
  router.openapi(meetupDetailRoute, async (c) =>
    c.json((await need().detail(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  router.openapi(meetupRsvpRoute, async (c) =>
    c.json(
      (await need().respond(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
      )) as never,
      200,
    ),
  );
  router.openapi(meetupProposalRoute, async (c) =>
    c.json(
      (await need().propose(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
      )) as never,
      201,
    ),
  );
  router.openapi(meetupCancelRoute, async (c) =>
    c.json(
      (await need().cancel(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
      )) as never,
      200,
    ),
  );
  router.openapi(meetupCheckinRoute, async (c) =>
    c.json(
      (await need().answerCheckin(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
      )) as never,
      200,
    ),
  );
  router.openapi(meetupCheckinSnoozeRoute, async (c) =>
    c.json(
      (await need().snoozeCheckin(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json') as
          { coarse_location?: { latitude: number; longitude: number } } | undefined,
      )) as never,
      200,
    ),
  );
  router.openapi(meetupFeedbackRoute, async (c) => {
    await need().feedback(currentMember(c).memberId, c.req.valid('param').id, c.req.valid('json'));
    return c.body(null, 204);
  });
  router.openapi(safetyHelpRoute, async (c) =>
    c.json((await need().help(currentMember(c).memberId, c.req.valid('json'))) as never, 201),
  );
  return router;
};

import {
  callAnswerRoute,
  callDeclineRoute,
  callEndRoute,
  callFeedbackRoute,
  callStartRoute,
} from '@1minitman/contracts/routes';
import { createMiddleware } from 'hono/factory';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import { clientPlatform, type FlagReader } from '../../platform-config';
import type { CallService } from '../application/ports';

/** The kill switch for calls (MOD-02 seed, off; MOD-08 plan §3.4, [OD-20]). */
export const CALLS_FLAG = 'calls.enabled';

/**
 * P-1051 (TRX-827): call starts per member (`calls.user`). Each start rings the other member and
 * opens a paid call room, so the cap fails closed.
 */
export const CALLS_USER_POLICY = 'calls.user';

/** The calls routes' paths, in Hono's form, for the guards that run before validation. */
export const CALL_PATHS = [
  '/conversations/:id/calls',
  '/calls/:id/answer',
  '/calls/:id/decline',
  '/calls/:id/end',
  '/calls/:id/feedback',
] as const;

/** What the calls routes need; without `calls` every route answers 404 `feature_disabled`. */
export interface CallRoutesDeps {
  guards: MemberGuards;
  flags: Pick<FlagReader, 'isOn'>;
  calls?: CallService;
  /** `calls.user` on the start; absent (unit tests of the stub), uncounted. */
  rateLimits?: RateLimits;
}

/**
 * 404 `feature_disabled` while `calls.enabled` is off for the caller, before the request is read:
 * a malformed body or an unknown id gets the same answer, so nothing about calls or conversations
 * is learned while calls are off (MOD-08-API-11, TRX-270). The flag is evaluated for the member
 * and the `X-Client-Platform` header; a rule on a caller field the session does not carry (role,
 * country, app version) does not match, so the gate stays shut.
 */
const callsGate = (flags: CallRoutesDeps['flags']) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const on = await flags.isOn(CALLS_FLAG, {
      userId: currentMember(c).memberId,
      platform: clientPlatform(c.req.header('x-client-platform')),
    });
    if (!on) throw new ProblemError('feature_disabled');
    await next();
  });

const service = (deps: CallRoutesDeps): CallService => {
  if (!deps.calls) throw new ProblemError('feature_disabled');
  return deps.calls;
};

/**
 * The calls contract stub (MOD-08-API-11; plan §4.1 rows for calls, rule 25). The routes are
 * mounted so that every call to them, signed in, answers 404 `feature_disabled` while
 * `calls.enabled` is off; with the flag on they still answer it until `MOD-08-API-D1` wires a
 * `CallService`. Signed-out callers get 401 first. `POST /webhooks/daily` is not mounted
 * (GAP-MOD08-50).
 */
export const mountCallRoutes = (router: Router, deps: CallRoutesDeps): Router => {
  for (const path of CALL_PATHS) {
    router.on('POST', path, deps.guards.requireMember());
    // The start is counted before the flag, as every limited route counts before its work.
    if (path === CALL_PATHS[0] && deps.rateLimits) {
      router.on('POST', path, rateLimit(deps.rateLimits, CALLS_USER_POLICY));
    }
    router.on('POST', path, callsGate(deps.flags));
  }
  router.openapi(callStartRoute, async (c) => {
    const join = await service(deps).start(
      currentMember(c),
      c.req.valid('param').id,
      c.req.valid('json'),
    );
    return c.json(join, 200);
  });
  router.openapi(callAnswerRoute, async (c) =>
    c.json(await service(deps).answer(currentMember(c), c.req.valid('param').id), 200),
  );
  router.openapi(callDeclineRoute, async (c) =>
    c.json(await service(deps).decline(currentMember(c), c.req.valid('param').id), 200),
  );
  router.openapi(callEndRoute, async (c) =>
    c.json(await service(deps).end(currentMember(c), c.req.valid('param').id), 200),
  );
  router.openapi(callFeedbackRoute, async (c) => {
    await service(deps).feedback(currentMember(c), c.req.valid('param').id, c.req.valid('json'));
    return c.body(null, 204);
  });
  return router;
};

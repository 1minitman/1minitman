import {
  trustedContactAddRoute,
  trustedContactRemoveRoute,
  trustedContactsListRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Context } from 'hono';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { clientIp, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { TrustedContacts } from '../application/trusted-contacts';

// LG4 (MOD-13-API-05, P-0568). An add is under `trusted_contacts.add` (0141: 5 per member per
// day), checked before anything is written: each add queues a text to a third party.

/** As MOD-03's consent route keeps it (member-setup-routes.ts). */
const IP = /^[0-9a-fA-F:.]{2,45}$/;

/** The request a consent record is written from (P-1283). */
const originOf = (c: Context<AppEnv>) => {
  const ip = clientIp(c);
  return {
    ip: IP.test(ip) ? ip : null,
    userAgent: c.req.header('user-agent')?.slice(0, 512) ?? null,
  };
};

export interface TrustedContactsRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  contacts?: TrustedContacts;
}

export const mountTrustedContactsRoutes = (
  router: Router,
  deps: TrustedContactsRoutesDeps,
): Router => {
  const need = () => {
    if (!deps.contacts) throw new ProblemError('dependency_unavailable');
    return deps.contacts;
  };
  const member = deps.guards.requireMember();
  router.on(['GET', 'POST'], '/me/trusted-contacts', member);
  router.on('POST', '/me/trusted-contacts', rateLimit(deps.rateLimits, 'trusted_contacts.add'));
  router.on('DELETE', '/me/trusted-contacts/:id{[0-9a-fA-F-]{36}}', member);

  router.openapi(trustedContactsListRoute, async (c) =>
    c.json((await need().list(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(trustedContactAddRoute, async (c) =>
    c.json(
      (await need().add(currentMember(c).memberId, c.req.valid('json'), originOf(c))) as never,
      201,
    ),
  );
  router.openapi(trustedContactRemoveRoute, async (c) => {
    await need().remove(currentMember(c).memberId, c.req.valid('param').id, originOf(c));
    return c.body(null, 204) as never;
  });
  return router;
};

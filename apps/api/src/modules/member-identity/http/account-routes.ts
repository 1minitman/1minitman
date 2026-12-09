import {
  logoutOthersRoute,
  logoutRoute,
  meEntitlementsRoute,
  meRoute,
  meSessionDeleteRoute,
  meSessionsDeleteOthersRoute,
  meSessionsListRoute,
  meSettingsGetRoute,
  meSettingsPutRoute,
} from '@1minitman/contracts/routes';
import type { EntitlementResolver } from '@1minitman/entitlements';
import type { Context } from 'hono';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import type { SignOut } from '../infrastructure/sign-out';
import type { AccountRepository } from '../infrastructure/account-repository';
import { clearOnSignOut, type WebSessionOptions } from './web-session';

/** What the account routes need; without them (no database or tokens) every route answers 503. */
export interface AccountRoutesDeps {
  guards: MemberGuards;
  repository?: AccountRepository;
  entitlements?: EntitlementResolver;
  signOut?: SignOut;
  /** The web app's cookie session: sign-out clears its refresh cookie (MOD-03-API-09). */
  web?: WebSessionOptions;
}

const need = <T>(dep: T | undefined): T => {
  if (!dep) throw new ProblemError('dependency_unavailable');
  return dep;
};

/** A member with no row (deleted meanwhile) is no longer signed in. */
const found = <T>(value: T | null): T => {
  if (value === null) throw new ProblemError('unauthenticated');
  return value;
};

/** `GET /v1/me`, entitlements, settings, sessions and sign-out (MOD-03-API-08). */
export const mountAccountRoutes = (router: Router, deps: AccountRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  for (const path of [
    '/me',
    '/me/entitlements',
    '/me/settings',
    '/me/sessions',
    '/me/sessions/*',
  ]) {
    router.use(path, member);
  }
  router.use('/auth/logout', member);
  router.use('/auth/logout-others', member);

  router.openapi(meRoute, async (c) => {
    const me = found(await need(deps.repository).me(currentMember(c).memberId));
    return c.json(me as never, 200);
  });

  router.openapi(meEntitlementsRoute, async (c) => {
    const resolved = found(await need(deps.entitlements).resolve(currentMember(c).memberId));
    return c.json(
      {
        role: resolved.role,
        plan: resolved.plan,
        is_verified: resolved.isVerified,
        is_restricted: resolved.isRestricted,
        entitlements: resolved.entitlements,
      },
      200,
    );
  });

  router.openapi(meSettingsGetRoute, async (c) => {
    const settings = found(await need(deps.repository).settings(currentMember(c).memberId));
    return c.json(settings as never, 200);
  });

  router.openapi(meSettingsPutRoute, async (c) => {
    const change = c.req.valid('json');
    const settings = found(
      await need(deps.repository).updateSettings(currentMember(c).memberId, change),
    );
    return c.json(settings as never, 200);
  });

  router.openapi(meSessionsListRoute, async (c) => {
    const principal = currentMember(c);
    const items = await need(deps.repository).sessions(principal.memberId, principal.sessionId);
    return c.json({ items } as never, 200);
  });

  router.openapi(meSessionDeleteRoute, async (c) => {
    const { id } = c.req.valid('param');
    const ended = await need(deps.signOut).end(currentMember(c), { kind: 'one', sessionId: id });
    if (!ended) throw new ProblemError('not_found');
    return c.body(null, 204);
  });

  const others = async (c: Context<AppEnv>) => {
    await need(deps.signOut).end(currentMember(c), { kind: 'others' });
    return c.body(null, 204);
  };
  router.openapi(meSessionsDeleteOthersRoute, others);
  router.openapi(logoutOthersRoute, others);

  router.openapi(logoutRoute, async (c) => {
    await need(deps.signOut).end(currentMember(c), { kind: 'this' });
    clearOnSignOut(c, deps.web);
    return c.body(null, 204);
  });
  return router;
};

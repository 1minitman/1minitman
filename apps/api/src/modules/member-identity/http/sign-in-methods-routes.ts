import {
  addSignInMethodRoute,
  listSignInMethodsRoute,
  removeSignInMethodRoute,
} from '@1minitman/contracts/routes';
import type { AddSignInMethodRequest } from '@1minitman/contracts';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { AddMethodInput, MethodView, SignInMethods } from '../application/sign-in-methods';

/** Without the service (no database, Redis or provider settings), every route answers 503. */
export interface SignInMethodsRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  methods?: SignInMethods;
}

const PATH = '/me/sign-in-methods';

const answer = (views: readonly MethodView[]) => ({
  methods: views.map((view) => ({
    method: view.method,
    added_at: view.addedAt.toISOString(),
    ...(view.lastUsedAt ? { last_used_at: view.lastUsedAt.toISOString() } : {}),
    ...(view.emailHint ? { email_hint: view.emailHint } : {}),
    ...(view.phoneHint ? { phone_hint: view.phoneHint } : {}),
    removable: view.removable,
  })),
});

const input = (body: AddSignInMethodRequest): AddMethodInput =>
  body.method === 'password'
    ? { method: 'password', password: body.password }
    : { method: body.method, idToken: body.id_token, nonce: body.nonce };

/** `GET`, `POST /v1/me/sign-in-methods`, `DELETE /v1/me/sign-in-methods/{method}` (API-06b). */
export const mountSignInMethodsRoutes = (router: Router, deps: SignInMethodsRoutesDeps): Router => {
  const need = () => {
    if (!deps.methods) throw new ProblemError('dependency_unavailable');
    return deps.methods;
  };
  // GAP-MOD03-73: the guard's default statuses. GAP-MOD03-68: the list needs no re-auth; the
  // writes do (M+, rule 25).
  const member = deps.guards.requireMember();
  const recent = deps.guards.requireRecentAuth();

  router.on('GET', PATH, member);
  router.openapi(listSignInMethodsRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(answer(await need().list(currentMember(c).memberId)), 200);
  });

  // GAP-MOD03-74: adding a provider is a provider sign-in's cost: `login.ip`.
  router.on('POST', PATH, rateLimit(deps.rateLimits, 'login.ip'), member, recent);
  router.openapi(addSignInMethodRoute, async (c) => {
    const views = await need().add(currentMember(c).memberId, input(c.req.valid('json')));
    c.header('Cache-Control', 'no-store');
    return c.json(answer(views), 200);
  });

  router.on('DELETE', `${PATH}/:method`, member, recent);
  router.openapi(removeSignInMethodRoute, async (c) => {
    await need().remove(currentMember(c).memberId, c.req.valid('param').method);
    return c.body(null, 204);
  });

  return router;
};

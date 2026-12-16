import {
  myPromptDeleteRoute,
  myPromptPutRoute,
  myPromptRestoreRoute,
  myPromptsRoute,
  promptsCatalogueRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Prompts } from '../application/prompts';

/** What the prompt routes need; without the service (no database) every route answers 503. */
export interface PromptRoutesDeps {
  guards: MemberGuards;
  prompts?: Prompts;
}

const need = (prompts: Prompts | undefined): Prompts => {
  if (!prompts) throw new ProblemError('dependency_unavailable');
  return prompts;
};

/** PM8 (MOD-04-API-03): the catalogue and the member's three slots. */
export const mountPromptRoutes = (router: Router, deps: PromptRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  router.use('/prompts', member);
  router.use('/me/prompts', member);
  router.use('/me/prompts/*', member);

  router.openapi(promptsCatalogueRoute, async (c) =>
    c.json({ items: await need(deps.prompts).catalogue() }, 200),
  );

  router.openapi(myPromptsRoute, async (c) =>
    c.json((await need(deps.prompts).mine(currentMember(c).memberId)) as never, 200),
  );

  router.openapi(myPromptPutRoute, async (c) => {
    const { position } = c.req.valid('param');
    const answer = await need(deps.prompts).put(
      currentMember(c).memberId,
      position,
      c.req.valid('json'),
    );
    return c.json(answer as never, 200);
  });

  router.openapi(myPromptDeleteRoute, async (c) => {
    const { position } = c.req.valid('param');
    return c.json(await need(deps.prompts).remove(currentMember(c).memberId, position), 200);
  });

  router.openapi(myPromptRestoreRoute, async (c) => {
    const { position } = c.req.valid('param');
    const answer = await need(deps.prompts).restore(currentMember(c).memberId, position);
    return c.json(answer as never, 200);
  });

  return router;
};

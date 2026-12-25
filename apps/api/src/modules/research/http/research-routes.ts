import {
  adminResearchExportRoute,
  adminResearchFindingCreateRoute,
  adminResearchFindingPatchRoute,
  adminResearchFindingsListRoute,
  adminResearchParticipantCreateRoute,
  adminResearchParticipantPatchRoute,
  adminResearchParticipantsListRoute,
  adminResearchSessionCreateRoute,
  adminResearchSessionPatchRoute,
  adminResearchSessionRoute,
  adminResearchSessionsListRoute,
  adminResearchStudiesListRoute,
  adminResearchStudyCreateRoute,
  adminResearchStudyPatchRoute,
  adminResearchStudyRoute,
  adminResearchSummaryRoute,
  adminResearchTaskCreateRoute,
  adminResearchTaskPatchRoute,
  adminResearchTaskResultsPutRoute,
  adminResearchTasksListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, exportItem } from '../../admin-access';
import {
  ANALYTICS_READ,
  RESEARCH_MANAGE,
  type Research,
  type ResearchActor,
} from '../application/research';

// `/admin/v1/research` A35 (MOD-18-API-06, P-0954): studies, tasks, participants, sessions with
// their task results, findings and the scorecard. Reads of the studies and the scorecard need
// `analytics.read`; everything else `research.manage`. Every write carries a reason (audited);
// a POST also an Idempotency-Key. Research is global: no scope applies.

export interface ResearchRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503. */
  research?: Research;
}

export const mountResearchRoutes = (router: Router, deps: ResearchRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(ANALYTICS_READ);
  const manage = deps.guards.requireAdmin(RESEARCH_MANAGE);
  const once = idempotent(deps.idempotency);
  router.on(
    'GET',
    ['/research/studies', '/research/studies/:id', '/research/studies/:id/summary'],
    read,
  );
  router.on('POST', '/research/studies', manage, once);
  router.on('PATCH', '/research/studies/:id', manage, once);
  router.on('GET', '/research/studies/:id/tasks', manage);
  router.on('POST', '/research/studies/:id/tasks', manage, once);
  router.on('PATCH', '/research/studies/:id/tasks/:taskId', manage, once);
  router.on(
    'GET',
    [
      '/research/participants',
      '/research/sessions',
      '/research/sessions/:id',
      '/research/findings',
    ],
    manage,
  );
  router.on(
    'POST',
    ['/research/participants', '/research/sessions', '/research/findings'],
    manage,
    once,
  );
  router.on(
    'PATCH',
    ['/research/participants/:id', '/research/sessions/:id', '/research/findings/:id'],
    manage,
    once,
  );
  router.on('PUT', '/research/sessions/:id/task-results', manage, once);
  router.on('POST', '/research/studies/:id/export', manage, once);

  const service = (): Research => {
    if (!deps.research) throw new ProblemError('dependency_unavailable');
    return deps.research;
  };
  const actor = (c: Context<AppEnv>, reason: string): ResearchActor => ({
    context: auditContextFrom(c, { permissionKey: RESEARCH_MANAGE, reason }),
    adminId: currentAdmin(c).adminId,
  });
  const write = <T extends { reason: string }>(c: Context<AppEnv>, input: T) => {
    const { reason, ...rest } = input;
    return { who: actor(c, reason), rest };
  };

  router.openapi(adminResearchStudiesListRoute, async (c) =>
    c.json({ items: await service().studies() } as never, 200),
  );
  router.openapi(adminResearchStudyRoute, async (c) =>
    c.json((await service().study(c.req.valid('param').id)) as never, 200),
  );
  router.openapi(adminResearchSummaryRoute, async (c) =>
    c.json((await service().summary(c.req.valid('param').id)) as never, 200),
  );
  router.openapi(adminResearchStudyCreateRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json((await service().createStudy(who, rest)) as never, 201);
  });
  router.openapi(adminResearchStudyPatchRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json((await service().updateStudy(who, c.req.valid('param').id, rest)) as never, 200);
  });

  router.openapi(adminResearchTasksListRoute, async (c) =>
    c.json({ items: await service().tasks(c.req.valid('param').id) } as never, 200),
  );
  router.openapi(adminResearchTaskCreateRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json((await service().createTask(who, c.req.valid('param').id, rest)) as never, 201);
  });
  router.openapi(adminResearchTaskPatchRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    const { id, taskId } = c.req.valid('param');
    return c.json((await service().updateTask(who, id, taskId, rest)) as never, 200);
  });

  router.openapi(adminResearchParticipantsListRoute, async (c) =>
    c.json({ items: await service().participants(c.req.valid('query').study_id) } as never, 200),
  );
  router.openapi(adminResearchParticipantCreateRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json((await service().createParticipant(who, rest)) as never, 201);
  });
  router.openapi(adminResearchParticipantPatchRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json(
      (await service().updateParticipant(who, c.req.valid('param').id, rest)) as never,
      200,
    );
  });

  router.openapi(adminResearchSessionsListRoute, async (c) =>
    c.json({ items: await service().sessions(c.req.valid('query').study_id) } as never, 200),
  );
  router.openapi(adminResearchSessionRoute, async (c) =>
    c.json((await service().session(c.req.valid('param').id)) as never, 200),
  );
  router.openapi(adminResearchSessionCreateRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json((await service().createSession(who, rest)) as never, 201);
  });
  router.openapi(adminResearchSessionPatchRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json(
      (await service().updateSession(who, c.req.valid('param').id, rest)) as never,
      200,
    );
  });
  router.openapi(adminResearchTaskResultsPutRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json(
      { items: await service().putTaskResults(who, c.req.valid('param').id, rest) } as never,
      200,
    );
  });

  router.openapi(adminResearchFindingsListRoute, async (c) =>
    c.json({ items: await service().findings(c.req.valid('query').study_id) } as never, 200),
  );
  router.openapi(adminResearchFindingCreateRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json((await service().createFinding(who, rest)) as never, 201);
  });
  router.openapi(adminResearchFindingPatchRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    return c.json(
      (await service().updateFinding(who, c.req.valid('param').id, rest)) as never,
      200,
    );
  });
  // P-0963: the study's CSV, queued for `exports.admin.build`.
  router.openapi(adminResearchExportRoute, async (c) => {
    const { who, rest } = write(c, c.req.valid('json'));
    const row = await service().queueExport(who, c.req.valid('param').id, rest.format);
    return c.json(exportItem(row) as never, 202);
  });
  return router;
};

import { ADMIN_CATALOGUE_TYPES, type AdminCatalogueType } from '@1minitman/contracts';
import {
  adminMarketLanguageGetRoute,
  adminMarketLanguageListRoute,
  adminMarketLanguagePatchRoute,
  adminOptionSetsRoute,
  catalogueRouteSet,
  memberOptionsRoute,
  ONBOARDING_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import type { MemberGuards } from '../../../platform/auth/member';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  callerFrom,
  type ApprovalActor,
  type ApprovalEngine,
} from '../../admin-access';
import { CATALOGUES, patchKind, type CatalogueDef } from '../domain/definitions';
import { BadCursorError, pageOptions, parseOptionType } from '../domain/member-options';
import type { CatalogueRepository, Refusal } from '../infrastructure/catalogue-repository';
import type { MemberOptionsSource } from '../infrastructure/member-options-repository';

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

type Body = Record<string, unknown> & { reason: string; approver_id?: string };

export interface CatalogueAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: CatalogueRepository;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

/** One refusal for every unwired call. */
const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));

/** Without a database, every catalogue route refuses (the document still lists them). */
const unwiredRepository: CatalogueRepository = {
  list: down,
  get: down,
  optionSets: down,
  create: down,
  update: down,
  currentEtag: down,
};
const unwiredApprovals: Pick<ApprovalEngine, 'request'> = { request: down };
const unwiredOptions: MemberOptionsSource = { load: down };

/** `/admin/v1/catalogues/*` [ADM A24]: list, read, create and change; never delete (rule 18). */
export const mountCatalogueAdminRoutes = (router: Router, deps: CatalogueAdminDeps): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const actorOf = (c: Context<AppEnv>): ApprovalActor => {
    const admin = currentAdmin(c);
    return { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId };
  };

  /** Asks for an approval-gated change; 202 with the request, or the refusal. */
  const ask = async (
    c: Context<AppEnv>,
    action: string,
    targetId: string | null,
    body: Body,
    change: Record<string, unknown>,
  ) => {
    const result = await approvals.request(actorOf(c), {
      action,
      targetId,
      change,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  };

  /** An approval-gated change of a row still at `etag`: 404, 412, or the request (202). */
  const askIfCurrent = async (
    c: Context<AppEnv>,
    d: CatalogueDef,
    id: string | number,
    etag: string,
    body: Body,
    change: Record<string, unknown>,
  ) => {
    const current = await repository.currentEtag(d, id);
    if (current === null) return refuse({ code: 'not_found' });
    if (current !== etag) {
      return refuse({
        code: 'precondition_failed',
        details: { detail: 'The resource changed since it was read.' },
      });
    }
    return ask(c, d.approval!.action, String(id), body, change);
  };

  /** The PATCH guard: the permission of the fields the body names (GAP-MOD02-16 decision 7). */
  const patchGuard = (d: CatalogueDef) =>
    createMiddleware<AppEnv>(async (c, next) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const approval = d.approval && patchKind(d, body) === 'approval';
      return guards.requireAdmin(approval ? d.approval!.permission : 'catalogues.manage')(c, next);
    });

  router.on('GET', '/catalogues/option-sets', guards.requireAdmin('catalogues.manage'));
  router.openapi(adminOptionSetsRoute, async (c) =>
    c.json({ items: await repository.optionSets() } as never, 200),
  );

  for (const type of ADMIN_CATALOGUE_TYPES) {
    const d = CATALOGUES[type];
    const routes = catalogueRouteSet[type as AdminCatalogueType];
    const base = `/catalogues/${type}`;
    const one = `${base}/:id`;
    router.on('GET', base, guards.requireAdmin('catalogues.manage'));
    router.on('GET', one, guards.requireAdmin('catalogues.manage'));
    router.on(
      'POST',
      base,
      guards.requireAdmin(d.createApproval?.permission ?? 'catalogues.manage'),
      idempotent(deps.idempotency),
    );
    router.on('PATCH', one, patchGuard(d), requireIfMatch(), idempotent(deps.idempotency));

    router.openapi(routes.list, async (c) => {
      const query = (c.req.valid('query' as never) ?? {}) as { set_key?: string };
      const items = await repository.list(d, query.set_key ? { setKey: query.set_key } : {});
      return c.json({ items } as never, 200);
    });

    router.openapi(routes.get, async (c) => {
      const { id } = c.req.valid('param') as { id: string | number };
      const row = await repository.get(d, id);
      if (!row) return refuse({ code: 'not_found' });
      setETag(c, row.etag);
      return c.json(row as never, 200);
    });

    router.openapi(routes.create, async (c) => {
      const { reason, approver_id, ...values } = c.req.valid('json') as Body;
      // One handler for both shapes of the route (201, or 202 through approval): the casts
      // stand in for the union of the two response maps, which TypeScript narrows to never.
      if (d.createApproval) {
        const body = { reason, approver_id } as Body;
        return (await ask(c, d.createApproval.action, null, body, values)) as never;
      }
      const context = auditContextFrom(c, { permissionKey: 'catalogues.manage', reason });
      const result = await repository.create(context, d, values);
      if (!result.ok) return refuse(result);
      setETag(c, result.row.etag);
      return c.json(result.row as never, 201) as never;
    });

    router.openapi(routes.patch, async (c) => {
      const { id } = c.req.valid('param') as { id: string | number };
      const body = c.req.valid('json') as Body;
      const { reason: _reason, approver_id: _approver, ...changes } = body;
      const kind = patchKind(d, body);
      if (kind === 'mixed') {
        return refuse({
          code: 'validation',
          details: {
            errors: [
              {
                path: '',
                code: 'invalid_format',
                message: `Change ${d.approval!.fields.join(', ')} on their own: they need approval`,
              },
            ],
          },
        });
      }
      const etag = expectedVersion(c);
      if (kind === 'approval') return askIfCurrent(c, d, id, etag, body, changes);
      const context = auditContextFrom(c, {
        permissionKey: 'catalogues.manage',
        reason: body.reason,
      });
      const result = await repository.update(context, d, id, changes, etag);
      if (!result.ok) return refuse(result);
      setETag(c, result.row.etag);
      return c.json(result.row as never, 200);
    });
  }

  // `/config/markets/languages` (GAP-MOD02-30, TRX-027): the same rows under `config.markets`,
  // where only `is_app_locale` changes, through the same approval as the catalogue's.
  const languages = CATALOGUES.languages;
  router.on('GET', '/config/markets/languages', guards.requireAdmin('config.markets'));
  router.on('GET', '/config/markets/languages/:code', guards.requireAdmin('config.markets'));
  router.on(
    'PATCH',
    '/config/markets/languages/:code',
    guards.requireAdmin('config.markets'),
    requireIfMatch(),
    idempotent(deps.idempotency),
  );
  router.openapi(adminMarketLanguageListRoute, async (c) =>
    c.json({ items: await repository.list(languages) } as never, 200),
  );
  router.openapi(adminMarketLanguageGetRoute, async (c) => {
    const { code } = c.req.valid('param');
    const row = await repository.get(languages, code);
    if (!row) return refuse({ code: 'not_found' });
    setETag(c, row.etag);
    return c.json(row as never, 200);
  });
  router.openapi(adminMarketLanguagePatchRoute, async (c) => {
    const { code } = c.req.valid('param');
    const body = c.req.valid('json');
    return askIfCurrent(c, languages, code, expectedVersion(c), body, {
      is_app_locale: body.is_app_locale,
    });
  });
  return router;
};

/** `GET /v1/options/{type}` (MOD-02-API-07; GAP-MOD02-16 decisions 2–5). */
export const mountMemberOptionRoutes = (
  router: Router,
  deps: { guards: MemberGuards; source?: MemberOptionsSource },
): Router => {
  const source = deps.source ?? unwiredOptions;
  // C2 and C3 read these during sign-up (GAP-MOD03-62).
  router.on(
    'GET',
    '/options/:type',
    deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES }),
  );
  router.openapi(memberOptionsRoute, async (c) => {
    const { type } = c.req.valid('param');
    const query = c.req.valid('query');
    const target = parseOptionType(type);
    if (!target) return refuse({ code: 'not_found' });
    const loaded = await source.load(target);
    if (!loaded) return refuse({ code: 'not_found' });
    try {
      const page = pageOptions(type, target, loaded.rows, query, (row) => {
        // `ascii_name` and `popularity` serve search and order only; they are not served.
        const { ascii_name: _ascii, popularity: _popularity, ...item } = row;
        return item;
      });
      return c.json({ type, ...(loaded.set ? { set: loaded.set } : {}), ...page } as never, 200);
    } catch (error) {
      if (error instanceof BadCursorError) {
        return refuse({
          code: 'validation',
          details: { errors: [{ path: 'cursor', code: 'invalid_format', message: error.message }] },
        });
      }
      throw error;
    }
  });
  return router;
};

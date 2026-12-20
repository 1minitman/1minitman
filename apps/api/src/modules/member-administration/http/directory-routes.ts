import {
  adminMemberDirectoryRoute,
  adminMemberExportRoute,
  adminMemberSearchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import type { MemberSearchQuery } from '@1minitman/contracts';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import type { DirectoryFilters } from '../domain/directory';
import { isContactShaped } from '../domain/masking';
import { DIRECTORY_PERMISSION, type MemberDirectory } from '../infrastructure/directory-store';
import {
  MEMBER_EXPORT_ACTION,
  MEMBER_EXPORT_PERMISSION,
} from '../infrastructure/member-export-executor';

// `/admin/v1/members` (MOD-05-API-02, P-0396; plan §4.1; TRX-026, TRX-211; GAP-MOD05-08): the
// A09 directory, and "export selected" as an approval request through MOD-01's engine.

export interface DirectoryRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): each route refuses with 503 after its guard. */
  directory?: MemberDirectory;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredDirectory: MemberDirectory = { list: down, allInScope: down };
const unwiredApprovals: Pick<ApprovalEngine, 'request'> = { request: down };

// Neither refusal repeats the query (GAP-MOD05-18): only the field and why.
const notInUrl = () =>
  new ProblemError('validation', {
    errors: [
      {
        path: 'q',
        code: 'invalid_format',
        message: 'Search an e-mail or phone with POST /admin/v1/members/search.',
      },
    ],
  });
const notIdentifier = () =>
  new ProblemError('validation', {
    errors: [
      {
        path: 'q',
        code: 'invalid_format',
        message: 'An e-mail or phone; search nicknames and ids with GET /admin/v1/members.',
      },
    ],
  });

const actorOf = (c: Context<AppEnv>, permissionKey: string) => {
  const admin = currentAdmin(c);
  const context = auditContextFrom(c, { permissionKey });
  const caller =
    context.actorKind === 'admin'
      ? {
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
          requestId: context.requestId,
        }
      : { ip: null, userAgent: null };
  return { caller, adminId: admin.adminId, sessionId: admin.sessionId };
};

export const mountMemberDirectoryRoutes = (router: Router, deps: DirectoryRoutesDeps): Router => {
  const directory = deps.directory ?? unwiredDirectory;
  const approvals = deps.approvals ?? unwiredApprovals;

  // `scoped`: a country- or city-scoped grant passes the guard; the list keeps to its scopes in
  // the query (rule 2), and the export refuses a member outside them with 404.
  router.on('GET', '/members', deps.guards.requireAdmin(DIRECTORY_PERMISSION, { scoped: true }));
  router.on(
    'POST',
    '/members/search',
    deps.guards.requireAdmin(DIRECTORY_PERMISSION, { scoped: true }),
  );
  router.on(
    'POST',
    '/members/exports',
    deps.guards.requireAdmin(MEMBER_EXPORT_PERMISSION, { scoped: true }),
    idempotent(deps.idempotency),
  );

  /** The directory's answer for one search: `q` already checked by the route (GAP-MOD05-18). */
  const answer = async (c: Context<AppEnv>, query: MemberSearchQuery, q: string | undefined) => {
    const filters: DirectoryFilters = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.role ? { role: query.role } : {}),
      ...(query.plan ? { plan: query.plan } : {}),
      ...(query.verified !== undefined ? { verified: query.verified } : {}),
      ...(query.country ? { country: query.country } : {}),
      ...(query.city ? { city: query.city } : {}),
      ...(query.signup_path ? { signupPath: query.signup_path } : {}),
      ...(query.onboarding_step ? { onboardingStep: query.onboarding_step } : {}),
      ...(query.signed_up_from ? { signedUpFrom: new Date(query.signed_up_from) } : {}),
      ...(query.signed_up_to ? { signedUpTo: new Date(query.signed_up_to) } : {}),
      ...(query.last_active_from ? { lastActiveFrom: new Date(query.last_active_from) } : {}),
      ...(query.last_active_to ? { lastActiveTo: new Date(query.last_active_to) } : {}),
      ...(query.restriction ? { restriction: query.restriction } : {}),
      ...(query.open_reports !== undefined ? { openReports: query.open_reports } : {}),
      ...(query.deletion_pending !== undefined ? { deletionPending: query.deletion_pending } : {}),
      ...(query.gender ? { gender: query.gender } : {}),
      ...(query.intention ? { intention: query.intention } : {}),
    };
    return directory.list(
      auditContextFrom(c, { permissionKey: DIRECTORY_PERMISSION }),
      currentAdmin(c).adminId,
      {
        query: {
          limit: query.limit,
          sort: query.sort,
          ...(query.cursor ? { cursor: query.cursor } : {}),
        },
        ...(q ? { q } : {}),
        filters,
      },
    );
  };

  router.openapi(adminMemberDirectoryRoute, async (c) => {
    const { q, ...query } = c.req.valid('query');
    // GAP-MOD05-18: a full e-mail or phone never travels in a URL; the POST searches it.
    if (q !== undefined && isContactShaped(q)) throw notInUrl();
    return c.json((await answer(c, query, q)) as never, 200);
  });

  router.openapi(adminMemberSearchRoute, async (c) => {
    const { q } = c.req.valid('json');
    // Contact-shaped queries only: nicknames and ids are GET searches. Part of an address or
    // number is searched (and matches no one, rule 4) but, like the GET, not audited.
    if (!isContactShaped(q)) throw notIdentifier();
    const page = await answer(c, c.req.valid('query'), q);
    c.header('Cache-Control', 'no-store');
    return c.json(page as never, 200);
  });

  router.openapi(adminMemberExportRoute, async (c) => {
    const { member_ids, reason, approver_id } = c.req.valid('json');
    // Rule 2: every member in the requester's scope, and still a member; else 404 for all of it,
    // so which of them is outside cannot be probed.
    if (
      !(await directory.allInScope(currentAdmin(c).adminId, MEMBER_EXPORT_PERMISSION, member_ids))
    ) {
      throw new ProblemError('not_found');
    }
    const result = await approvals.request(actorOf(c, MEMBER_EXPORT_PERMISSION), {
      action: MEMBER_EXPORT_ACTION,
      targetId: null,
      change: { member_ids: [...member_ids].sort() },
      reason,
      ...(approver_id ? { approverId: approver_id } : {}),
    });
    if (!result.ok)
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    return c.json(approvalAccepted(result), 202);
  });

  return router;
};

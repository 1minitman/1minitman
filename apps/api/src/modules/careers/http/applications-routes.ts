import {
  adminApplicationCvRoute,
  adminApplicationListRoute,
  adminApplicationPatchRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import { isCursorInstant } from '../../cms/infrastructure/cms-store';
import type { ApplicationsStore } from '../infrastructure/applications-store';

// The admin's job applications (MOD-15-API-09 part a, P-0859; TRX-633; [ADM A29]; MOD-15 rule
// 20), the list under `applications.read`, an edit and the CV under `applications.manage`. An edit takes a reason, an `Idempotency-Key` and `If-Match`;
// opening a CV takes a reason and is audited as a reveal.

export interface ApplicationsAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: ApplicationsStore;
}

const READ = 'applications.read';
/** Status and notes edits and the CV reveal (coordinator ruling of 24 Dec 2026). */
const MANAGE = 'applications.manage';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const encodeCursor = (createdAt: string, id: string) =>
  Buffer.from(JSON.stringify({ l: 'job_applications', v: [createdAt, id] }), 'utf8').toString(
    'base64url',
  );
const decodeCursor = (cursor: string | undefined) => {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === 'job_applications' && Array.isArray(parsed.v) && parsed.v.length === 2) {
      const [createdAt, id] = parsed.v as unknown[];
      if (
        typeof createdAt === 'string' &&
        isCursorInstant(createdAt) &&
        typeof id === 'string' &&
        UUID.test(id)
      ) {
        return { createdAt, id };
      }
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });
};

export const mountApplicationsAdminRoutes = (router: Router, deps: ApplicationsAdminDeps) => {
  const { guards } = deps;
  const write = idempotent(deps.idempotency);
  const need = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };

  router.on('GET', '/cms/careers/:id/applications', guards.requireAdmin(READ));
  router.openapi(adminApplicationListRoute, async (c) => {
    const query = c.req.valid('query');
    const after = decodeCursor(query.cursor);
    const page = await need().list(c.req.valid('param').id, {
      limit: query.limit,
      ...(query.status ? { status: query.status } : {}),
      ...(after ? { after } : {}),
    });
    if (!page) throw new ProblemError('not_found');
    return c.json(
      {
        items: page.items,
        next_cursor: page.next ? encodeCursor(page.next.createdAt, page.next.id) : null,
        prev_cursor: null,
        has_more: page.next !== null,
      } as never,
      200,
    );
  });

  router.on('PATCH', '/cms/applications/:id', guards.requireAdmin(MANAGE), requireIfMatch(), write);
  router.openapi(adminApplicationPatchRoute, async (c) => {
    const { reason, ...change } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: MANAGE, reason });
    const row = await need().patch(context, c.req.valid('param').id, expectedVersion(c), change);
    setETag(c, row.version);
    return c.json(row as never, 200);
  });

  router.on('POST', '/cms/applications/:id/cv', guards.requireAdmin(MANAGE), write);
  router.openapi(adminApplicationCvRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: MANAGE, reason });
    const cv = await need().openCv(context, c.req.valid('param').id);
    c.header('Cache-Control', 'no-store');
    return c.json({ url: cv.url, expires_at: cv.expiresAt.toISOString() } as never, 200);
  });
  return router;
};

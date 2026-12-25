import {
  adminSupportEscalateRoute,
  adminSupportMergeRoute,
  adminSupportNoteRoute,
  adminSupportPatchRoute,
  adminSupportQueueRoute,
  adminSupportReplyRoute,
  adminSupportTicketRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { createCursorCodec } from '../../../platform/pagination';
import { auditContextFrom, type Scope } from '../../admin-access';
import { SAFETY_TICKET_PERMISSION } from '../domain/safety-visibility';
import type {
  AdminActor,
  AdminReader,
  AdminSupportStore,
} from '../infrastructure/admin-support-store';

// `/admin/v1/support/tickets` (MOD-14-API-03, P-0546; ADM A27; plan §4.1; TRX-331). Every route
// admits `support.tickets`, or `cases.read` for safety-channel tickets only (rule 10, P-0641,
// GAP-MOD14-53); both scopes are read per request and the store filters by them: a safety ticket
// under a covering `cases.read` scope, any other under `support.tickets`'. Outside them a ticket
// answers 404 (rule 2). An admin with neither is refused as before: 403 `permission`
// naming `support.tickets`, the route's documented permission.

export const SUPPORT_PERMISSION = 'support.tickets';
export const ADMIN_SUPPORT_PAGE = 50;
/**
 * P-1007 (TRX-783): the A27 queue's page, admin-managed within 1..100 (STD-06 over MOD-00 §3.4,
 * D1; the contract caps nothing here); the constant is the fallback.
 */
export const ADMIN_SUPPORT_PAGE_SETTINGS = {
  'support.admin_page_size': { fallback: ADMIN_SUPPORT_PAGE, min: 1, max: 100 },
} as const;

export interface AdminSupportRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). Wired with the store. */
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent, or without `scopesOf` (documents, other modules' tests): every route answers 503. */
  store?: AdminSupportStore;
  /** `support.admin_page_size`, read per request (P-1007); else ADMIN_SUPPORT_PAGE. */
  pageSize?: () => number;
}

/** The queue's cursor: `priority:microseconds` as the key (rule 12's order), the id as the tie. */
const codec = createCursorCodec({
  list: 'admin.support_tickets',
  sort: 'priority:desc',
  kind: 'text',
});

const decodeAfter = (cursor: string | undefined) => {
  const position = codec.decode(cursor);
  if (!position) return undefined;
  const match = /^([1-5]):(-?\d{1,19})$/.exec(position.key);
  if (!match) {
    throw new ProblemError('validation', {
      errors: [
        { path: 'cursor', code: 'invalid_format', message: 'Cursor is not valid for this list' },
      ],
    });
  }
  return { priority: Number(match[1]), at: match[2]!, id: position.id };
};

export const mountAdminSupportRoutes = (router: Router, deps: AdminSupportRoutesDeps): Router => {
  const wired = () => {
    if (!deps.store || !deps.scopesOf) throw new ProblemError('dependency_unavailable');
    return { store: deps.store, scopesOf: deps.scopesOf };
  };
  const need = (): AdminSupportStore => wired().store;
  // Scoped: a country agent holds `support.tickets` (or `cases.read`) here, and the store filters by
  // the member's country (rule 2). Unscoped, the guard would admit only global admins.
  // `support.tickets` last: the refusal of an admin holding neither names it, as before.
  const guard = requireAnyAdmin(deps.guards, [SAFETY_TICKET_PERMISSION, SUPPORT_PERMISSION], {
    scoped: true,
  });
  const writeGuards = [guard, idempotent(deps.idempotency)] as const;
  router.on('GET', ['/support/tickets', '/support/tickets/:id'], guard);
  router.on(
    'POST',
    [
      '/support/tickets/:id/messages',
      '/support/tickets/:id/notes',
      '/support/tickets/:id/merge',
      '/support/tickets/:id/escalate',
    ],
    ...writeGuards,
  );
  router.on('PATCH', '/support/tickets/:id', guard, requireIfMatch(), writeGuards[1]);

  const reader = async (c: Context<AppEnv>): Promise<AdminReader> => {
    const { adminId } = currentAdmin(c);
    const { scopesOf } = wired();
    const [scopes, caseScopes] = await Promise.all([
      scopesOf(adminId, SUPPORT_PERMISSION),
      scopesOf(adminId, SAFETY_TICKET_PERMISSION),
    ]);
    return { adminId, scopes, caseScopes };
  };
  // Each audit row names the permission its ticket needs (`ticketPermission`); the context's key,
  // the fallback, is one the admin holds.
  const actor = async (c: Context<AppEnv>): Promise<AdminActor> => {
    const read = await reader(c);
    const permissionKey = read.scopes.length > 0 ? SUPPORT_PERMISSION : SAFETY_TICKET_PERMISSION;
    return { ...read, context: auditContextFrom(c, { permissionKey }) };
  };

  router.openapi(adminSupportQueueRoute, async (c) => {
    const query = c.req.valid('query');
    const after = decodeAfter(query.cursor);
    const size = deps.pageSize?.() ?? ADMIN_SUPPORT_PAGE;
    const rows = await need().queue(
      await reader(c as unknown as Context<AppEnv>),
      {
        ...(query.status ? { status: query.status } : {}),
        ...(query.assigned ? { assigned: query.assigned } : {}),
        ...(query.channel ? { channel: query.channel } : {}),
        ...(query.priority ? { priority: query.priority } : {}),
        ...(after ? { after } : {}),
      },
      size,
    );
    const items = rows.slice(0, size);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(({ position: _position, ...item }) => item),
        next_cursor:
          rows.length > size && last
            ? codec.encode({ key: last.position, id: last.id, toward: 'next' })
            : null,
      } as never,
      200,
    );
  });

  router.openapi(adminSupportTicketRoute, async (c) => {
    const found = await need().detail(
      await reader(c as unknown as Context<AppEnv>),
      c.req.valid('param').id,
    );
    if (!found) throw new ProblemError('not_found');
    setETag(c as unknown as Context<AppEnv>, found.version);
    return c.json({ ...found.ticket, ...found.member, messages: found.messages } as never, 200);
  });

  router.openapi(adminSupportReplyRoute, async (c) => {
    const message = await need().reply(
      await actor(c as unknown as Context<AppEnv>),
      c.req.valid('param').id,
      c.req.valid('json').body,
    );
    return c.json(message as never, 201);
  });

  router.openapi(adminSupportNoteRoute, async (c) => {
    const note = await need().note(
      await actor(c as unknown as Context<AppEnv>),
      c.req.valid('param').id,
      c.req.valid('json').body,
    );
    return c.json(note as never, 201);
  });

  router.openapi(adminSupportPatchRoute, async (c) => {
    const body = c.req.valid('json');
    const { ticket, version } = await need().patch(
      await actor(c as unknown as Context<AppEnv>),
      c.req.valid('param').id,
      expectedVersion(c as unknown as Context<AppEnv>),
      {
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.priority !== undefined ? { priority: body.priority } : {}),
        ...(body.assigned_admin_id !== undefined
          ? { assigned_admin_id: body.assigned_admin_id }
          : {}),
        ...(body.topic_key !== undefined ? { topic_key: body.topic_key } : {}),
      },
    );
    setETag(c as unknown as Context<AppEnv>, version);
    return c.json(ticket as never, 200);
  });

  router.openapi(adminSupportMergeRoute, async (c) => {
    const target = await need().merge(
      await actor(c as unknown as Context<AppEnv>),
      c.req.valid('param').id,
      c.req.valid('json').target_id,
    );
    return c.json(target as never, 200);
  });

  router.openapi(adminSupportEscalateRoute, async (c) => {
    const escalated = await need().escalate(
      await actor(c as unknown as Context<AppEnv>),
      c.req.valid('param').id,
    );
    return c.json(escalated as never, 201);
  });

  return router;
};

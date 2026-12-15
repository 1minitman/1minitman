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
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { createCursorCodec } from '../../../platform/pagination';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { AdminActor, AdminSupportStore } from '../infrastructure/admin-support-store';

// `/admin/v1/support/tickets` (MOD-14-API-03, P-0546; ADM A27; plan §4.1; TRX-331). Every route
// is `support.tickets`, its scope read per request; outside it a ticket answers 404 (rule 2).

export const SUPPORT_PERMISSION = 'support.tickets';
export const ADMIN_SUPPORT_PAGE = 50;

export interface AdminSupportRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). Wired with the store. */
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent, or without `scopesOf` (documents, other modules' tests): every route answers 503. */
  store?: AdminSupportStore;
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
  // Scoped: a country agent holds `support.tickets` here, and the store filters by the member's
  // country (rule 2). Unscoped, the guard would admit only global admins.
  const guard = deps.guards.requireAdmin(SUPPORT_PERMISSION, { scoped: true });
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
  router.on('PATCH', '/support/tickets/:id', guard, requireIfMatch());

  const reader = async (c: Context<AppEnv>) => {
    const { adminId } = currentAdmin(c);
    return { adminId, scopes: await wired().scopesOf(adminId, SUPPORT_PERMISSION) };
  };
  const actor = async (c: Context<AppEnv>): Promise<AdminActor> => ({
    ...(await reader(c)),
    context: auditContextFrom(c, { permissionKey: SUPPORT_PERMISSION }),
  });

  router.openapi(adminSupportQueueRoute, async (c) => {
    const query = c.req.valid('query');
    const after = decodeAfter(query.cursor);
    const rows = await need().queue(
      await reader(c as unknown as Context<AppEnv>),
      {
        ...(query.status ? { status: query.status } : {}),
        ...(query.assigned ? { assigned: query.assigned } : {}),
        ...(query.channel ? { channel: query.channel } : {}),
        ...(query.priority ? { priority: query.priority } : {}),
        ...(after ? { after } : {}),
      },
      ADMIN_SUPPORT_PAGE,
    );
    const items = rows.slice(0, ADMIN_SUPPORT_PAGE);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(({ position: _position, ...item }) => item),
        next_cursor:
          rows.length > ADMIN_SUPPORT_PAGE && last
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
    return c.json({ ...found.ticket, messages: found.messages } as never, 200);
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

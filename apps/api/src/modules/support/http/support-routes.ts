import {
  feedbackCreateRoute,
  supportMessageCreateRoute,
  supportMessageListRoute,
  supportTicketCreateRoute,
  supportTicketListRoute,
  supportTicketReadRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { createCursorCodec } from '../../../platform/pagination';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { Position, SupportStore } from '../infrastructure/support-store';

// `/v1/support` and `/v1/feedback` (MOD-14-API-02, P-0544; plan §4.1, rules 4–8; TRX-329). Signed-in
// members only; another member's ticket answers 404 (rule 6), in the database as well (0139, 0143).
// A member's support messages (a new ticket's first one and each reply) count against
// `support.messages`, and feedback against `feedback.send`, per account (plan §4.1's 429;
// GAP-MOD14-09; P-0684). The values are the owner's to seed: with no row, the platform limiter
// logs the missing policy and lets the request through.

export interface SupportRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  /** Absent (documents, other modules' tests): every route answers 503. */
  store?: SupportStore;
}

/** `rate_limit_policies` keys (GAP-MOD14-09; the owner seeds their values). */
export const SUPPORT_MESSAGES_POLICY = 'support.messages';
export const FEEDBACK_SEND_POLICY = 'feedback.send';

export const SUPPORT_TICKET_PAGE = 25;
export const SUPPORT_MESSAGE_PAGE = 50;

const ticketCursor = createCursorCodec({
  list: 'member.support_tickets',
  sort: 'created_at:desc',
  kind: 'timestamp',
});
const messageCursor = createCursorCodec({
  list: 'member.support_messages',
  sort: 'created_at:desc',
  kind: 'timestamp',
});

const position = (decoded: { key: string; id: string } | undefined): Position | undefined =>
  decoded ? { at: decoded.key, id: decoded.id } : undefined;

const page = <T extends { id: string; position: string }>(
  rows: T[],
  size: number,
  codec: typeof ticketCursor,
) => {
  const items = rows.slice(0, size);
  const last = items.at(-1);
  return {
    items: items.map(({ position: _position, ...item }) => item),
    next_cursor:
      rows.length > size && last
        ? codec.encode({ key: last.position, id: last.id, toward: 'next' })
        : null,
  };
};

export const mountSupportRoutes = (router: Router, deps: SupportRoutesDeps): Router => {
  const need = (): SupportStore => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };
  const member = deps.guards.requireMember();
  router.use('/support/tickets', member);
  router.use('/support/tickets/*', member);
  router.use('/feedback', member);
  // After the guard, so the account scope counts the signed-in member.
  const messages = rateLimit(deps.rateLimits, SUPPORT_MESSAGES_POLICY);
  router.on('POST', '/support/tickets', messages);
  router.on('POST', '/support/tickets/:id/messages', messages);
  router.on('POST', '/feedback', rateLimit(deps.rateLimits, FEEDBACK_SEND_POLICY));

  router.openapi(supportTicketCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const created = await need().open(currentMember(c).memberId, {
      clientId: body.client_id,
      body: body.body,
      ...(body.topic_key ? { topicKey: body.topic_key } : {}),
      ...(body.help_article_id ? { helpArticleId: body.help_article_id } : {}),
      ...(body.quick_topic ? { quickTopic: body.quick_topic } : {}),
    });
    return c.json(created as never, 201);
  });

  router.openapi(supportTicketListRoute, async (c) => {
    const after = position(ticketCursor.decode(c.req.valid('query').cursor));
    const rows = await need().tickets(currentMember(c).memberId, after, SUPPORT_TICKET_PAGE);
    return c.json(page(rows, SUPPORT_TICKET_PAGE, ticketCursor) as never, 200);
  });

  router.openapi(supportMessageListRoute, async (c) => {
    const after = position(messageCursor.decode(c.req.valid('query').cursor));
    const rows = await need().messages(
      currentMember(c).memberId,
      c.req.valid('param').id,
      after,
      SUPPORT_MESSAGE_PAGE,
    );
    return c.json(page(rows, SUPPORT_MESSAGE_PAGE, messageCursor) as never, 200);
  });

  router.openapi(supportMessageCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const message = await need().reply(currentMember(c).memberId, c.req.valid('param').id, {
      clientId: body.client_id,
      body: body.body,
      ...(body.quick_topic ? { quickTopic: body.quick_topic } : {}),
    });
    return c.json(message as never, 201);
  });

  router.openapi(supportTicketReadRoute, async (c) => {
    await need().markRead(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });

  router.openapi(feedbackCreateRoute, async (c) => {
    const body = c.req.valid('json');
    await need().feedback(currentMember(c).memberId, {
      clientId: body.client_id,
      rating: body.rating,
      ...(body.text ? { text: body.text } : {}),
      ...(body.screen_code ? { screenCode: body.screen_code } : {}),
      ...(body.platform ? { platform: body.platform } : {}),
      ...(body.app_version ? { appVersion: body.app_version } : {}),
    });
    return c.body(null, 204);
  });

  return router;
};

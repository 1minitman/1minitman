import { createRoute, z } from '@hono/zod-openapi';
import {
  FeedbackCreateSchema,
  SupportCursorQuerySchema,
  SupportMessageCreateSchema,
  SupportMessagePageSchema,
  SupportMessageSchema,
  SupportTicketCreatedSchema,
  SupportTicketCreateSchema,
  SupportTicketPageSchema,
} from '../schemas/support';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// `/v1/support` and `/v1/feedback` (MOD-14-API-02, P-0544; MOD-14 plan §4.1, rules 4–8; TRX-329).

const TAG = 'Support';
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const TICKET = z.object({ id: z.uuid() });
const common = {
  tags: [TAG],
  security: MEMBER_TOKEN_SECURITY,
  // The policy column names a seeded row only (openapi.test.ts), and the owner seeds the values
  // (GAP-MOD14-09), so it stays null; the POSTs that count against `support.messages` or
  // `feedback.send` declare their 429 themselves, as `/v1/events` does (P-0684).
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const supportTicketCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets',
  summary: 'Write to support',
  description:
    "The member's open in-app chat ticket takes the message (`reused`); otherwise a ticket opens " +
    'with its first-reply target (rule 4). Either way it then waits for an agent (rule 8). A repeat ' +
    'of `client_id` answers the original; the same id for another kind of write answers 409.',
  request: { body: { content: json(SupportTicketCreateSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'idempotency_key_reused',
      'rate_limited',
    ),
    201: { description: 'The ticket and the message.', content: json(SupportTicketCreatedSchema) },
  },
});

export const supportTicketListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/support/tickets',
  summary: 'My support tickets',
  request: { query: SupportCursorQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation'),
    200: {
      description: "The member's tickets, newest first.",
      content: json(SupportTicketPageSchema),
    },
  },
});

export const supportMessageListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/support/tickets/{id}/messages',
  summary: 'A ticket’s messages',
  description:
    "The member's own ticket only (another's answers 404, rule 6); never an internal note (rule 5); " +
    'an agent shows by their support-facing name only (rule 7).',
  request: { params: TICKET, query: SupportCursorQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found'),
    200: { description: 'Newest first.', content: json(SupportMessagePageSchema) },
  },
});

export const supportMessageCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets/{id}/messages',
  summary: 'Reply to support',
  description:
    'The ticket then waits for an agent (rule 8); a solved ticket reopens (TRX-329). A closed or ' +
    'merged ticket answers 409 `ticket_closed`; another member’s 404.',
  request: { params: TICKET, body: { content: json(SupportMessageCreateSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'ticket_closed',
      'idempotency_key_reused',
      'rate_limited',
    ),
    201: { description: 'The message.', content: json(SupportMessageSchema) },
  },
});

export const supportTicketReadRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets/{id}/read',
  summary: 'Mark a ticket’s replies read',
  description: 'Marks the ticket\'s agent replies read ("Seen" in A27; GAP-MOD14-02, TRX-037).',
  request: { params: TICKET },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found'),
    204: { description: 'Marked.' },
  },
});

export const feedbackCreateRoute = createRoute({
  ...common,
  tags: ['Feedback'],
  method: 'post',
  path: '/feedback',
  summary: 'Send feedback',
  description:
    'A 1–5 rating and up to 500 characters (H1). A repeat of `client_id` changes nothing.',
  request: { body: { content: json(FeedbackCreateSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'idempotency_key_reused',
      'rate_limited',
    ),
    204: { description: 'Recorded.' },
  },
});

import { z } from '@hono/zod-openapi';
import { CursorSchema } from './primitives';

// Member support (MOD-14-API-02, P-0544; MOD-14 plan §4.1, rules 4–8; TRX-329). H1B: the member's
// in-app chat with support, and H1 feedback. Internal notes never reach a member (rule 5): no route
// or event here carries one. A write carries the client's own `client_id` (STD-15): a repeat
// answers the original.

export const TICKET_STATUSES = [
  'open',
  'pending_member',
  'pending_agent',
  'solved',
  'closed',
] as const;
export const TICKET_CHANNELS = ['in_app_chat', 'email', 'web_form', 'feedback', 'safety'] as const;

export const SupportTicketSchema = z
  .object({
    id: z.uuid(),
    /** `S-n`. */
    public_ref: z.string(),
    channel: z.enum(TICKET_CHANNELS),
    status: z.enum(TICKET_STATUSES),
    topic_key: z.string().nullable(),
    help_article_id: z.uuid().nullable(),
    /** Agent replies not yet read. */
    unread: z.number().int(),
    created_at: z.iso.datetime({ offset: true }),
    updated_at: z.iso.datetime({ offset: true }),
  })
  .openapi('SupportTicket');

export const SupportTicketPageSchema = z
  .object({
    /** Newest first, 25 a page. */
    items: z.array(SupportTicketSchema),
    next_cursor: z.string().nullable(),
  })
  .openapi('SupportTicketPage');

export const SupportMessageSchema = z
  .object({
    id: z.uuid(),
    author_kind: z.enum(['member', 'agent', 'system']),
    /** The agent's support-facing name only (rule 7); null for the member and the system. */
    agent_display_name: z.string().nullable(),
    body: z.string(),
    quick_topic: z.string().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    read_by_member_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .openapi('SupportMessage');

export const SupportMessagePageSchema = z
  .object({
    /** Newest first, 50 a page; never an internal note. */
    items: z.array(SupportMessageSchema),
    next_cursor: z.string().nullable(),
  })
  .openapi('SupportMessagePage');

export const SupportCursorQuerySchema = z
  .object({ cursor: CursorSchema.optional() })
  .openapi('SupportCursorQuery');

const body = z.string().trim().min(1).max(4000);
/** A topic key for now (the topic list is GAP-MOD14-20). */
const quickTopic = z.string().trim().min(1).max(60).optional();

export const SupportTicketCreateSchema = z
  .strictObject({
    client_id: z.uuid(),
    /** The first message. */
    body,
    topic_key: z.string().trim().min(1).max(60).optional(),
    help_article_id: z.uuid().optional(),
    quick_topic: quickTopic,
  })
  .openapi('SupportTicketCreate');

export const SupportTicketCreatedSchema = z
  .object({
    ticket: SupportTicketSchema,
    message: SupportMessageSchema,
    /** True when the member's open chat ticket took the message. */
    reused: z.boolean(),
  })
  .openapi('SupportTicketCreated');

export const SupportMessageCreateSchema = z
  .strictObject({ client_id: z.uuid(), body, quick_topic: quickTopic })
  .openapi('SupportMessageCreate');

export const FeedbackCreateSchema = z
  .strictObject({
    client_id: z.uuid(),
    rating: z.number().int().min(1).max(5),
    text: z.string().trim().max(500).optional(),
    screen_code: z.string().trim().min(1).max(60).optional(),
    platform: z.enum(['ios', 'android', 'web']).optional(),
    app_version: z.string().trim().min(1).max(40).optional(),
  })
  .openapi('FeedbackCreate');

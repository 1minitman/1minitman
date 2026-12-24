import { z } from '@hono/zod-openapi';
import { AppLocaleSchema, CursorSchema } from './primitives';
import { TICKET_CHANNELS, TICKET_STATUSES } from './support';

// The support inbox for staff (MOD-14-API-03, P-0546; ADM A27; MOD-14 plan §4.1, rules 5, 8–12;
// TRX-331). `support.tickets`, scoped by the ticket member's country (404 outside scope). Agents
// reply as their `display_name`; internal notes stay among staff (rule 5).

export const AdminSupportQueueQuerySchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    /** `me`, `none`, or an admin id. */
    assigned: z.union([z.enum(['me', 'none']), z.uuid()]).optional(),
    channel: z.enum(TICKET_CHANNELS).optional(),
    priority: z.coerce.number().int().min(1).max(5).optional(),
    cursor: CursorSchema.optional(),
  })
  .openapi('AdminSupportQueueQuery');

export const AdminSupportTicketSchema = z
  .object({
    id: z.uuid(),
    public_ref: z.string(),
    member_id: z.uuid().nullable(),
    /** A contact's address, masked (`j***@example.com`); null for a member's ticket. */
    contact_email_masked: z.string().nullable(),
    channel: z.enum(TICKET_CHANNELS),
    status: z.enum(TICKET_STATUSES),
    /** 1–5, higher is more urgent (rule 12). */
    priority: z.number().int(),
    topic_key: z.string().nullable(),
    subject: z.string().nullable(),
    assigned_admin_id: z.uuid().nullable(),
    merged_into_id: z.uuid().nullable(),
    /** The last member (or website visitor) message, for "waiting since". */
    last_member_message_at: z.iso.datetime({ offset: true }).nullable(),
    reply_due_at: z.iso.datetime({ offset: true }).nullable(),
    first_response_at: z.iso.datetime({ offset: true }).nullable(),
    solved_at: z.iso.datetime({ offset: true }).nullable(),
    created_at: z.iso.datetime({ offset: true }),
    updated_at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminSupportTicket');

export const AdminSupportQueueSchema = z
  .object({
    /** Priority first, then oldest (rule 12); 50 a page. */
    items: z.array(AdminSupportTicketSchema),
    next_cursor: z.string().nullable(),
  })
  .openapi('AdminSupportQueue');

export const AdminSupportMessageSchema = z
  .object({
    id: z.uuid(),
    /** `visitor`: a website visitor's message, routed from the contact or safety form. */
    author_kind: z.enum(['member', 'agent', 'system', 'visitor']),
    author_admin_id: z.uuid().nullable(),
    agent_display_name: z.string().nullable(),
    body: z.string(),
    quick_topic: z.string().nullable(),
    is_internal_note: z.boolean(),
    read_by_member_at: z.iso.datetime({ offset: true }).nullable(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminSupportMessage');

export const AdminSupportTicketDetailSchema = z
  .object({
    ...AdminSupportTicketSchema.shape,
    /**
     * The member's nickname and app locale, for a reply macro (P-0761, GAP-MOD14-62): the console
     * fills `{nickname}` and picks the text's locale. Null for a contact with no member, and for a
     * member whose account is deleted.
     */
    member_nickname: z.string().nullable(),
    member_locale: AppLocaleSchema.nullable(),
    /** Oldest first, notes included (staff only). */
    messages: z.array(AdminSupportMessageSchema),
  })
  .openapi('AdminSupportTicketDetail');

export const AdminSupportReplySchema = z
  .strictObject({ body: z.string().trim().min(1).max(4000) })
  .openapi('AdminSupportReply');

export const AdminSupportPatchSchema = z
  .strictObject({
    status: z.enum(TICKET_STATUSES).optional(),
    priority: z.number().int().min(1).max(5).optional(),
    /** An active admin whose `support.tickets` scope covers the ticket, or null to unassign. */
    assigned_admin_id: z.uuid().nullable().optional(),
    topic_key: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'Change at least one field' })
  .openapi('AdminSupportPatch');

export const AdminSupportMergeSchema = z
  .strictObject({ target_id: z.uuid() })
  .openapi('AdminSupportMerge');

export const AdminSupportEscalationSchema = z
  .object({ case_ref: z.string() })
  .openapi('AdminSupportEscalation');

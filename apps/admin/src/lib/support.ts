import {
  type AdminSupportMessageSchema,
  type AdminSupportTicketDetailSchema,
  type AdminSupportTicketSchema,
  TICKET_CHANNELS,
  TICKET_STATUSES,
} from '@1minitman/contracts';
import type { z } from 'zod';

// Admin spec A27 `/support/inbox` and a ticket (MOD-14-ADM, P-0741; MOD-14 plan §4.3 rules 5,
// 8–12; TRX-518). The API decides who sees which ticket (rule 10, P-0641) and orders the queue
// (rule 12): this keeps the page's own choices, the URL's filters, the thread and the notes apart,
// the waiting clock and the composer's advisory warning.

export type SupportTicket = z.infer<typeof AdminSupportTicketSchema>;
export type SupportTicketDetail = z.infer<typeof AdminSupportTicketDetailSchema>;
export type SupportMessage = z.infer<typeof AdminSupportMessageSchema>;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type TicketChannel = (typeof TICKET_CHANNELS)[number];

export { TICKET_CHANNELS, TICKET_STATUSES };

/** The priorities the API takes: 1 to 5, higher is more urgent (rule 12). */
export const TICKET_PRIORITIES = [5, 4, 3, 2, 1] as const;

/**
 * How often the open pages read again (GAP-MOD14-61: no admin realtime yet, the console polls).
 * TanStack pauses polling while the tab is hidden and reads again on focus.
 */
export const SUPPORT_POLL_MS = { queue: 30_000, ticket: 10_000 } as const;

/** The inbox's URL filters, as the queue route takes them. */
export interface SupportSearch {
  status?: TicketStatus;
  /** `me`, `none`, or an admin id. */
  assigned?: string;
  channel?: TicketChannel;
  priority?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;

/** The URL's filters: anything the queue route would refuse is dropped, never sent. */
export const supportSearch = (raw: Record<string, unknown>): SupportSearch => {
  const search: SupportSearch = {};
  const status = pick(raw.status, TICKET_STATUSES);
  if (status) search.status = status;
  const channel = pick(raw.channel, TICKET_CHANNELS);
  if (channel) search.channel = channel;
  const assigned = raw.assigned;
  if (assigned === 'me' || assigned === 'none') search.assigned = assigned;
  else if (typeof assigned === 'string' && UUID.test(assigned)) search.assigned = assigned;
  const priority = Number(raw.priority);
  if (Number.isInteger(priority) && priority >= 1 && priority <= 5) search.priority = priority;
  return search;
};

export const isFiltered = (search: SupportSearch) => Object.keys(search).length > 0;

/**
 * The conversation the member sees: every message but the internal notes (rule 5). Rendering the
 * thread only from this list keeps a note out of it even when the API sends notes to staff.
 */
export const memberThread = (messages: readonly SupportMessage[]) =>
  messages.filter((message) => !message.is_internal_note);

/** The internal notes, staff only (rule 5), oldest first as the API gives them. */
export const internalNotes = (messages: readonly SupportMessage[]) =>
  messages.filter((message) => message.is_internal_note);

/**
 * Rule 11's advisory: agent text that names a password or a code. The console warns and never
 * blocks (coordinator, 21 Dec 2026): agents never ask for either, and the API stays the authority.
 */
const SECRET_WORDS = /\b(passwords?|pass ?codes?|codes?|otps?|pins?)\b/i;
export const mentionsSecret = (text: string) => SECRET_WORDS.test(text);

/**
 * Where the reply clock stands: `overdue` past `reply_due_at` with the member still waiting,
 * `due` before it, null once answered or closed.
 */
export const replyClock = (
  ticket: Pick<SupportTicket, 'status' | 'reply_due_at'>,
  now: number,
): 'overdue' | 'due' | null => {
  if (!ticket.reply_due_at) return null;
  if (ticket.status !== 'open' && ticket.status !== 'pending_agent') return null;
  return new Date(ticket.reply_due_at).getTime() <= now ? 'overdue' : 'due';
};

/** A ticket that takes no reply: closed, or merged into another (409 `ticket_closed`). */
export const isClosed = (ticket: Pick<SupportTicket, 'status' | 'merged_into_id'>) =>
  ticket.status === 'closed' || ticket.merged_into_id !== null;

export interface TicketDraft {
  status: TicketStatus;
  priority: number;
  assigned_admin_id: string | null;
}

/** The change a PATCH sends: only what differs from the ticket; null when nothing does. */
export const ticketPatch = (
  ticket: Pick<SupportTicket, 'status' | 'priority' | 'assigned_admin_id'>,
  draft: TicketDraft,
): Partial<TicketDraft> | null => {
  const patch: Partial<TicketDraft> = {};
  if (draft.status !== ticket.status) patch.status = draft.status;
  if (draft.priority !== ticket.priority) patch.priority = draft.priority;
  if (draft.assigned_admin_id !== ticket.assigned_admin_id) {
    patch.assigned_admin_id = draft.assigned_admin_id;
  }
  return Object.keys(patch).length > 0 ? patch : null;
};

/** A ticket id typed or pasted for a merge: a whole id, lower-cased, never this ticket's own. */
export const mergeTargetOf = (text: string, ownId: string): string | null => {
  const id = text.trim().toLowerCase();
  return UUID.test(id) && id !== ownId.toLowerCase() ? id : null;
};

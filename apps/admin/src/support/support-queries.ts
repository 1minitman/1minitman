import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import { supportPollMs, type SupportSearch, type SupportTicketDetail } from '../lib/support';

// The A27 reads (MOD-14-ADM, P-0741). While the inbox is live (P-1217, `support-live.ts`) the admin
// stream's support events read them again; otherwise the inbox and an open ticket read again on a
// timer (GAP-MOD14-61). Never while the tab is hidden, and at once when it comes back. The API
// leaves out every ticket the admin may not see and answers 404 for it (rule 10).

const POLLING = {
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
  retry: false,
} as const;

export const queueQuery = (search: SupportSearch, cursor?: string, live = false) =>
  queryOptions({
    queryKey: ['support', 'queue', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/support/tickets', {
          params: { query: { ...search, ...(cursor ? { cursor } : {}) } as never },
        }),
      ),
    refetchInterval: supportPollMs('queue', live),
    ...POLLING,
  });

/** A ticket and its `ETag`, which a change sends back as `If-Match`. */
export interface TicketRead {
  ticket: SupportTicketDetail;
  etag: string;
}

const readTicket = async (id: string): Promise<TicketRead> => {
  const pending = api.GET('/admin/v1/support/tickets/{id}', { params: { path: { id } } });
  const ticket = await call(pending);
  const { response } = await pending;
  return { ticket, etag: response.headers.get('etag') ?? '' };
};

/** The active support macros an agent may insert into a reply (P-0761); they change rarely. */
export const replyMacrosQuery = queryOptions({
  queryKey: ['support', 'reply-macros'],
  queryFn: () => call(api.GET('/admin/v1/support/reply-macros')),
  staleTime: 60_000,
  retry: false,
});

export const ticketQuery = (id: string, live = false) =>
  queryOptions({
    queryKey: ['support', 'ticket', id],
    queryFn: () => readTicket(id),
    refetchInterval: supportPollMs('ticket', live),
    ...POLLING,
  });

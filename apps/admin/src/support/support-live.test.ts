import { describe, expect, it, vi } from 'vitest';
import { listenForQueueCounts } from '../shell/queue-counts';
import { SUPPORT_POLL_MS, supportLiveFor, supportPollMs, supportRefreshOf } from '../lib/support';
import { listenForSupport } from './support-live';
import { queueQuery, ticketQuery } from './support-queries';

// P-1217 (TRX-991; GAP-MOD14-61): the inbox reads again on the admin stream's support events
// (P-1202) and stops its timers while live for a holder of its permissions (P-1236).

const TICKET = '0190a000-0000-7000-8000-000000001217';
const MESSAGE = '0190a000-0000-7000-8000-000000001218';
const message = (type: string, data: unknown) =>
  JSON.stringify({ type, data, at: '2026-12-28T23:00:00.000Z' });

const fakeSource = () => {
  const handlers = new Map<string, ((event: Event) => void)[]>();
  return {
    addEventListener: (type: string, handler: (event: Event) => void) => {
      handlers.set(type, [...(handlers.get(type) ?? []), handler]);
    },
    emit: (type: string, data: string) => {
      for (const handler of handlers.get(type) ?? []) handler(new MessageEvent(type, { data }));
    },
  };
};

const permission = (key: string, scopes: { kind: string; value: string | null }[]) => ({
  key,
  is_sensitive: false,
  requires_reason: false,
  requires_approval: false,
  requires_reauth: false,
  scopes,
});
const GLOBAL = { kind: 'global', value: null };
const NG = { kind: 'country', value: 'NG' };

describe('supportLiveFor', () => {
  it('live for any holder of an inbox permission, in any scope (P-1236)', () => {
    type Permissions = Parameters<typeof supportLiveFor>[0];
    const of = (...list: ReturnType<typeof permission>[]) => list as unknown as Permissions;
    expect(supportLiveFor(of(permission('support.tickets', [GLOBAL])))).toBe(true);
    expect(supportLiveFor(of(permission('support.tickets', [NG, GLOBAL])))).toBe(true);
    expect(supportLiveFor(of(permission('cases.read', [GLOBAL])))).toBe(true);
    // The stream now matches scope by the inbox's rule: a country holder is live too.
    expect(supportLiveFor(of(permission('support.tickets', [NG])))).toBe(true);
    expect(
      supportLiveFor(of(permission('support.tickets', [GLOBAL]), permission('cases.read', [NG]))),
    ).toBe(true);
    // Other permissions do not count; none of the inbox's is not live.
    expect(supportLiveFor(of(permission('audit.read', [GLOBAL])))).toBe(false);
    expect(supportLiveFor(of(permission('support.tickets', [])))).toBe(false);
    expect(supportLiveFor(of())).toBe(false);
    expect(supportLiveFor(undefined)).toBe(false);
  });
});

describe('the inbox timers', () => {
  it('stop while live and poll as before otherwise', () => {
    expect(supportPollMs('queue', true)).toBe(false);
    expect(supportPollMs('ticket', true)).toBe(false);
    expect(supportPollMs('queue', false)).toBe(SUPPORT_POLL_MS.queue);
    expect(supportPollMs('ticket', false)).toBe(SUPPORT_POLL_MS.ticket);
    expect(SUPPORT_POLL_MS).toEqual({ queue: 30_000, ticket: 10_000 });
    expect(queueQuery({}, undefined, true).refetchInterval).toBe(false);
    expect(queueQuery({}).refetchInterval).toBe(30_000);
    expect(ticketQuery(TICKET, true).refetchInterval).toBe(false);
    expect(ticketQuery(TICKET).refetchInterval).toBe(10_000);
    // Focus still reads again, live or not.
    expect(queueQuery({}, undefined, true).refetchOnWindowFocus).toBe(true);
    expect(ticketQuery(TICKET, true).refetchOnWindowFocus).toBe(true);
  });
});

describe('supportRefreshOf', () => {
  it('reads the ticket from a message or an assignment, and the support queue only from queue.counts', () => {
    expect(
      supportRefreshOf(
        'support.message.new',
        message('support.message.new', { ticket_id: TICKET, message_id: MESSAGE, kind: 'note' }),
      ),
    ).toEqual({ ticketId: TICKET });
    expect(
      supportRefreshOf(
        'support.ticket.assigned',
        message('support.ticket.assigned', { ticket_id: TICKET, assignee_admin_id: null }),
      ),
    ).toEqual({ ticketId: TICKET });
    expect(supportRefreshOf('queue.counts', message('queue.counts', { queue: 'support' }))).toEqual(
      { ticketId: null },
    );
    expect(
      supportRefreshOf('queue.counts', message('queue.counts', { queue: 'cases' })),
    ).toBeUndefined();
  });

  it('ignores what is not the event: bad JSON, a wrong shape, another type', () => {
    expect(supportRefreshOf('support.message.new', 'not json')).toBeUndefined();
    expect(supportRefreshOf('support.message.new', 'null')).toBeUndefined();
    expect(
      supportRefreshOf(
        'support.message.new',
        message('support.message.new', { ticket_id: TICKET, message_id: MESSAGE, kind: 'x' }),
      ),
    ).toBeUndefined();
    expect(
      supportRefreshOf('support.ticket.assigned', message('support.ticket.assigned', {})),
    ).toBeUndefined();
    expect(supportRefreshOf('queue.counts', message('queue.counts', {}))).toBeUndefined();
    expect(supportRefreshOf('case.updated', message('case.updated', {}))).toBeUndefined();
  });
});

describe('listenForSupport', () => {
  it('reads the queue again on each support event, and the ticket it names', () => {
    const source = fakeSource();
    const invalidateQueries = vi.fn(() => Promise.resolve());
    listenForSupport(source as unknown as Pick<EventSource, 'addEventListener'>, {
      invalidateQueries,
    });
    source.emit(
      'support.message.new',
      message('support.message.new', { ticket_id: TICKET, message_id: MESSAGE, kind: 'member' }),
    );
    expect(invalidateQueries.mock.calls).toEqual([
      [{ queryKey: ['support', 'queue'] }],
      [{ queryKey: ['support', 'ticket', TICKET] }],
    ]);
    invalidateQueries.mockClear();
    source.emit('queue.counts', message('queue.counts', { queue: 'support' }));
    expect(invalidateQueries.mock.calls).toEqual([[{ queryKey: ['support', 'queue'] }]]);
    invalidateQueries.mockClear();
    // Another queue's counts and malformed messages read nothing of the inbox.
    source.emit('queue.counts', message('queue.counts', { queue: 'media' }));
    source.emit('support.ticket.assigned', 'not json');
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('each (re)connect reads the inbox and the open tickets once: nothing sent while down is lost', () => {
    const source = fakeSource();
    const invalidateQueries = vi.fn(() => Promise.resolve());
    listenForSupport(source as unknown as Pick<EventSource, 'addEventListener'>, {
      invalidateQueries,
    });
    expect(invalidateQueries).not.toHaveBeenCalled();
    // Down, then up again: one read of the queue and of every open ticket.
    source.emit('open', '');
    expect(invalidateQueries.mock.calls).toEqual([
      [{ queryKey: ['support', 'queue'] }],
      [{ queryKey: ['support', 'ticket'] }],
    ]);
    source.emit('open', '');
    expect(invalidateQueries).toHaveBeenCalledTimes(4);
  });

  it('A04’s counts are not read again for the support inbox’s queue.counts', () => {
    const source = fakeSource();
    const invalidateQueries = vi.fn(() => Promise.resolve());
    listenForQueueCounts(source as unknown as Pick<EventSource, 'addEventListener'>, {
      invalidateQueries,
    });
    source.emit('queue.counts', message('queue.counts', { queue: 'support' }));
    expect(invalidateQueries).not.toHaveBeenCalled();
    source.emit('queue.counts', message('queue.counts', { queue: 'media' }));
    source.emit('case.updated', message('case.updated', { queue: 'cases' }));
    expect(invalidateQueries).toHaveBeenCalledTimes(2);
  });
});

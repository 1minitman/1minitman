import { describe, expect, test } from 'bun:test';
import { noSupportStreamEvents, supportStreamEvents } from './application/stream-events';
import type { SupportStore } from './infrastructure/support-store';
import { withSupportStreamEvents } from './infrastructure/support-stream-store';

// P-1202 (TRX-976; GAP-MOD14-61): the support inbox's admin stream events without a database. The
// writes themselves are covered on PostgreSQL in `admin-support.integration.test.ts`.

const TICKET = '0190a000-0000-7000-8000-000000001202';
const MESSAGE = '0190a000-0000-7000-8000-000000001203';

const recording = () => {
  const published: unknown[] = [];
  const warned: string[] = [];
  return {
    published,
    warned,
    logger: { warn: (message: string) => void warned.push(message) },
    hub: { publishToAll: (event: unknown) => (published.push(event), Promise.resolve()) },
  };
};

/** A member store whose open and reply answer at once. */
const fakeStore = (): SupportStore =>
  ({
    open: () =>
      Promise.resolve({
        ticket: { id: TICKET, channel: 'in_app' },
        message: { id: MESSAGE },
        reused: false,
      }),
    reply: () => Promise.resolve({ id: MESSAGE }),
    markRead: () => Promise.resolve(),
  }) as unknown as SupportStore;

describe('support admin stream events (P-1202)', () => {
  test('a safety ticket goes to cases.read, any other to support.tickets; country and assignee scope it (P-1236)', async () => {
    const r = recording();
    const events = supportStreamEvents(r.hub, r.logger);
    await events.ticketAssigned(
      { id: TICKET, channel: 'safety', country: null, assignedAdminId: null },
      null,
    );
    await events.queueChanged({
      id: TICKET,
      channel: 'web_form',
      country: 'GH',
      assignedAdminId: 'adm-9',
    });
    expect(r.published).toEqual([
      {
        type: 'support.ticket.assigned',
        data: { ticket_id: TICKET, assignee_admin_id: null },
        permission: 'cases.read',
        scope: { rule: 'tickets' },
      },
      {
        type: 'queue.counts',
        data: { queue: 'support' },
        permission: 'support.tickets',
        scope: { rule: 'tickets', country: 'GH', owner: 'adm-9' },
      },
    ]);
  });

  test('a relay that fails is logged by type, never thrown', async () => {
    const warned: { message: string; fields: unknown }[] = [];
    const events = supportStreamEvents(
      { publishToAll: () => Promise.reject(new TypeError('down')) },
      { warn: (message: string, fields: unknown) => void warned.push({ message, fields }) },
    );
    await events.messageNew(
      { id: TICKET, channel: 'in_app', country: 'NG', assignedAdminId: null },
      MESSAGE,
      'note',
    );
    expect(warned).toEqual([
      {
        message: 'support admin event not published',
        fields: { type: 'support.message.new', error: 'TypeError' },
      },
    ]);
  });

  test('the member’s open and reply announce their message and the queue; a lookup that fails or finds nothing sends nothing', async () => {
    const r = recording();
    const events = supportStreamEvents(r.hub, r.logger);
    const ticket = { id: TICKET, channel: 'in_app', country: 'NG', assignedAdminId: null };
    const store = withSupportStreamEvents(
      fakeStore(),
      events,
      () => Promise.resolve(ticket),
      r.logger,
    );
    await store.open('m', { clientId: 'c', body: 'b' });
    await store.reply('m', TICKET, { clientId: 'c', body: 'b' });
    expect(r.published.map((e) => (e as { type: string }).type)).toEqual([
      'support.message.new',
      'queue.counts',
      'support.message.new',
      'queue.counts',
    ]);
    // Other calls pass through untouched.
    await store.markRead('m', TICKET);
    expect(r.published).toHaveLength(4);

    const gone = withSupportStreamEvents(
      fakeStore(),
      events,
      () => Promise.resolve(null),
      r.logger,
    );
    expect((await gone.reply('m', TICKET, { clientId: 'c', body: 'b' })).id).toBe(MESSAGE);
    const broken = withSupportStreamEvents(
      fakeStore(),
      events,
      () => Promise.reject(new Error('db')),
      r.logger,
    );
    expect((await broken.open('m', { clientId: 'c', body: 'b' })).ticket.id).toBe(TICKET);
    expect(r.published).toHaveLength(4);
    expect(r.warned).toEqual(['support admin event not published']);
  });

  test('without a stream nothing is sent', async () => {
    const ticket = { id: TICKET, channel: 'in_app', country: null, assignedAdminId: null };
    await noSupportStreamEvents.messageNew(ticket, MESSAGE, 'member');
    await noSupportStreamEvents.ticketAssigned(ticket, null);
    await noSupportStreamEvents.queueChanged(ticket);
  });
});

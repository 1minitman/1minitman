import { problem, type FakeConsole } from './console-api';

// A27's support inbox (P-0741) on the fake API: a few made-up tickets, the queue's filters and
// order as the API applies them (rule 12), a ticket with a member thread and an internal note
// (rule 5), and the writes: reply, note, PATCH with `If-Match`, merge and escalate.

export const TICKET = '0191a2b3-c4d5-7e6f-8a9b-5e0000000001';
export const SAFETY_TICKET = '0191a2b3-c4d5-7e6f-8a9b-5e0000000002';
export const OTHER_TICKET = '0191a2b3-c4d5-7e6f-8a9b-5e0000000003';
export const CLOSED_TICKET = '0191a2b3-c4d5-7e6f-8a9b-5e0000000004';
export const GONE_TICKET = '0191a2b3-c4d5-7e6f-8a9b-5e0000000099';
export const TICKET_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b';
export const NOTE_TEXT = 'Staff only: member called twice, check the refund log';
export const CASE_REF = 'CASE-2041';
/** P-0761: the reply macros an agent may insert, and each ticket's member as a macro needs them. */
export const REPLY_MACROS = [
  {
    id: '0191a2b3-c4d5-7e6f-8a9b-6e0000000001',
    name: 'Refund on the way',
    body: {
      en: 'Hi {nickname}, your refund is on the way.',
      pcm: 'How far {nickname}, your refund dey come.',
    },
    topic_key: 'billing',
  },
  {
    id: '0191a2b3-c4d5-7e6f-8a9b-6e0000000002',
    name: 'Thanks',
    body: { en: 'Thanks for waiting.' },
    topic_key: null,
  },
];
const MEMBERS: Record<string, { member_nickname: string | null; member_locale: string | null }> = {
  [TICKET]: { member_nickname: 'Adaeze', member_locale: 'pcm' },
  [OTHER_TICKET]: { member_nickname: null, member_locale: 'fr' },
};

const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

interface Ticket {
  id: string;
  public_ref: string;
  member_id: string | null;
  contact_email_masked: string | null;
  channel: string;
  status: string;
  priority: number;
  topic_key: string | null;
  subject: string | null;
  assigned_admin_id: string | null;
  merged_into_id: string | null;
  last_member_message_at: string | null;
  reply_due_at: string | null;
  first_response_at: string | null;
  solved_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  messages: Record<string, unknown>[];
}

const message = (over: Record<string, unknown>) => ({
  id: crypto.randomUUID(),
  author_kind: 'member',
  author_admin_id: null,
  agent_display_name: null,
  body: '',
  quick_topic: null,
  is_internal_note: false,
  read_by_member_at: null,
  created_at: at(30),
  ...over,
});

const ticket = (over: Partial<Ticket>): Ticket => ({
  id: TICKET,
  public_ref: 'S-101',
  member_id: TICKET_MEMBER,
  contact_email_masked: null,
  channel: 'in_app_chat',
  status: 'open',
  priority: 3,
  topic_key: null,
  subject: 'Payment not showing',
  assigned_admin_id: null,
  merged_into_id: null,
  last_member_message_at: at(200),
  // Two hours ago: the reply is overdue.
  reply_due_at: at(120),
  first_response_at: null,
  solved_at: null,
  created_at: at(240),
  updated_at: at(240),
  version: 1,
  messages: [],
  ...over,
});

export const answerSupportInbox = (console: FakeConsole) => {
  const tickets: Ticket[] = [
    ticket({
      messages: [
        message({ body: 'I paid but Premium is not on' }),
        message({ author_kind: 'agent', is_internal_note: true, body: NOTE_TEXT }),
      ],
    }),
    ticket({
      id: SAFETY_TICKET,
      public_ref: 'S-102',
      channel: 'safety',
      priority: 5,
      subject: 'Someone is threatening me',
      messages: [message({ body: 'Help please' })],
    }),
    ticket({
      id: OTHER_TICKET,
      public_ref: 'S-103',
      channel: 'email',
      status: 'pending_member',
      priority: 2,
      subject: 'Same payment',
      reply_due_at: null,
      messages: [message({ body: 'Following up by email' })],
    }),
    ticket({
      id: CLOSED_TICKET,
      public_ref: 'S-104',
      member_id: null,
      contact_email_masked: 'j***@example.test',
      channel: 'web_form',
      status: 'closed',
      priority: 1,
      subject: 'Old question',
      reply_due_at: null,
      messages: [message({ author_kind: 'visitor', body: 'Thanks' })],
    }),
  ];
  const find = (path: string) => tickets.find((item) => path.includes(item.id));
  const etag = (item: Ticket) => `"${item.version}"`;
  const out = ({ version: _version, messages: _messages, ...rest }: Ticket) => rest;
  const touch = (item: Ticket) => {
    item.version += 1;
    item.updated_at = new Date().toISOString();
  };

  console.answer('GET /admin/v1/support/reply-macros', () => ({
    status: 200,
    json: { items: REPLY_MACROS },
  }));
  console.answer('GET /admin/v1/support/tickets', (_body, _state, _path, query) => {
    let items = [...tickets];
    for (const key of ['status', 'channel'] as const) {
      const value = query.get(key);
      if (value) items = items.filter((item) => item[key] === value);
    }
    const priority = query.get('priority');
    if (priority) items = items.filter((item) => item.priority === Number(priority));
    const assigned = query.get('assigned');
    if (assigned === 'none') items = items.filter((item) => item.assigned_admin_id === null);
    // Rule 12: priority first, then oldest.
    items.sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at));
    return { status: 200, json: { items: items.map(out), next_cursor: null } };
  });
  const write = (internal: boolean) => (body: unknown, _state: unknown, path: string) => {
    const item = find(path);
    if (!item) return problem(404, 'not_found');
    if (!internal && (item.status === 'closed' || item.merged_into_id)) {
      return problem(409, 'ticket_closed');
    }
    const added = message({
      author_kind: 'agent',
      agent_display_name: 'Tobi',
      is_internal_note: internal,
      body: (body as { body: string }).body,
      created_at: new Date().toISOString(),
    });
    item.messages.push(added);
    if (!internal) {
      item.status = 'pending_member';
      item.first_response_at ??= new Date().toISOString();
    }
    touch(item);
    return { status: 201, json: added };
  };
  // Concrete paths, one set per ticket (and one for a ticket out of reach), so the shared
  // fake's path table stays as it is.
  for (const id of [...tickets.map((item) => item.id), GONE_TICKET]) {
    console.answer(`GET /admin/v1/support/tickets/${id}`, (_body, _state, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      return {
        status: 200,
        json: {
          ...out(item),
          ...(MEMBERS[item.id] ?? { member_nickname: null, member_locale: null }),
          messages: item.messages,
        },
        headers: { etag: etag(item) },
      };
    });
    console.answer(`POST /admin/v1/support/tickets/${id}/messages`, write(false));
    console.answer(`POST /admin/v1/support/tickets/${id}/notes`, write(true));
    console.answer(`PATCH /admin/v1/support/tickets/${id}`, (body, state, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (state.calls.at(-1)?.ifMatch !== etag(item)) return problem(412, 'precondition_failed');
      Object.assign(item, body as object);
      touch(item);
      return { status: 200, json: out(item), headers: { etag: etag(item) } };
    });
    console.answer(`POST /admin/v1/support/tickets/${id}/merge`, (body, _state, path) => {
      const item = find(path);
      const target = tickets.find((t) => t.id === (body as { target_id: string }).target_id);
      if (!item || !target) return problem(404, 'not_found');
      if (target.status === 'closed') return problem(409, 'ticket_closed');
      item.status = 'closed';
      item.merged_into_id = target.id;
      touch(item);
      return { status: 200, json: out(target) };
    });
    console.answer(`POST /admin/v1/support/tickets/${id}/escalate`, (_body, _state, path) =>
      find(path) ? { status: 201, json: { case_ref: CASE_REF } } : problem(404, 'not_found'),
    );
  }
  return tickets;
};

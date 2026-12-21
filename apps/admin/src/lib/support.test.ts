import { describe, expect, test } from 'vitest';
import {
  internalNotes,
  isClosed,
  memberThread,
  mentionsSecret,
  mergeTargetOf,
  replyClock,
  supportSearch,
  ticketPatch,
  type SupportMessage,
} from './support';

const ID = '0191a2b3-c4d5-7e6f-8a9b-000000000001';
const OTHER = '0191a2b3-c4d5-7e6f-8a9b-000000000002';

const message = (over: Partial<SupportMessage>): SupportMessage => ({
  id: crypto.randomUUID(),
  author_kind: 'member',
  author_admin_id: null,
  agent_display_name: null,
  body: 'hello',
  quick_topic: null,
  is_internal_note: false,
  read_by_member_at: null,
  created_at: '2026-12-21T09:00:00.000Z',
  ...over,
});

describe('supportSearch', () => {
  test('keeps what the queue route takes, drops the rest', () => {
    expect(
      supportSearch({ status: 'open', channel: 'email', assigned: 'me', priority: '4' }),
    ).toEqual({ status: 'open', channel: 'email', assigned: 'me', priority: 4 });
    expect(supportSearch({ assigned: ID.toUpperCase() })).toEqual({ assigned: ID.toUpperCase() });
    expect(
      supportSearch({ status: 'lost', channel: 'fax', assigned: 'someone', priority: '9' }),
    ).toEqual({});
    expect(supportSearch({ priority: '2.5' })).toEqual({});
  });
});

describe('the thread and the notes (rule 5)', () => {
  test('the member thread never holds an internal note; the notes hold only notes', () => {
    const messages = [
      message({ body: 'member asks' }),
      message({ author_kind: 'agent', is_internal_note: true, body: 'staff only' }),
      message({ author_kind: 'agent', body: 'agent replies' }),
    ];
    expect(memberThread(messages).map((m) => m.body)).toEqual(['member asks', 'agent replies']);
    expect(internalNotes(messages).map((m) => m.body)).toEqual(['staff only']);
  });
});

describe('mentionsSecret (rule 11, advisory)', () => {
  test('a password or a code is named', () => {
    for (const text of [
      'Please send your password',
      'What is the code we sent?',
      'Your OTP please',
      'share the passcode',
      'PIN?',
    ]) {
      expect(mentionsSecret(text)).toBe(true);
    }
  });

  test('ordinary replies and words that merely contain the letters are not', () => {
    for (const text of ['Thanks, all sorted', 'the postcode field', 'decode this', 'pinned']) {
      expect(mentionsSecret(text)).toBe(false);
    }
  });
});

describe('replyClock', () => {
  const now = new Date('2026-12-21T12:00:00.000Z').getTime();
  test('overdue past the due time while the member waits; due before; null once answered or without one', () => {
    expect(replyClock({ status: 'open', reply_due_at: '2026-12-21T11:00:00.000Z' }, now)).toBe(
      'overdue',
    );
    expect(
      replyClock({ status: 'pending_agent', reply_due_at: '2026-12-21T13:00:00.000Z' }, now),
    ).toBe('due');
    expect(
      replyClock({ status: 'pending_member', reply_due_at: '2026-12-21T11:00:00.000Z' }, now),
    ).toBeNull();
    expect(replyClock({ status: 'open', reply_due_at: null }, now)).toBeNull();
  });
});

describe('isClosed', () => {
  test('closed or merged', () => {
    expect(isClosed({ status: 'closed', merged_into_id: null })).toBe(true);
    expect(isClosed({ status: 'solved', merged_into_id: OTHER })).toBe(true);
    expect(isClosed({ status: 'solved', merged_into_id: null })).toBe(false);
  });
});

describe('ticketPatch', () => {
  const ticket = { status: 'open', priority: 3, assigned_admin_id: null } as const;
  test('only what changed; null when nothing did', () => {
    expect(ticketPatch(ticket, { ...ticket })).toBeNull();
    expect(ticketPatch(ticket, { ...ticket, priority: 5 })).toEqual({ priority: 5 });
    expect(ticketPatch(ticket, { status: 'solved', priority: 3, assigned_admin_id: ID })).toEqual({
      status: 'solved',
      assigned_admin_id: ID,
    });
    expect(
      ticketPatch({ ...ticket, assigned_admin_id: ID }, { ...ticket, assigned_admin_id: null }),
    ).toEqual({ assigned_admin_id: null });
  });
});

describe('mergeTargetOf (rule 9)', () => {
  test('a whole id, never this ticket', () => {
    expect(mergeTargetOf(` ${OTHER.toUpperCase()} `, ID)).toBe(OTHER);
    expect(mergeTargetOf(ID, ID)).toBeNull();
    expect(mergeTargetOf('S-12', ID)).toBeNull();
    expect(mergeTargetOf('', ID)).toBeNull();
  });
});

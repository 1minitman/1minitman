import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  CallFeedbackRequestSchema,
  CallStartRequestSchema,
  CONVERSATION_CLOSED_EVENT,
  ConversationClosedDataSchema,
  ConversationPatchSchema,
  ConversationSearchQuerySchema,
  DirectSpecRequestSchema,
  INTRO_DECIDED_EVENT,
  INTRO_ENDED_EVENT,
  INTRO_MESSAGE_EVENT,
  IntroDecidedDataSchema,
  IntroDecisionRequestSchema,
  IntroDecisionResultSchema,
  IntroEndedDataSchema,
  IntroMessageEventDataSchema,
  IntroMessageRequestSchema,
  IntroSkipResultSchema,
  MatchSummarySchema,
  MESSAGING_CLIENT_EVENTS,
  MESSAGING_SERVER_EVENTS,
  MessageSchema,
  MessageSendDataSchema,
  ReactionSetRequestSchema,
  ReadMarkRequestSchema,
  REQUEST_UPDATED_EVENT,
  RequestAcceptedSchema,
  RequestsQuerySchema,
  RequestUpdatedDataSchema,
  SEND_FAILURE_REASONS,
  SendFailureReasonSchema,
  SendMessageRequestSchema,
  ThreadQuerySchema,
} from './messaging';
import { PROBLEM_CODES } from '../errors/registry';
import { CLIENT_ERROR_CODES } from '../errors/registry';
import { EVENT_TYPE_PATTERN } from './realtime';

const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

const ID = '01890000-0000-7000-8000-000000000001';
const ID2 = '01890000-0000-7000-8000-000000000002';
const ID3 = '01890000-0000-7000-8000-000000000003';
const AT = '2026-12-12T10:00:00.000Z';
const chars = (n: number) => 'a'.repeat(n);

describe('intro requests', () => {
  test('text: body 1 to 1,000 characters (the database ceiling), snake_case only', () => {
    expect(ok(IntroMessageRequestSchema, { kind: 'text', body: 'Hi' })).toBe(true);
    expect(ok(IntroMessageRequestSchema, { kind: 'text', body: chars(1000) })).toBe(true);
    expect(ok(IntroMessageRequestSchema, { kind: 'text', body: chars(1001) })).toBe(false);
    expect(ok(IntroMessageRequestSchema, { kind: 'text', body: '   ' })).toBe(false);
    expect(ok(IntroMessageRequestSchema, { kind: 'text' })).toBe(false);
    expect(ok(IntroMessageRequestSchema, { kind: 'text', body: 'Hi', media_id: ID })).toBe(false);
  });

  test('voice: media_id only; mediaId is refused', () => {
    expect(ok(IntroMessageRequestSchema, { kind: 'voice', media_id: ID })).toBe(true);
    expect(ok(IntroMessageRequestSchema, { kind: 'voice', mediaId: ID })).toBe(false);
    expect(ok(IntroMessageRequestSchema, { kind: 'voice', media_id: 'x' })).toBe(false);
    expect(ok(IntroMessageRequestSchema, { kind: 'image', media_id: ID })).toBe(false);
  });

  test('decision: keep or move_on', () => {
    expect(ok(IntroDecisionRequestSchema, { decision: 'keep' })).toBe(true);
    expect(ok(IntroDecisionRequestSchema, { decision: 'move_on' })).toBe(true);
    expect(ok(IntroDecisionRequestSchema, { decision: 'maybe' })).toBe(false);
    expect(ok(IntroDecisionRequestSchema, { decision: 'keep', extra: true })).toBe(false);
  });

  test('decision and skip results carry the conversation and the fair-use notice (TRX-001)', () => {
    expect(ok(IntroDecisionResultSchema, { outcome: 'waiting' })).toBe(true);
    expect(
      ok(IntroDecisionResultSchema, {
        outcome: 'both_keep',
        conversation_id: ID,
        notice: { key: 'chat.fair_use' },
      }),
    ).toBe(true);
    expect(ok(IntroDecisionResultSchema, { outcome: 'skipped_to_chat' })).toBe(false);
    expect(
      ok(IntroDecisionResultSchema, { outcome: 'both_keep', notice: { key: 'chat.other' } }),
    ).toBe(false);
    expect(ok(IntroSkipResultSchema, { outcome: 'skipped_to_chat', conversation_id: ID })).toBe(
      true,
    );
    expect(
      ok(RequestAcceptedSchema, { conversation_id: ID, notice: { key: 'chat.fair_use' } }),
    ).toBe(true);
  });
});

describe('the send body (REST and message.send)', () => {
  const text = { client_msg_id: ID, kind: 'text', body: 'Hello' };

  test('text needs a body of at most 2,000 characters', () => {
    expect(ok(SendMessageRequestSchema, text)).toBe(true);
    expect(ok(SendMessageRequestSchema, { ...text, body: chars(2000) })).toBe(true);
    expect(ok(SendMessageRequestSchema, { ...text, body: chars(2001) })).toBe(false);
    const { body: _b, ...noBody } = text;
    expect(ok(SendMessageRequestSchema, noBody)).toBe(false);
  });

  test('effect_key, reply_to and attachments are snake_case; the camelCase spellings are refused', () => {
    expect(ok(SendMessageRequestSchema, { ...text, effect_key: 'confetti', reply_to: ID2 })).toBe(
      true,
    );
    expect(ok(SendMessageRequestSchema, { ...text, effectKey: 'confetti' })).toBe(false);
    expect(ok(SendMessageRequestSchema, { ...text, replyTo: ID2 })).toBe(false);
    const { client_msg_id: _c, ...noId } = text;
    expect(ok(SendMessageRequestSchema, { ...noId, clientMsgId: ID })).toBe(false);
    expect(ok(SendMessageRequestSchema, { ...text, effect_key: 'Confetti!' })).toBe(false);
  });

  test('voice has exactly one attachment; image one to ten, positions 0–9 and unique', () => {
    const at = (position: number) => ({ media_id: ID3, position });
    expect(
      ok(SendMessageRequestSchema, { client_msg_id: ID, kind: 'voice', attachments: [at(0)] }),
    ).toBe(true);
    expect(
      ok(SendMessageRequestSchema, { client_msg_id: ID, kind: 'voice', attachments: [] }),
    ).toBe(false);
    expect(
      ok(SendMessageRequestSchema, {
        client_msg_id: ID,
        kind: 'voice',
        attachments: [at(0), at(1)],
      }),
    ).toBe(false);
    const ten = Array.from({ length: 10 }, (_, i) => at(i));
    expect(
      ok(SendMessageRequestSchema, { client_msg_id: ID, kind: 'image', attachments: ten }),
    ).toBe(true);
    expect(
      ok(SendMessageRequestSchema, {
        client_msg_id: ID,
        kind: 'image',
        attachments: [...ten, at(9)],
      }),
    ).toBe(false);
    expect(
      ok(SendMessageRequestSchema, { client_msg_id: ID, kind: 'image', attachments: [at(10)] }),
    ).toBe(false);
    expect(
      ok(SendMessageRequestSchema, {
        client_msg_id: ID,
        kind: 'image',
        attachments: [at(1), at(1)],
      }),
    ).toBe(false);
    expect(ok(SendMessageRequestSchema, { client_msg_id: ID, kind: 'image' })).toBe(false);
  });

  test('members cannot send server kinds', () => {
    for (const kind of ['system', 'date_invite', 'intro_recap']) {
      expect(ok(SendMessageRequestSchema, { ...text, kind })).toBe(false);
    }
  });

  test('message.send is the same body with conversation_id', () => {
    expect(ok(MessageSendDataSchema, { ...text, conversation_id: ID2 })).toBe(true);
    expect(ok(MessageSendDataSchema, text)).toBe(false);
    expect(ok(MessageSendDataSchema, { ...text, conversation_id: ID2, body: chars(2001) })).toBe(
      false,
    );
    expect(
      ok(MessageSendDataSchema, { client_msg_id: ID, conversation_id: ID2, kind: 'voice' }),
    ).toBe(false);
  });
});

describe('other request bodies', () => {
  test('read mark, reaction, patch', () => {
    expect(ok(ReadMarkRequestSchema, { last_read_message_id: ID })).toBe(true);
    expect(ok(ReadMarkRequestSchema, { lastReadMessageId: ID })).toBe(false);
    expect(ok(ReactionSetRequestSchema, { emoji: '❤️' })).toBe(true);
    expect(ok(ReactionSetRequestSchema, { emoji: '' })).toBe(false);
    expect(ok(ReactionSetRequestSchema, { emoji: chars(16) })).toBe(true);
    expect(ok(ReactionSetRequestSchema, { emoji: chars(17) })).toBe(false);
    expect(ok(ConversationPatchSchema, { muted: true })).toBe(true);
    expect(ok(ConversationPatchSchema, { send_read_receipts: null })).toBe(true);
    expect(ok(ConversationPatchSchema, { archived: false, send_read_receipts: true })).toBe(true);
    expect(ok(ConversationPatchSchema, {})).toBe(false);
    expect(ok(ConversationPatchSchema, { sendReadReceipts: true })).toBe(false);
  });

  test('search: q of at least 2 characters, optional conversation_id (GAP-MOD08-12)', () => {
    expect(ok(ConversationSearchQuerySchema, { q: 'ad' })).toBe(true);
    expect(ok(ConversationSearchQuerySchema, { q: 'ad', conversation_id: ID })).toBe(true);
    expect(ok(ConversationSearchQuerySchema, { q: 'a' })).toBe(false);
    expect(ok(ConversationSearchQuerySchema, { q: chars(101) })).toBe(false);
    expect(ok(ThreadQuerySchema, { before: 'abc' })).toBe(true);
  });

  test('Direct Spec: note 1–200, optional prompt_answer_id', () => {
    const body = { target_id: ID, note: 'Loved your answer about jollof.' };
    expect(ok(DirectSpecRequestSchema, body)).toBe(true);
    expect(ok(DirectSpecRequestSchema, { ...body, prompt_answer_id: ID2 })).toBe(true);
    expect(ok(DirectSpecRequestSchema, { ...body, note: chars(200) })).toBe(true);
    expect(ok(DirectSpecRequestSchema, { ...body, note: chars(201) })).toBe(false);
    expect(ok(DirectSpecRequestSchema, { ...body, note: '' })).toBe(false);
    expect(ok(DirectSpecRequestSchema, { ...body, promptAnswerId: ID2 })).toBe(false);
    expect(ok(DirectSpecRequestSchema, { targetId: ID, note: 'x' })).toBe(false);
  });

  test('requests list: pending by default, or filtered', () => {
    expect(RequestsQuerySchema.parse({}).list).toBe('pending');
    expect(ok(RequestsQuerySchema, { list: 'filtered' })).toBe(true);
    expect(ok(RequestsQuerySchema, { list: 'accepted' })).toBe(false);
  });

  test('calls: kind audio or video; feedback great, ok or bad (never noshow)', () => {
    expect(ok(CallStartRequestSchema, { kind: 'video' })).toBe(true);
    expect(ok(CallStartRequestSchema, { kind: 'screen' })).toBe(false);
    for (const feeling of ['great', 'ok', 'bad'])
      expect(ok(CallFeedbackRequestSchema, { feeling })).toBe(true);
    expect(ok(CallFeedbackRequestSchema, { feeling: 'noshow' })).toBe(false);
  });
});

describe('responses', () => {
  test('a message; a blocked verdict is never read', () => {
    const message = {
      id: ID,
      conversation_id: ID2,
      sender_id: ID3,
      kind: 'text',
      body: 'Hi',
      reply_to_id: null,
      effect_key: 'hearts',
      meetup_id: null,
      safety_verdict: 'warned',
      safety_flags: ['money.early_chat'],
      attachments: [],
      reactions: [{ message_id: ID, user_id: ID3, emoji: '😂', created_at: AT }],
      created_at: AT,
      deleted_at: null,
    };
    expect(ok(MessageSchema, message)).toBe(true);
    expect(ok(MessageSchema, { ...message, safety_verdict: 'blocked' })).toBe(false);
  });

  test('a match summary extends MOD-07’s match view with the intro state and decide_by', () => {
    const card = {
      user_id: ID3,
      nickname: 'Zara',
      age: 27,
      is_verified: true,
      photo_url: null,
      distance_band: null,
      shared_specs: [],
      active_now: false,
    };
    const view = {
      id: ID,
      kind: 'match',
      status: 'active',
      intro_session_id: ID2,
      intro_expires_at: AT,
      created_at: AT,
      other: card,
    };
    expect(ok(MatchSummarySchema, { ...view, intro_status: 'ended', decide_by: AT })).toBe(true);
    expect(ok(MatchSummarySchema, view)).toBe(false);
  });
});

describe('realtime payloads (§4.2)', () => {
  test('every event name is a valid event type', () => {
    for (const name of [
      ...Object.keys(MESSAGING_CLIENT_EVENTS),
      ...Object.keys(MESSAGING_SERVER_EVENTS),
    ])
      expect(name).toMatch(EVENT_TYPE_PATTERN);
    expect(Object.keys(MESSAGING_CLIENT_EVENTS)).toEqual([
      'message.send',
      'intro.open',
      'read.mark',
      'typing.start',
      'typing.stop',
    ]);
    expect(Object.keys(MESSAGING_SERVER_EVENTS)).toEqual([
      'intro.opened',
      'intro.started',
      'intro.message',
      'intro.ended',
      'intro.decided',
      'message.new',
      'message.reaction',
      'message.deleted',
      'read.updated',
      'typing',
      'request.new',
      'request.updated',
      'conversation.closed',
      'call.incoming',
    ]);
  });

  test(`${INTRO_MESSAGE_EVENT}: ids only, never the text (P-1234, GAP-MOD08-19)`, () => {
    expect(ok(IntroMessageEventDataSchema, { intro_session_id: ID })).toBe(true);
    expect(ok(IntroMessageEventDataSchema, { intro_session_id: ID, body: 'Hi' })).toBe(false);
    expect(ok(IntroMessageEventDataSchema, { intro_session_id: 'x' })).toBe(false);
  });

  test(`${INTRO_ENDED_EVENT}: the agreed payload (P-0440, P-0441)`, () => {
    const data = { intro_session_id: ID, match_id: ID2, ended_at: AT, decide_by: AT };
    expect(ok(IntroEndedDataSchema, data)).toBe(true);
    expect(ok(IntroEndedDataSchema, { ...data, extra: 1 })).toBe(false);
    expect(ok(IntroEndedDataSchema, { ...data, decide_by: 'tomorrow' })).toBe(false);
  });

  test(`${INTRO_DECIDED_EVENT}: both_keep with the conversation, moved_on, and expired (GAP-MOD08-18)`, () => {
    const base = { intro_session_id: ID, match_id: ID2 };
    expect(
      ok(IntroDecidedDataSchema, { ...base, outcome: 'both_keep', conversation_id: ID3 }),
    ).toBe(true);
    expect(ok(IntroDecidedDataSchema, { ...base, outcome: 'moved_on' })).toBe(true);
    expect(ok(IntroDecidedDataSchema, { ...base, outcome: 'expired' })).toBe(true);
    expect(ok(IntroDecidedDataSchema, { ...base, outcome: 'skipped_to_chat' })).toBe(false);
    expect(ok(IntroDecidedDataSchema, { ...base, outcome: 'waiting' })).toBe(false);
  });

  test(`${REQUEST_UPDATED_EVENT}: request_id and a dm_status_t status`, () => {
    for (const status of ['accepted', 'declined', 'blocked', 'expired'])
      expect(ok(RequestUpdatedDataSchema, { request_id: ID, status })).toBe(true);
    expect(ok(RequestUpdatedDataSchema, { request_id: ID, status: 'answered' })).toBe(false);
    expect(ok(RequestUpdatedDataSchema, { requestId: ID, status: 'accepted' })).toBe(false);
  });

  test(`${CONVERSATION_CLOSED_EVENT}: every closed_reason, expired included (GAP-MOD08-20)`, () => {
    for (const reason of [
      'unmatched',
      'blocked',
      'account_deleted',
      'moderation',
      'declined',
      'expired',
    ])
      expect(ok(ConversationClosedDataSchema, { conversation_id: ID, reason })).toBe(true);
    expect(ok(ConversationClosedDataSchema, { conversation_id: ID, reason: 'archived' })).toBe(
      false,
    );
  });
});

describe('send_failure_t', () => {
  test('the seven reasons; each server reason but other is a registered problem code', () => {
    expect([...SEND_FAILURE_REASONS]).toEqual([
      'no_connection',
      'safety_filter',
      'conversation_limit',
      'blocked',
      'restricted',
      'rate_limited',
      'other',
    ]);
    expect(ok(SendFailureReasonSchema, 'other')).toBe(true);
    expect((CLIENT_ERROR_CODES as readonly string[]).includes('no_connection')).toBe(true);
    for (const reason of SEND_FAILURE_REASONS.filter((r) => r !== 'no_connection' && r !== 'other'))
      expect(Object.hasOwn(PROBLEM_CODES, reason)).toBe(true);
  });
});

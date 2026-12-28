import { sql } from 'drizzle-orm';
import {
  boolean,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sha256Hash, TIMESTAMPTZ } from './types';

// 1-Minute Intro, chat, Direct Specs and calls (MOD-08-DB-01; MOD-08 plan §3.1; schema section 8,
// intro tables, and section 9 of migration 0001). Constraints, indexes, foreign keys, triggers,
// partitions and row-level security are owned by the SQL migrations; models carry only what
// queries need: names, types, nullability, defaults. Value lists below mirror the enums and CHECKs
// of migration 0001. `matches` and `pair_cooldowns` are modelled in ./discovery, `message_effects`
// in ./catalogues, `usage_counters` in ./discovery. Intro decisions are written only through
// `decide_intro()` and unmatching only through `unmatch()` (src/messaging.ts).
//
// Sensitive content: `messages.body`, `intro_messages.body`, `intro_messages.transcript` and
// `dm_requests.note` are member words. `message_failures` keeps no body, only `body_hash`.

const uuidV7 = sql`uuid_v7()`;

/**
 * A message's `created_at` is part of its key, and of the foreign key of its attachments and
 * reactions. A JS Date keeps milliseconds and the column keeps microseconds, so these columns are
 * read and written as the database's own text (`2026-12-12 09:24:49.999123+00`), which round-trips
 * exactly. Every other timestamp is a Date (TIMESTAMPTZ).
 */
const MESSAGE_KEY_TIMESTAMP = { withTimezone: true, mode: 'string' } as const;

/**
 * Enum `prompt_answer_kind_t` [SQL]: a text or a voice answer (`intro_messages.kind`).
 * Kept local on purpose: `develop` exports this enum from ./profile (MOD-04-DB-01, #379), which
 * this branch does not contain yet. When the branch takes `develop`, import `promptAnswerKind`
 * from './profile' and delete these lines; the database type is the same.
 */
const INTRO_MESSAGE_KINDS = ['text', 'voice'] as const;
export type IntroMessageKind = (typeof INTRO_MESSAGE_KINDS)[number];
const introMessageKind = pgEnum('prompt_answer_kind_t', INTRO_MESSAGE_KINDS);

/** Enum `intro_status_t` [SQL]: the 1-Minute Intro's life. */
export const INTRO_STATUSES = ['waiting', 'live', 'ended', 'decided', 'expired'] as const;
export type IntroStatus = (typeof INTRO_STATUSES)[number];
export const introStatus = pgEnum('intro_status_t', INTRO_STATUSES);

/** Enum `intro_decision_t` [SQL]: MF3 Keep talking or Move on. */
export const INTRO_DECISIONS = ['keep', 'move_on'] as const;
export type IntroDecision = (typeof INTRO_DECISIONS)[number];
export const introDecision = pgEnum('intro_decision_t', INTRO_DECISIONS);

/** Enum `conversation_kind_t` [SQL]: from a match, a Direct Spec or a group-member DM. */
export const CONVERSATION_KINDS = ['match', 'direct_spec', 'group_dm'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];
export const conversationKind = pgEnum('conversation_kind_t', CONVERSATION_KINDS);

/** Enum `conversation_state_t` [SQL]. `closed` exactly while `closed_at` is set (CHECK). */
export const CONVERSATION_STATES = ['request', 'open', 'read_only', 'closed'] as const;
export type ConversationState = (typeof CONVERSATION_STATES)[number];
export const conversationState = pgEnum('conversation_state_t', CONVERSATION_STATES);

/** Enum `message_kind_t` [SQL]. */
export const MESSAGE_KINDS = [
  'text',
  'voice',
  'image',
  'system',
  'date_invite',
  'intro_recap',
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export const messageKind = pgEnum('message_kind_t', MESSAGE_KINDS);

/** Enum `safety_verdict_t` [SQL]. A `blocked` message never lands in `messages` (CHECK). */
export const SAFETY_VERDICTS = ['clean', 'warned', 'blocked'] as const;
export type SafetyVerdict = (typeof SAFETY_VERDICTS)[number];
export const safetyVerdict = pgEnum('safety_verdict_t', SAFETY_VERDICTS);

/** Enum `send_failure_t` [SQL]: the ES6 "Not sent" reasons. */
export const SEND_FAILURES = [
  'no_connection',
  'safety_filter',
  'conversation_limit',
  'blocked',
  'restricted',
  'rate_limited',
  'other',
] as const;
export type SendFailure = (typeof SEND_FAILURES)[number];
export const sendFailure = pgEnum('send_failure_t', SEND_FAILURES);

/** Enum `dm_kind_t` [SQL]. */
export const DM_KINDS = ['direct_spec', 'group_member'] as const;
export type DmKind = (typeof DM_KINDS)[number];
export const dmKind = pgEnum('dm_kind_t', DM_KINDS);

/** Enum `dm_status_t` [SQL]. `responded_at` is null exactly for pending, filtered, expired (CHECK). */
export const DM_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'blocked',
  'expired',
  'filtered',
] as const;
export type DmStatus = (typeof DM_STATUSES)[number];
export const dmStatus = pgEnum('dm_status_t', DM_STATUSES);

/** Enum `call_kind_t` [SQL] (calls are deferred, OD-20). */
export const CALL_KINDS = ['audio', 'video'] as const;
export type CallKind = (typeof CALL_KINDS)[number];
export const callKind = pgEnum('call_kind_t', CALL_KINDS);

/** Enum `call_status_t` [SQL]. */
export const CALL_STATUSES = ['ringing', 'active', 'missed', 'declined', 'ended', 'failed'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];
export const callStatus = pgEnum('call_status_t', CALL_STATUSES);

/**
 * Enum `feeling_t` [SQL]. Shared with the date check-in; `call_feedback.feeling` refuses
 * `noshow` (CHECK), so a call answer is great, ok or bad.
 */
export const FEELINGS = ['great', 'ok', 'noshow', 'bad'] as const;
export type Feeling = (typeof FEELINGS)[number];
export const feeling = pgEnum('feeling_t', FEELINGS);

/** `intro_sessions.outcome` CHECK. */
export const INTRO_OUTCOMES = ['both_keep', 'moved_on', 'expired', 'skipped_to_chat'] as const;
export type IntroOutcome = (typeof INTRO_OUTCOMES)[number];

/** `conversations.opened_via` CHECK. */
export const CONVERSATION_OPENED_VIAS = ['both_keep', 'skip_intro', 'dm_accepted'] as const;
export type ConversationOpenedVia = (typeof CONVERSATION_OPENED_VIAS)[number];

/** `conversations.closed_reason` CHECK (migration 0072 adds `expired`). */
export const CONVERSATION_CLOSED_REASONS = [
  'unmatched',
  'blocked',
  'account_deleted',
  'moderation',
  'declined',
  // GAP-MOD08-20 (migration 0072): an intro or request that expired.
  'expired',
] as const;
export type ConversationClosedReason = (typeof CONVERSATION_CLOSED_REASONS)[number];

/** `conversation_participants.read_only_reason` CHECK. */
export const READ_ONLY_REASONS = ['plan_lapsed', 'restricted'] as const;
export type ReadOnlyReason = (typeof READ_ONLY_REASONS)[number];

/** `message_failures.resolution` CHECK. */
export const SEND_FAILURE_RESOLUTIONS = ['sent', 'edited', 'deleted', 'upgraded'] as const;
export type SendFailureResolution = (typeof SEND_FAILURE_RESOLUTIONS)[number];

/**
 * One server-side 1-Minute Intro per match (UNIQUE `match_id`), pair in canonical order
 * (`user_a < user_b`). `duration_s` 30–300; `started_at` only once both have opened it;
 * `ends_at = started_at + duration_s` unless `untimed`. `decide_by` is the MF3 24-hour limit.
 */
export const introSessions = pgTable('intro_sessions', {
  id: uuid().primaryKey().default(uuidV7),
  matchId: uuid('match_id').notNull(),
  userA: uuid('user_a').notNull(),
  userB: uuid('user_b').notNull(),
  status: introStatus().notNull().default('waiting'),
  aOpenedAt: timestamp('a_opened_at', TIMESTAMPTZ),
  bOpenedAt: timestamp('b_opened_at', TIMESTAMPTZ),
  startedAt: timestamp('started_at', TIMESTAMPTZ),
  endsAt: timestamp('ends_at', TIMESTAMPTZ),
  durationS: smallint('duration_s').notNull().default(60),
  untimed: boolean().notNull().default(false),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
  skippedBy: uuid('skipped_by'),
  outcome: text().$type<IntroOutcome>(),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  decideBy: timestamp('decide_by', TIMESTAMPTZ),
  /** When both members were told the expired intro ended (migration 0083, TRX-256). */
  decidedAnnouncedAt: timestamp('decided_announced_at', TIMESTAMPTZ),
});

/**
 * One text (`body`, 1–1,000; the API enforces `intro.text_max_chars`) or one voice note
 * (`media_id`, `duration_ms` 300–20,000, `transcript` for moderation) per person per intro
 * (UNIQUE `intro_session_id, sender_id`). Deleted at `delete_after` unless `kept`.
 */
export const introMessages = pgTable('intro_messages', {
  id: uuid().primaryKey().default(uuidV7),
  introSessionId: uuid('intro_session_id').notNull(),
  senderId: uuid('sender_id').notNull(),
  kind: introMessageKind().notNull(),
  body: text(),
  mediaId: uuid('media_id'),
  durationMs: integer('duration_ms'),
  transcript: text(),
  safetyVerdict: safetyVerdict('safety_verdict').notNull().default('clean'),
  kept: boolean().notNull().default(false),
  deleteAfter: timestamp('delete_after', TIMESTAMPTZ)
    .notNull()
    .default(sql`(now() + '30 days'::interval)`),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** MF3 decisions: blind and final; `trg_intro_decisions_final` refuses every update. */
export const introDecisions = pgTable(
  'intro_decisions',
  {
    introSessionId: uuid('intro_session_id').notNull(),
    userId: uuid('user_id').notNull(),
    decision: introDecision().notNull(),
    decidedAt: timestamp('decided_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.introSessionId, table.userId] })],
);

/**
 * One-to-one threads, one live thread per pair (`uq_conv_live_pair`, `user_a < user_b`).
 * `last_message_preview` at most 120 characters.
 */
export const conversations = pgTable('conversations', {
  id: uuid().primaryKey().default(uuidV7),
  kind: conversationKind().notNull(),
  userA: uuid('user_a').notNull(),
  userB: uuid('user_b').notNull(),
  matchId: uuid('match_id'),
  introSessionId: uuid('intro_session_id'),
  state: conversationState().notNull().default('open'),
  openedVia: text('opened_via').$type<ConversationOpenedVia>(),
  lastMessageAt: timestamp('last_message_at', TIMESTAMPTZ),
  lastMessagePreview: text('last_message_preview'),
  lastSenderId: uuid('last_sender_id'),
  messageCount: integer('message_count').notNull().default(0),
  moneyWarningShownAt: timestamp('money_warning_shown_at', TIMESTAMPTZ),
  closedAt: timestamp('closed_at', TIMESTAMPTZ),
  closedReason: text('closed_reason').$type<ConversationClosedReason>(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * Per-member thread state. `holds_slot` exactly while `slot_acquired_at` is set (CHECK).
 * `send_read_receipts` null inherits `user_settings`. Row-level security (`cp_member_read`,
 * `cp_member_update`, migration 0071): a member reads and updates only their own row, and only
 * the columns roles.sql grants; rows are inserted and deleted by definer functions and the worker.
 */
export const conversationParticipants = pgTable(
  'conversation_participants',
  {
    conversationId: uuid('conversation_id').notNull(),
    userId: uuid('user_id').notNull(),
    holdsSlot: boolean('holds_slot').notNull().default(false),
    slotAcquiredAt: timestamp('slot_acquired_at', TIMESTAMPTZ),
    lastReadMessageId: uuid('last_read_message_id'),
    lastReadAt: timestamp('last_read_at', TIMESTAMPTZ),
    unreadCount: integer('unread_count').notNull().default(0),
    mutedUntil: timestamp('muted_until', TIMESTAMPTZ),
    archivedAt: timestamp('archived_at', TIMESTAMPTZ),
    hiddenAt: timestamp('hidden_at', TIMESTAMPTZ),
    readOnlyReason: text('read_only_reason').$type<ReadOnlyReason>(),
    joinedAt: timestamp('joined_at', TIMESTAMPTZ).notNull().defaultNow(),
    sendReadReceipts: boolean('send_read_receipts'),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.userId] })],
);

/**
 * Chat messages: the parent of a table partitioned monthly by `created_at`
 * (`messages_default` takes a month with no partition; `partitions.ensure`); queries and inserts
 * name the parent. The key is `(conversation_id, id, created_at)`, so a message is addressed by
 * all three (keyset pagination on `conversation_id, created_at`). `body` at most 2,000.
 * Row-level security: `messages_read` (a participant whose row is not hidden) and
 * `messages_send` (as yourself, into a thread you are in).
 */
export const messages = pgTable(
  'messages',
  {
    conversationId: uuid('conversation_id').notNull(),
    id: uuid().notNull().default(uuidV7),
    createdAt: timestamp('created_at', MESSAGE_KEY_TIMESTAMP).notNull().defaultNow(),
    senderId: uuid('sender_id'),
    kind: messageKind().notNull().default('text'),
    body: text(),
    replyToId: uuid('reply_to_id'),
    effectKey: text('effect_key'),
    meetupId: uuid('meetup_id'),
    safetyFlags: text('safety_flags').array().notNull().default(sql`'{}'`),
    safetyVerdict: safetyVerdict('safety_verdict').notNull().default('clean'),
    editedAt: timestamp('edited_at', TIMESTAMPTZ),
    deletedAt: timestamp('deleted_at', TIMESTAMPTZ),
    /** Set once purge_messages() pass b has checked this deleted message's chat media (0340). */
    mediaReleasedAt: timestamp('media_released_at', TIMESTAMPTZ),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.id, table.createdAt] })],
);

/** Send idempotency for the offline outbox; insert first, in the message's transaction. 7 days. */
export const messageClientIds = pgTable(
  'message_client_ids',
  {
    senderId: uuid('sender_id').notNull(),
    clientMsgId: uuid('client_msg_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    messageId: uuid('message_id').notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.senderId, table.clientMsgId] })],
);

/** Images and voice notes in chat, `position` 0–9; points at a message by its full key. */
export const messageAttachments = pgTable('message_attachments', {
  id: uuid().primaryKey().default(uuidV7),
  conversationId: uuid('conversation_id').notNull(),
  messageId: uuid('message_id').notNull(),
  messageCreatedAt: timestamp('message_created_at', MESSAGE_KEY_TIMESTAMP).notNull(),
  mediaId: uuid('media_id').notNull(),
  position: smallint().notNull().default(0),
});

/** One reaction per member per message; `emoji` 1–16 characters (member content). */
export const messageReactions = pgTable(
  'message_reactions',
  {
    conversationId: uuid('conversation_id').notNull(),
    messageId: uuid('message_id').notNull(),
    messageCreatedAt: timestamp('message_created_at', MESSAGE_KEY_TIMESTAMP).notNull(),
    userId: uuid('user_id').notNull(),
    emoji: text().notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.messageId, table.userId] })],
);

/**
 * ES6 "Not sent, tap to retry" (UNIQUE `sender_id, client_msg_id`). No body is stored, only
 * `body_hash`; `retry_count` 0–20. Retention 30 days.
 */
export const messageFailures = pgTable('message_failures', {
  id: uuid().primaryKey().default(uuidV7),
  conversationId: uuid('conversation_id'),
  senderId: uuid('sender_id').notNull(),
  clientMsgId: uuid('client_msg_id').notNull(),
  reason: sendFailure().notNull(),
  matchedRuleIds: uuid('matched_rule_ids').array().notNull().default(sql`'{}'`),
  bodyHash: sha256Hash('body_hash'),
  retryCount: smallint('retry_count').notNull().default(0),
  lastRetryAt: timestamp('last_retry_at', TIMESTAMPTZ),
  resolution: text().$type<SendFailureResolution>(),
  resolvedAt: timestamp('resolved_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * D11 Direct Specs and group-member DMs, one per conversation (UNIQUE `conversation_id`), one
 * pending per direction (`uq_dm_pending_pair`). `note` 1–200; `group_id` set for `group_member`.
 */
export const dmRequests = pgTable('dm_requests', {
  id: uuid().primaryKey().default(uuidV7),
  conversationId: uuid('conversation_id').notNull(),
  senderId: uuid('sender_id').notNull(),
  recipientId: uuid('recipient_id').notNull(),
  kind: dmKind().notNull(),
  note: text().notNull(),
  groupId: uuid('group_id'),
  status: dmStatus().notNull().default('pending'),
  isCrossBorder: boolean('is_cross_border').notNull().default(false),
  spamScore: real('spam_score'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  respondedAt: timestamp('responded_at', TIMESTAMPTZ),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ)
    .notNull()
    .default(sql`(now() + '14 days'::interval)`),
  repliedPromptAnswerId: uuid('replied_prompt_answer_id'),
});

/** MF4 calls (deferred, OD-20): metadata only, never a recording. UNIQUE `daily_room_name`. */
export const calls = pgTable('calls', {
  id: uuid().primaryKey().default(uuidV7),
  conversationId: uuid('conversation_id').notNull(),
  callerId: uuid('caller_id').notNull(),
  calleeId: uuid('callee_id').notNull(),
  kind: callKind().notNull(),
  dailyRoomName: text('daily_room_name').notNull(),
  status: callStatus().notNull().default('ringing'),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull().defaultNow(),
  answeredAt: timestamp('answered_at', TIMESTAMPTZ),
  endedAt: timestamp('ended_at', TIMESTAMPTZ),
  durationS: integer('duration_s'),
  endReason: text('end_reason'),
});

/** MF5 "How did it feel?", private; one per member per call. */
export const callFeedback = pgTable(
  'call_feedback',
  {
    callId: uuid('call_id').notNull(),
    userId: uuid('user_id').notNull(),
    feeling: feeling().notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.callId, table.userId] })],
);

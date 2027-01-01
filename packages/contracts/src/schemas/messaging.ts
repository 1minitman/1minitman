import { z } from '@hono/zod-openapi';
import {
  MatchViewSchema,
  photoVariantFields,
  PhotoVariantsSchema,
  SpecCardSchema,
} from './discovery';
import { CursorSchema } from './primitives';
import { boundedText } from './text';

// The 1-Minute Intro, chat, Direct Specs and calls (MOD-08-API-01, P-0439; MOD-08 plan §4.1,
// §4.2; TRX-241). The value lists mirror the schema's enums and CHECKs (migration 0001 and later);
// the contracts package does not depend on the database package, so `apps/api`
// `surfaces/messaging-enums.test.ts` pins them to the database's labels. Wire fields are
// snake_case (GAP-STD15-03: the source's `clientMsgId`, `effectKey`, `replyTo`, `mediaId`,
// `targetId`, `promptAnswerId`, `sendReadReceipts` and `conversationId` are `client_msg_id`,
// `effect_key`, `reply_to`, `media_id`, `target_id`, `prompt_answer_id`, `send_read_receipts` and
// `conversation_id`). The hard bounds here are the database ceilings; the admin-managed limits
// below them (`intro.text_max_chars`, `chat.message_max_chars`, `direct_spec.note_max`,
// `intro.voice_max_seconds`) are read from `GET /v1/config` and enforced by the API. The ceilings
// are code points (`char_length`), so they bound request bodies (`boundedText`); response text
// carries no length bound. Shapes the sources leave open are listed in GAP-MOD08-19. The effects
// catalogue is `GET /v1/options/message-effects` (TRX-035, `schemas/catalogues.ts`).

// ---- Value lists (database enums and CHECKs) ----

/** Enum `intro_status_t`. */
export const INTRO_STATUSES = ['waiting', 'live', 'ended', 'decided', 'expired'] as const;
export const IntroStatusSchema = z.enum(INTRO_STATUSES).openapi('IntroStatus');

/** Enum `intro_decision_t`: MF3 Keep talking or Move on. */
export const INTRO_DECISIONS = ['keep', 'move_on'] as const;
export const IntroDecisionSchema = z.enum(INTRO_DECISIONS).openapi('IntroDecision');

/** `intro_sessions.outcome` CHECK. */
export const INTRO_OUTCOMES = ['both_keep', 'moved_on', 'expired', 'skipped_to_chat'] as const;
export const IntroOutcomeSchema = z.enum(INTRO_OUTCOMES).openapi('IntroOutcome');

/** Enum `prompt_answer_kind_t`: an intro message is one text or one voice note (rule 3). */
export const INTRO_MESSAGE_KINDS = ['text', 'voice'] as const;
export const IntroMessageKindSchema = z.enum(INTRO_MESSAGE_KINDS).openapi('IntroMessageKind');

/** Enum `conversation_kind_t`. */
export const CONVERSATION_KINDS = ['match', 'direct_spec', 'group_dm'] as const;
export const ConversationKindSchema = z.enum(CONVERSATION_KINDS).openapi('ConversationKind');

/** Enum `conversation_state_t`. */
export const CONVERSATION_STATES = ['request', 'open', 'read_only', 'closed'] as const;
export const ConversationStateSchema = z.enum(CONVERSATION_STATES).openapi('ConversationState');

/** `conversations.opened_via` CHECK. */
export const CONVERSATION_OPENED_VIA = ['both_keep', 'skip_intro', 'dm_accepted'] as const;

/**
 * `conversations.closed_reason` CHECK. `expired` is added by migration 0072 (a request that
 * lapsed, `dm.expire`; GAP-MOD08-20, ruled by `api-coordinator`).
 */
export const CONVERSATION_CLOSED_REASONS = [
  'unmatched',
  'blocked',
  'account_deleted',
  'moderation',
  'declined',
  'expired',
] as const;
export const ConversationClosedReasonSchema = z
  .enum(CONVERSATION_CLOSED_REASONS)
  .openapi('ConversationClosedReason');

/** `conversation_participants.read_only_reason` CHECK (D9 read-only states). */
export const READ_ONLY_REASONS = ['plan_lapsed', 'restricted'] as const;
export const ReadOnlyReasonSchema = z.enum(READ_ONLY_REASONS).openapi('ReadOnlyReason');

/** Enum `message_kind_t`. */
export const MESSAGE_KINDS = [
  'text',
  'voice',
  'image',
  'system',
  'date_invite',
  'intro_recap',
] as const;
export const MessageKindSchema = z.enum(MESSAGE_KINDS).openapi('MessageKind');

/** The kinds a member sends; `system`, `date_invite` (MOD-13) and `intro_recap` are written by the server. */
export const SENDABLE_MESSAGE_KINDS = [
  'text',
  'voice',
  'image',
] as const satisfies readonly (typeof MESSAGE_KINDS)[number][];

/** Enum `safety_verdict_t`. A `blocked` message is never stored (CHECK), so none is ever read. */
export const SAFETY_VERDICTS = ['clean', 'warned', 'blocked'] as const;
/** The verdicts a stored message can carry: `warned` shows the receiver the D9 warning. */
export const STORED_SAFETY_VERDICTS = [
  'clean',
  'warned',
] as const satisfies readonly (typeof SAFETY_VERDICTS)[number][];

/**
 * Enum `send_failure_t`: why a message was not sent (ES6, `message_failures.reason`). Each value
 * but `no_connection` (a client code, 1MM-STD-13 §4.2) and `other` is also the problem `reason`
 * the send endpoint answers with, so the client maps the problem straight to its ES6 state.
 */
export const SEND_FAILURE_REASONS = [
  'no_connection',
  'safety_filter',
  'conversation_limit',
  'blocked',
  'restricted',
  'rate_limited',
  'other',
] as const;
export const SendFailureReasonSchema = z.enum(SEND_FAILURE_REASONS).openapi('SendFailureReason');
export type SendFailureReason = z.infer<typeof SendFailureReasonSchema>;

/** Enum `dm_kind_t`. */
export const DM_KINDS = ['direct_spec', 'group_member'] as const;
export const DmKindSchema = z.enum(DM_KINDS).openapi('DmKind');

/** Enum `dm_status_t`. */
export const DM_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'blocked',
  'expired',
  'filtered',
] as const;
export const DmStatusSchema = z.enum(DM_STATUSES).openapi('DmStatus');

/** H7's two lists: the inbox and Filtered (likely spam, rule 18). */
export const REQUEST_LISTS = [
  'pending',
  'filtered',
] as const satisfies readonly (typeof DM_STATUSES)[number][];

/** Enum `call_kind_t` (deferred, [OD-20]). */
export const CALL_KINDS = ['audio', 'video'] as const;
export const CallKindSchema = z.enum(CALL_KINDS).openapi('CallKind');

/** Enum `call_status_t` (deferred). */
export const CALL_STATUSES = [
  'ringing',
  'active',
  'missed',
  'declined',
  'ended',
  'failed',
] as const;
export const CallStatusSchema = z.enum(CALL_STATUSES).openapi('CallStatus');

/** Enum `feeling_t`. `noshow` is a meet-up feeling (MOD-13): `call_feedback` refuses it (CHECK). */
export const FEELINGS = ['great', 'ok', 'noshow', 'bad'] as const;
/** MF5 "How did it feel?" */
export const CALL_FEELINGS = [
  'great',
  'ok',
  'bad',
] as const satisfies readonly (typeof FEELINGS)[number][];
export const CallFeelingSchema = z.enum(CALL_FEELINGS).openapi('CallFeeling');

// ---- Bounds (database ceilings) ----

/** `intro_messages.body` ceiling; the admin cap is `intro.text_max_chars` (280, range 1–1,000). */
export const INTRO_TEXT_CEILING = 1000;
/** `intro_messages.duration_ms` CHECK; the admin cap is `intro.voice_max_seconds` (20, range 5–20). */
export const INTRO_VOICE_MIN_MS = 300;
export const INTRO_VOICE_CEILING_MS = 20_000;
/** `messages.body` ceiling; the admin cap is `chat.message_max_chars` (2,000, TRX-051). */
export const MESSAGE_BODY_CEILING = 2000;
/** `conversations.last_message_preview` CHECK. */
export const MESSAGE_PREVIEW_MAX = 120;
/** `message_attachments.position` 0–9: at most 10 attachments per message. */
export const MESSAGE_ATTACHMENTS_MAX = 10;
/** `message_reactions.emoji` 1–16 characters. */
export const REACTION_EMOJI_MAX = 16;
/** `dm_requests.note` 1–200; the admin cap is `direct_spec.note_max` (200). */
export const DIRECT_SPEC_NOTE_MAX = 200;
/** `GET /v1/conversations/search`: at least 2 characters [TR §8.2]; the upper bound is GAP-MOD08-19. */
export const CONVERSATION_SEARCH_MIN = 2;
export const CONVERSATION_SEARCH_MAX = 100;
/** `intro_sessions.duration_s` CHECK. */
export const INTRO_DURATION_MIN_S = 30;
export const INTRO_DURATION_MAX_S = 300;

/** A `message_effects.key` (`confetti`, `hearts`, `wink`, `spotlight`; catalogue A24). */
export const EffectKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/)
  .openapi('EffectKey');

// ---- Params, notices and pages ----

export const IntroIdParamsSchema = z.object({ id: z.uuid() });
export const ConversationIdParamsSchema = z.object({ id: z.uuid() });
export const MessageIdParamsSchema = z.object({ id: z.uuid() });
export const RequestIdParamsSchema = z.object({ id: z.uuid() });
export const CallIdParamsSchema = z.object({ id: z.uuid() });

/**
 * The Gold fair-use notice (TRX-001, GAP-MOD08-02): on a response that opens a conversation
 * (decision `both_keep`, skip, accept) once the member is over
 * `chat.gold_new_conversations_daily_soft_cap` today. Nothing is refused; `key` is an i18n key.
 */
export const FAIR_USE_NOTICE_KEY = 'chat.fair_use';
export const FairUseNoticeSchema = z
  .object({ key: z.literal(FAIR_USE_NOTICE_KEY) })
  .openapi('FairUseNotice');

export const CursorOnlyQuerySchema = z.object({ cursor: CursorSchema.optional() });

const memberPage = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    next_cursor: CursorSchema.nullable(),
    has_more: z.boolean(),
  });

// ---- Matches (D8 fresh row, MF3) ----

/**
 * One row of `GET /v1/matches` (D8 fresh matches, `v_fresh_matches`): the match as
 * `GET /v1/matches/{id}` returns it (MOD-07's contract, GAP-MOD07-16) plus the intro session's
 * state and `decide_by`.
 */
export const MatchSummarySchema = z
  .object({
    ...MatchViewSchema.shape,
    intro_status: IntroStatusSchema.nullable(),
    decide_by: z.iso.datetime().nullable(),
  })
  .openapi('MatchSummary');

export const MatchesPageSchema = memberPage(MatchSummarySchema).openapi('MatchesPage');

// ---- The 1-Minute Intro (D6, MF2, MF3) ----

/** One intro message as its session's members read it. */
export const IntroMessageSchema = z
  .object({
    id: z.uuid(),
    intro_session_id: z.uuid(),
    sender_id: z.uuid(),
    kind: IntroMessageKindSchema,
    body: z.string().nullable(),
    media_id: z.uuid().nullable(),
    duration_ms: z.number().int().min(INTRO_VOICE_MIN_MS).max(INTRO_VOICE_CEILING_MS).nullable(),
    /**
     * The voice note's short-lived read URL and when it lapses (P-0809): null for text, and null
     * when it cannot be signed (not processed, removed, or the members are blocked).
     */
    url: z.url().nullable(),
    url_expires_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('IntroMessage');

/**
 * The intro session as the caller sees it (`POST /v1/intros/{id}/open`, safe to repeat).
 * `started_at` and `ends_at` are set once both members are present (rule 2); `ends_at` stays
 * null when `untimed`. `messages` are those sent so far (at most one each, rule 3): no event
 * announces the other member's note (GAP-MOD08-19), so the client reads it here.
 */
export const IntroSessionSchema = z
  .object({
    id: z.uuid(),
    match_id: z.uuid(),
    status: IntroStatusSchema,
    my_opened_at: z.iso.datetime().nullable(),
    other_opened_at: z.iso.datetime().nullable(),
    started_at: z.iso.datetime().nullable(),
    ends_at: z.iso.datetime().nullable(),
    duration_s: z.number().int().min(INTRO_DURATION_MIN_S).max(INTRO_DURATION_MAX_S),
    untimed: z.boolean(),
    expires_at: z.iso.datetime(),
    decide_by: z.iso.datetime().nullable(),
    outcome: IntroOutcomeSchema.nullable(),
    messages: z.array(IntroMessageSchema).max(2),
  })
  .openapi('IntroSession');

/**
 * `POST /v1/intros/{id}/message`: one text (`body`, at most `intro.text_max_chars`) or one voice
 * note (`media_id` of a completed `voice_intro` upload, at most `intro.voice_max_seconds`).
 */
export const IntroMessageRequestSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('text'),
        body: boundedText({ min: 1, max: INTRO_TEXT_CEILING, multiline: true }),
      })
      .strict(),
    z.object({ kind: z.literal('voice'), media_id: z.uuid() }).strict(),
  ])
  .openapi('IntroMessageRequest');

/** `POST /v1/intros/{id}/decision`: blind and final (rule 5). */
export const IntroDecisionRequestSchema = z
  .object({ decision: IntroDecisionSchema })
  .strict()
  .openapi('IntroDecisionRequest');

/** `decide_intro()`'s result: `waiting` until both have chosen. */
export const INTRO_DECISION_RESULTS = ['waiting', 'both_keep', 'moved_on'] as const;

export const IntroDecisionResultSchema = z
  .object({
    outcome: z.enum(INTRO_DECISION_RESULTS),
    /** Set with `both_keep`: the new conversation. */
    conversation_id: z.uuid().optional(),
    notice: FairUseNoticeSchema.optional(),
  })
  .openapi('IntroDecisionResult');

/** `POST /v1/intros/{id}/skip` (Premium and Gold, `chat.skip_intro`). */
export const IntroSkipResultSchema = z
  .object({
    outcome: z.literal('skipped_to_chat'),
    conversation_id: z.uuid(),
    notice: FairUseNoticeSchema.optional(),
  })
  .openapi('IntroSkipResult');

// ---- Messages ----

/** An attachment (`message_attachments`); `url` is a short-lived read URL, null until ready. */
export const MessageAttachmentSchema = z
  .object({
    id: z.uuid(),
    media_id: z.uuid(),
    position: z
      .number()
      .int()
      .min(0)
      .max(MESSAGE_ATTACHMENTS_MAX - 1),
    url: z.url().nullable(),
    /** When `url` lapses (P-0862, GAP-MOD08-67); null when there is no URL. */
    url_expires_at: z.iso.datetime().nullable(),
    /** A voice note's length in milliseconds (P-0862); null for an image or when not signed. */
    duration_ms: z.number().int().nonnegative().nullable(),
  })
  .openapi('MessageAttachment');

export const MessageReactionSchema = z
  .object({
    message_id: z.uuid(),
    user_id: z.uuid(),
    emoji: z.string().min(1),
    created_at: z.iso.datetime(),
  })
  .openapi('MessageReaction');

/**
 * A message as a participant reads it. A deleted message keeps its row with `body` null and
 * `deleted_at` set. `safety_verdict` `warned` drives the receiver's D9 warning (rule 14);
 * `safety_flags` is always empty (P-1032). Member text is rendered as text, never auto-linked
 * (rule 23).
 */
export const MessageSchema = z
  .object({
    id: z.uuid(),
    conversation_id: z.uuid(),
    sender_id: z.uuid().nullable(),
    kind: MessageKindSchema,
    body: z.string().nullable(),
    reply_to_id: z.uuid().nullable(),
    effect_key: EffectKeySchema.nullable(),
    meetup_id: z.uuid().nullable(),
    safety_verdict: z.enum(STORED_SAFETY_VERDICTS),
    safety_flags: z.array(z.string()).meta({
      description:
        'Always empty, for the sender and the receiver alike (P-1032, TRX-808): the filter’s rule keys are its internals. The receiver’s warning is `safety_verdict` `warned`.',
    }),
    attachments: z.array(MessageAttachmentSchema).max(MESSAGE_ATTACHMENTS_MAX),
    reactions: z.array(MessageReactionSchema),
    created_at: z.iso.datetime(),
    deleted_at: z.iso.datetime().nullable(),
  })
  .openapi('Message');

export const AttachmentRefSchema = z
  .object({
    media_id: z.uuid(),
    position: z
      .number()
      .int()
      .min(0)
      .max(MESSAGE_ATTACHMENTS_MAX - 1),
  })
  .strict()
  .openapi('AttachmentRef');

/**
 * The send body's fields, shared by `POST /v1/conversations/{id}/messages` and the WebSocket
 * `message.send` (same validation, §4.2). `client_msg_id` is the idempotency key
 * (`message_client_ids`): a repeat returns the original message. `body` is at most
 * `chat.message_max_chars`; text needs a body, voice exactly one attachment (`chat_voice`), image
 * one or more (`chat_image`; the per-message cap `chat.images_per_message_max` is GAP-MOD08-08).
 * `effect_key` needs `chat.message_effects` and an active effect whose `min_role` the sender meets
 * (rule 11); the catalogue is `GET /v1/options/message-effects` (TRX-035).
 */
const sendMessageFields = {
  client_msg_id: z.uuid(),
  kind: z.enum(SENDABLE_MESSAGE_KINDS),
  body: boundedText({ min: 1, max: MESSAGE_BODY_CEILING, multiline: true }).optional(),
  effect_key: EffectKeySchema.optional(),
  reply_to: z.uuid().optional(),
  attachments: z.array(AttachmentRefSchema).max(MESSAGE_ATTACHMENTS_MAX).optional(),
};

type SendFields = {
  kind: (typeof SENDABLE_MESSAGE_KINDS)[number];
  body?: string | undefined;
  attachments?: { position: number }[] | undefined;
};

const checkSend = (value: SendFields, ctx: z.RefinementCtx) => {
  const count = value.attachments?.length ?? 0;
  if (value.kind === 'text' && value.body === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['body'],
      message: 'Required',
      params: { field_code: 'required' },
    });
  }
  if (value.kind === 'voice' && count !== 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['attachments'],
      message: 'A voice message has exactly one attachment',
      params: { field_code: 'out_of_range' },
    });
  }
  if (value.kind === 'image' && count === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['attachments'],
      message: 'Required',
      params: { field_code: 'required' },
    });
  }
  const positions = (value.attachments ?? []).map((a) => a.position);
  if (new Set(positions).size !== positions.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['attachments'],
      message: 'Positions must be unique',
      params: { field_code: 'invalid_format' },
    });
  }
};

export const SendMessageRequestSchema = z
  .object(sendMessageFields)
  .strict()
  .superRefine(checkSend)
  .openapi('SendMessageRequest');

export const SendMessageResultSchema = z
  .object({
    message: MessageSchema,
    /** True for a repeat of a known `client_msg_id`: the original message, nothing written. */
    replayed: z.boolean(),
  })
  .openapi('SendMessageResult');

/** `POST /v1/conversations/{id}/read`: the watermark only moves forward. */
export const ReadMarkRequestSchema = z
  .object({ last_read_message_id: z.uuid() })
  .strict()
  .openapi('ReadMarkRequest');

/** `PUT /v1/messages/{id}/reaction`: one emoji per member per message (set: GAP-MOD08-09). */
export const ReactionSetRequestSchema = z
  .object({ emoji: boundedText({ min: 1, max: REACTION_EMOJI_MAX }) })
  .strict()
  .openapi('MessageReactionRequest');

// ---- Conversations ----

/** A D8 row (`v_chat_list`); closed, hidden and archived conversations are not listed. */
export const ConversationRowSchema = z
  .object({
    conversation_id: z.uuid(),
    kind: ConversationKindSchema,
    state: ConversationStateSchema,
    /**
     * The match a match chat came from, for D10's Unmatch (`POST /v1/matches/{id}/unmatch`; P-0837,
     * GAP-MOD08-64); null for a Direct Spec chat, and once the match row is gone.
     */
    match_id: z.uuid().nullable(),
    other_user_id: z.uuid(),
    /** Null when the other member's profile is hidden or blocked: a placeholder (TRX-255). */
    other_nickname: z.string().nullable(),
    other_photo_url: z.url().nullable(),
    /** P-1106: the photo's media id and named sizes, both null when `other_photo_url` is. */
    other_photo_media_id: z.uuid().nullable().optional(),
    other_photo_variants: PhotoVariantsSchema.nullable().optional(),
    last_message_at: z.iso.datetime().nullable(),
    last_message_preview: z.string().nullable(),
    unread_count: z.number().int().nonnegative(),
    holds_slot: z.boolean(),
    muted: z.boolean(),
    read_only_reason: ReadOnlyReasonSchema.nullable(),
  })
  .openapi('ConversationRow');

export const ConversationsPageSchema =
  memberPage(ConversationRowSchema).openapi('ConversationsPage');

/**
 * `GET /v1/conversations/search`: nicknames and message bodies in the caller's own conversations
 * (GAP-MOD08-12, Recommendation); `conversation_id` limits it to one thread (D10 search in chat).
 */
export const ConversationSearchQuerySchema = z.object({
  q: boundedText({ min: CONVERSATION_SEARCH_MIN, max: CONVERSATION_SEARCH_MAX }),
  conversation_id: z.uuid().optional(),
  cursor: CursorSchema.optional(),
});

export const ConversationSearchHitSchema = z
  .object({
    conversation_id: z.uuid(),
    other_user_id: z.uuid(),
    /** Null when the other member's profile is hidden or blocked: a placeholder (TRX-255). */
    other_nickname: z.string().nullable(),
    other_photo_url: z.url().nullable(),
    /** P-1106: as on `ConversationRow`. */
    other_photo_media_id: z.uuid().nullable().optional(),
    other_photo_variants: PhotoVariantsSchema.nullable().optional(),
    /** `nickname` when the other member's name matched; `message` for a message body. */
    matched: z.enum(['nickname', 'message']),
    message_id: z.uuid().nullable(),
    message_preview: z.string().nullable(),
    message_created_at: z.iso.datetime().nullable(),
  })
  .openapi('ConversationSearchHit');

export const ConversationSearchPageSchema = memberPage(ConversationSearchHitSchema).openapi(
  'ConversationSearchPage',
);

/** The caller's own state in a conversation (`conversation_participants`). */
export const ParticipantStateSchema = z
  .object({
    conversation_id: z.uuid(),
    state: ConversationStateSchema,
    muted: z.boolean(),
    archived: z.boolean(),
    /** The per-chat override of `user_settings.send_read_receipts`; null inherits it (TRX-037). */
    send_read_receipts: z.boolean().nullable(),
    read_only_reason: ReadOnlyReasonSchema.nullable(),
    unread_count: z.number().int().nonnegative(),
    last_read_message_id: z.uuid().nullable(),
  })
  .openapi('ParticipantState');

/** The other member's read watermark: only for viewers with `chat.read_receipts` (Gold), rule 12. */
export const ReadWatermarkSchema = z
  .object({
    user_id: z.uuid(),
    last_read_message_id: z.uuid().nullable(),
    last_read_at: z.iso.datetime().nullable(),
  })
  .openapi('ReadWatermark');

/** `before`: the keyset cursor of the oldest message the client holds (newest first). */
export const ThreadQuerySchema = z.object({ before: CursorSchema.optional() });

/**
 * The other member of the conversation as D9's header and Report/Block target show them (P-0837,
 * GAP-MOD08-63). `user_id` always; `nickname`, `photo_url` and `is_verified` only while their
 * profile is readable (not hidden, no block either way, not erased): otherwise null, null, false,
 * as the chat list shows the placeholder.
 */
export const ThreadOtherSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string().nullable(),
    photo_url: z.url().nullable(),
    ...photoVariantFields,
    is_verified: z.boolean(),
  })
  .openapi('ThreadOther');
export type ThreadOther = z.infer<typeof ThreadOtherSchema>;

export const ThreadPageSchema = z
  .object({
    participant: ParticipantStateSchema,
    /** As `ConversationRow.match_id` (P-0837, GAP-MOD08-64): null for a Direct Spec chat. */
    match_id: z.uuid().nullable(),
    /** Null only when the conversation has no other member row (never for a live thread). */
    other: ThreadOtherSchema.nullable(),
    items: z.array(MessageSchema),
    /** Pass as `before` for the next older page; null at the start of the thread. */
    next_before: CursorSchema.nullable(),
    /** Null unless the viewer has `chat.read_receipts` and the other member sends receipts. */
    read_watermark: ReadWatermarkSchema.nullable(),
  })
  .openapi('ThreadPage');

/** `PATCH /v1/conversations/{id}`: at least one field; last write wins. */
export const ConversationPatchSchema = z
  .object({
    muted: z.boolean().optional(),
    archived: z.boolean().optional(),
    send_read_receipts: z.boolean().nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Name at least one field to change' })
  .openapi('ConversationPatch');

/** D10 shared media. */
export const ConversationMediaItemSchema = z
  .object({
    ...MessageAttachmentSchema.shape,
    message_id: z.uuid(),
    kind: MessageKindSchema,
    created_at: z.iso.datetime(),
  })
  .openapi('ConversationMediaItem');

export const ConversationMediaPageSchema = memberPage(ConversationMediaItemSchema).openapi(
  'ConversationMediaPage',
);

// ---- Direct Specs and requests (D11, H7, H8) ----

/**
 * `POST /v1/direct-specs` (Gold). `note` is 1 to `direct_spec.note_max` characters and passes the
 * contact-detail filter; `prompt_answer_id` replies to one of the target's prompt answers
 * (`dm_requests.replied_prompt_answer_id`, TRX-037).
 */
export const DirectSpecRequestSchema = z
  .object({
    target_id: z.uuid(),
    note: boundedText({ min: 1, max: DIRECT_SPEC_NOTE_MAX, multiline: true }),
    prompt_answer_id: z.uuid().optional(),
  })
  .strict()
  .openapi('DirectSpecRequest');

/** A request as its sender sees it. */
export const DmRequestSchema = z
  .object({
    id: z.uuid(),
    conversation_id: z.uuid(),
    kind: DmKindSchema,
    status: DmStatusSchema,
    recipient_id: z.uuid(),
    note: z.string().min(1),
    prompt_answer_id: z.uuid().nullable(),
    is_cross_border: z.boolean(),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
  })
  .openapi('DmRequest');

export const RequestsQuerySchema = z.object({
  list: z.enum(REQUEST_LISTS).default('pending'),
  cursor: CursorSchema.optional(),
});

/** An H7 row: the request with the sender's card. */
export const InboxRequestSchema = z
  .object({
    id: z.uuid(),
    conversation_id: z.uuid(),
    kind: DmKindSchema,
    status: DmStatusSchema,
    note: z.string().min(1),
    prompt_answer_id: z.uuid().nullable(),
    is_cross_border: z.boolean(),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
    sender: SpecCardSchema,
  })
  .openapi('InboxRequest');

export const RequestsPageSchema = memberPage(InboxRequestSchema).openapi('RequestsPage');

/** `POST /v1/requests/{id}/accept`: the conversation is `open`, `opened_via = 'dm_accepted'`. */
export const RequestAcceptedSchema = z
  .object({ conversation_id: z.uuid(), notice: FairUseNoticeSchema.optional() })
  .openapi('RequestAccepted');

// ---- Calls (deferred, [OD-20]; 404 `feature_disabled` while `calls.enabled` is off) ----

export const CallStartRequestSchema = z
  .object({ kind: CallKindSchema })
  .strict()
  .openapi('CallStartRequest');

export const CallSchema = z
  .object({
    id: z.uuid(),
    conversation_id: z.uuid(),
    caller_id: z.uuid(),
    callee_id: z.uuid(),
    kind: CallKindSchema,
    status: CallStatusSchema,
    started_at: z.iso.datetime(),
    answered_at: z.iso.datetime().nullable(),
    ended_at: z.iso.datetime().nullable(),
    duration_s: z.number().int().nonnegative().nullable(),
  })
  .openapi('Call');

/** Start and answer: the call and a short-lived room token (its form is open: GAP-MOD08-19). */
export const CallJoinSchema = z
  .object({ call: CallSchema, room_token: z.string().min(1) })
  .openapi('CallJoin');

export const CallFeedbackRequestSchema = z
  .object({ feeling: CallFeelingSchema })
  .strict()
  .openapi('CallFeedbackRequest');

// ---- Realtime (§4.2, [TR §8.3], TRX-034) ----
//
// Frames use the envelopes of `realtime.ts` (`{type, id?, data}`); these are the `data` schemas.
// Server events go to `ch:user:{user_id}` or `ch:conv:{conversation_id}` after the Postgres write
// (§4.2 write path). The payloads of `intro.ended`, `intro.decided`, `request.updated` and
// `conversation.closed` are agreed with MOD-08's worker tasks (P-0440, P-0441).

/** Client to server: `message.send` runs the same validation and idempotency as the REST send. */
export const MESSAGE_SEND_EVENT = 'message.send';
export const MessageSendDataSchema = z
  .strictObject({ conversation_id: z.uuid(), ...sendMessageFields })
  .superRefine(checkSend);

export const INTRO_OPEN_EVENT = 'intro.open';
export const IntroOpenDataSchema = z.strictObject({ intro_session_id: z.uuid() });

export const READ_MARK_EVENT = 'read.mark';
export const ReadMarkDataSchema = z.strictObject({
  conversation_id: z.uuid(),
  last_read_message_id: z.uuid(),
});

/** `typing:{conversation_id}:{user_id}` lives 6 s; never stored in Postgres. */
export const TYPING_START_EVENT = 'typing.start';
export const TYPING_STOP_EVENT = 'typing.stop';
export const TypingChangeDataSchema = z.strictObject({ conversation_id: z.uuid() });

/** Server to client: the other member opened the intro. */
export const INTRO_OPENED_EVENT = 'intro.opened';
export const IntroOpenedDataSchema = z.strictObject({
  intro_session_id: z.uuid(),
  match_id: z.uuid(),
  user_id: z.uuid(),
  opened_at: z.iso.datetime(),
});

/** Both are present: the timer starts (rule 2). `ends_at` is null when `untimed`. */
export const INTRO_STARTED_EVENT = 'intro.started';
export const IntroStartedDataSchema = z.strictObject({
  intro_session_id: z.uuid(),
  match_id: z.uuid(),
  started_at: z.iso.datetime(),
  ends_at: z.iso.datetime().nullable(),
  duration_s: z.number().int().min(INTRO_DURATION_MIN_S).max(INTRO_DURATION_MAX_S),
  untimed: z.boolean(),
});

/**
 * P-1234 (TRX-1008): the other member sent their intro message. Ids only, no text (as the support
 * events): the client reads the session again (`POST /v1/intros/{id}/open`). Resolves the open
 * point of GAP-MOD08-19 (coordinator, 29 Dec 2026: id-only event).
 */
export const INTRO_MESSAGE_EVENT = 'intro.message';
export const IntroMessageEventDataSchema = z.strictObject({ intro_session_id: z.uuid() });

/** Time is up (D6 "time up"); MF3 opens with `decide_by`. */
export const INTRO_ENDED_EVENT = 'intro.ended';
export const IntroEndedDataSchema = z.strictObject({
  intro_session_id: z.uuid(),
  match_id: z.uuid(),
  ended_at: z.iso.datetime(),
  decide_by: z.iso.datetime(),
});

/**
 * The session's outcome. `expired` is sent by `intro.expire` when the start window or the
 * decision window lapses; no other event announces expiry (GAP-MOD08-18). `conversation_id` is
 * set with `both_keep`.
 */
export const INTRO_DECIDED_OUTCOMES = [
  'both_keep',
  'moved_on',
  'expired',
] as const satisfies readonly (typeof INTRO_OUTCOMES)[number][];
export const INTRO_DECIDED_EVENT = 'intro.decided';
export const IntroDecidedDataSchema = z.strictObject({
  intro_session_id: z.uuid(),
  match_id: z.uuid(),
  outcome: z.enum(INTRO_DECIDED_OUTCOMES),
  conversation_id: z.uuid().optional(),
});

export const MESSAGE_NEW_EVENT = 'message.new';
export const MessageNewDataSchema = z.strictObject({ message: MessageSchema });

/** A reaction set or removed (`emoji` null). */
export const MESSAGE_REACTION_EVENT = 'message.reaction';
export const MessageReactionDataSchema = z.strictObject({
  conversation_id: z.uuid(),
  message_id: z.uuid(),
  user_id: z.uuid(),
  emoji: z.string().min(1).nullable(),
});

export const MESSAGE_DELETED_EVENT = 'message.deleted';
export const MessageDeletedDataSchema = z.strictObject({
  conversation_id: z.uuid(),
  message_id: z.uuid(),
  deleted_at: z.iso.datetime(),
});

/**
 * Sent only to viewers with `chat.read_receipts` (Gold), only when the reader sends receipts, and
 * never to the sender of a request before acceptance (rule 12).
 */
export const READ_UPDATED_EVENT = 'read.updated';
export const ReadUpdatedDataSchema = z.strictObject({
  conversation_id: z.uuid(),
  user_id: z.uuid(),
  last_read_message_id: z.uuid(),
  last_read_at: z.iso.datetime(),
});

/** The D9 typing line: `typing` true on `typing.start`, false on stop or after 6 s. */
export const TYPING_EVENT = 'typing';
export const TypingDataSchema = z.strictObject({
  conversation_id: z.uuid(),
  user_id: z.uuid(),
  typing: z.boolean(),
});

/** A new request in H7 (pending or Filtered); the client reads it with `GET /v1/requests`. */
export const REQUEST_NEW_EVENT = 'request.new';
export const RequestNewDataSchema = z.strictObject({
  request_id: z.uuid(),
  conversation_id: z.uuid(),
  kind: DmKindSchema,
  status: z.enum(REQUEST_LISTS),
});

/** TRX-034: a request was answered, expired or blocked. */
export const REQUEST_UPDATED_EVENT = 'request.updated';
export const RequestUpdatedDataSchema = z.strictObject({
  request_id: z.uuid(),
  status: DmStatusSchema,
});

/** TRX-034: the conversation closed for both members (unmatch, block, decline, expiry …). */
export const CONVERSATION_CLOSED_EVENT = 'conversation.closed';
export const ConversationClosedDataSchema = z.strictObject({
  conversation_id: z.uuid(),
  reason: ConversationClosedReasonSchema,
});

/** Deferred with calls (MOD-08-API-D1). */
export const CALL_INCOMING_EVENT = 'call.incoming';
export const CallIncomingDataSchema = z.strictObject({
  call_id: z.uuid(),
  conversation_id: z.uuid(),
  caller_id: z.uuid(),
  kind: CallKindSchema,
});

/** Client-to-server events this module handles, by name. */
export const MESSAGING_CLIENT_EVENTS = {
  [MESSAGE_SEND_EVENT]: MessageSendDataSchema,
  [INTRO_OPEN_EVENT]: IntroOpenDataSchema,
  [READ_MARK_EVENT]: ReadMarkDataSchema,
  [TYPING_START_EVENT]: TypingChangeDataSchema,
  [TYPING_STOP_EVENT]: TypingChangeDataSchema,
} as const;

/** Server-to-client events this module publishes, by name. */
export const MESSAGING_SERVER_EVENTS = {
  [INTRO_OPENED_EVENT]: IntroOpenedDataSchema,
  [INTRO_STARTED_EVENT]: IntroStartedDataSchema,
  [INTRO_MESSAGE_EVENT]: IntroMessageEventDataSchema,
  [INTRO_ENDED_EVENT]: IntroEndedDataSchema,
  [INTRO_DECIDED_EVENT]: IntroDecidedDataSchema,
  [MESSAGE_NEW_EVENT]: MessageNewDataSchema,
  [MESSAGE_REACTION_EVENT]: MessageReactionDataSchema,
  [MESSAGE_DELETED_EVENT]: MessageDeletedDataSchema,
  [READ_UPDATED_EVENT]: ReadUpdatedDataSchema,
  [TYPING_EVENT]: TypingDataSchema,
  [REQUEST_NEW_EVENT]: RequestNewDataSchema,
  [REQUEST_UPDATED_EVENT]: RequestUpdatedDataSchema,
  [CONVERSATION_CLOSED_EVENT]: ConversationClosedDataSchema,
  [CALL_INCOMING_EVENT]: CallIncomingDataSchema,
} as const;

export type IntroEndedData = z.infer<typeof IntroEndedDataSchema>;
export type IntroDecidedData = z.infer<typeof IntroDecidedDataSchema>;
export type RequestUpdatedData = z.infer<typeof RequestUpdatedDataSchema>;
export type ConversationClosedData = z.infer<typeof ConversationClosedDataSchema>;
export type MessageSendData = z.infer<typeof MessageSendDataSchema>;

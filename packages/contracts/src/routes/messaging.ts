import { createRoute, z } from '@hono/zod-openapi';
import { MatchIdParamsSchema } from '../schemas/discovery';
import { IdempotencyKeySchema } from '../schemas/headers';
import {
  CallFeedbackRequestSchema,
  CallIdParamsSchema,
  CallJoinSchema,
  CallSchema,
  CallStartRequestSchema,
  ConversationIdParamsSchema,
  ConversationMediaPageSchema,
  ConversationPatchSchema,
  ConversationSearchPageSchema,
  ConversationSearchQuerySchema,
  ConversationsPageSchema,
  CursorOnlyQuerySchema,
  DirectSpecRequestSchema,
  DmRequestSchema,
  IntroDecisionRequestSchema,
  IntroDecisionResultSchema,
  IntroIdParamsSchema,
  IntroMessageRequestSchema,
  IntroMessageSchema,
  IntroSessionSchema,
  IntroSkipResultSchema,
  MatchesPageSchema,
  MessageIdParamsSchema,
  MessageReactionSchema,
  ParticipantStateSchema,
  ReactionSetRequestSchema,
  ReadMarkRequestSchema,
  RequestAcceptedSchema,
  RequestIdParamsSchema,
  RequestsPageSchema,
  RequestsQuerySchema,
  SendMessageRequestSchema,
  SendMessageResultSchema,
  ThreadPageSchema,
  ThreadQuerySchema,
} from '../schemas/messaging';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// The 1-Minute Intro, chat, Direct Specs and calls (MOD-08-API-01, P-0439; MOD-08 plan §4.1;
// TRX-241). Every route is registered in the API's OpenAPI document before its handler exists
// (`apps/api` `surfaces/docs-only.ts`, `x-1mm-status: not-built`) and answers 404 until its
// handler task mounts it. `GET /v1/matches/{id}` is MOD-07's contract (`routes/discovery.ts`,
// GAP-MOD07-16); MOD-08-API-02 extends it additively. Each route's problems are those of its §4.1
// row plus the session codes, `validation` where it takes input, `not_found` where it names a
// resource (a non-participant gets 404, never 403), and `rate_limited` where a policy applies.
//
// Upsell targets (`upsell`, 1MM-STD-13 §2.1): `B0` for a member without the Black Badge; `D15`
// (Premium) for a verified Free member who needs `chat.full` or `chat.skip_intro`; `D15` (Premium
// or Gold) at `conversation_limit`; `D15` (Gold) for Direct Specs, read receipts and calls.

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const route = (tag: string, policy: string | null = null) => ({
  tags: [tag],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: policy,
});

// ---- Matches ----

export const matchesListRoute = createRoute({
  ...route('Intro'),
  method: 'get',
  path: '/matches',
  summary: 'My fresh matches (D8 fresh row, ES3)',
  description:
    'Active matches with no intro decision yet, newest first, with the other member’s card, the intro session’s state, `intro_expires_at` (hours left: `intro.window_hours`) and `decide_by`. Needs `intro.one_minute` (403 `entitlement`, upsell `B0`). Only the caller’s matches.',
  request: { query: CursorOnlyQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement'),
    200: { description: 'One page.', content: json(MatchesPageSchema) },
  },
});

export const matchUnmatchRoute = createRoute({
  ...route('Chat'),
  method: 'post',
  path: '/matches/{id}/unmatch',
  summary: 'Unmatch (D10)',
  description:
    'Through `unmatch()`: closes the chat for both members (`conversation.closed`, reason `unmatched`), cannot be undone, and hides the pair for `unmatch.cooldown_days` (rule 19). Returns silently when the match is no longer active. 404 when the caller is not a participant.',
  request: { params: MatchIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found'),
    204: { description: 'Unmatched.' },
  },
});

// ---- The 1-Minute Intro ----

export const introOpenRoute = createRoute({
  ...route('Intro', 'chat.actions'),
  method: 'post',
  path: '/intros/{id}/open',
  summary: 'Open the intro (D6)',
  description:
    'Sets the caller’s `a_opened_at` / `b_opened_at` once; the timer (`intro.seconds`) starts only when both are present (rules 1–2), then `started_at` and `ends_at` are set and `intro.started` is sent. Safe to repeat. Needs `intro.one_minute` (403 `entitlement`, upsell `B0`). 410 `expired` past `intro_expires_at`; 409 `already_decided` once decided; 403 `restricted`.',
  request: { params: IntroIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'entitlement',
      'expired',
      'already_decided',
      'restricted',
      'not_found',
      'rate_limited',
    ),
    200: { description: 'The session.', content: json(IntroSessionSchema) },
  },
});

export const introMessageRoute = createRoute({
  ...route('Intro', 'messages.user'),
  method: 'post',
  path: '/intros/{id}/message',
  summary: 'Send the one intro message: text or voice note (D6, MF2)',
  description:
    'One per member per session (`UNIQUE (intro_session_id, sender_id)`; 409 `already_sent`). Text at most `intro.text_max_chars` (ceiling 1,000), or a completed `voice_intro` upload at most `intro.voice_max_seconds` (ceiling 20 s): 422 `validation` with field code `too_long`. 422 `safety_filter` when the filter refuses it; 409 `conversation_not_live` when the intro is not live (rule 3). 409 `media_not_ready` while the voice note is still being processed, moderated or transcribed (P-0862); 422 for one rejected, of another kind or not the member’s. An `Idempotency-Key` is accepted (optional; P-1172): a repeat with the same key and body returns the first answer, so a retry after a lost answer is not refused.',
  request: {
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
    params: IntroIdParamsSchema,
    body: { content: json(IntroMessageRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'entitlement',
      'already_sent',
      'safety_filter',
      'conversation_not_live',
      'not_found',
      'rate_limited',
      'media_not_ready',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The stored intro message.', content: json(IntroMessageSchema) },
  },
});

export const introDecisionRoute = createRoute({
  ...route('Intro'),
  method: 'post',
  path: '/intros/{id}/decision',
  summary: 'Keep talking or move on (MF3)',
  description:
    'Blind and final (rule 5): a repeat returns the stored outcome. `waiting` until both have chosen; `both_keep` creates the conversation and keeps the intro messages (`conversation_id`, and the fair-use `notice` past the Gold soft cap, TRX-001); `moved_on` ends the match and hides the pair both ways (rule 6). 409 `intro_not_ended` before the intro has ended. A verified Free member’s Keep is recorded, and after `both_keep` they get 403 `entitlement` (`chat.full`, upsell `D15` Premium; the intro is saved; rule 7). An `Idempotency-Key` is accepted (optional; P-1172): a repeat with the same key and body returns the first answer, so a retry after a lost answer is not refused.',
  request: {
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
    params: IntroIdParamsSchema,
    body: { content: json(IntroDecisionRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'entitlement',
      'intro_not_ended',
      'not_found',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The outcome so far.', content: json(IntroDecisionResultSchema) },
  },
});

export const introSkipRoute = createRoute({
  ...route('Intro'),
  method: 'post',
  path: '/intros/{id}/skip',
  summary: 'Skip the intro and go straight to chat (D5)',
  description:
    'Needs `chat.skip_intro` (Premium and Gold; 403 `entitlement`, upsell `D15` Premium; rule 10). Uses a conversation slot: 403 `conversation_limit` at the open-conversations limit (upsell `D15` Premium or Gold). 409 `already_decided` once decided. One live thread per pair (`uq_conv_live_pair`). Carries the fair-use `notice` past the Gold soft cap (TRX-001). An `Idempotency-Key` is accepted (optional; P-1172): a repeat with the same key and body returns the first answer, so a retry after a lost answer is not refused.',
  request: {
    params: IntroIdParamsSchema,
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'entitlement',
      'conversation_limit',
      'already_decided',
      'not_found',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The conversation.', content: json(IntroSkipResultSchema) },
  },
});

// ---- Conversations ----

export const conversationsListRoute = createRoute({
  ...route('Chat'),
  method: 'get',
  path: '/conversations',
  summary: 'My chats (D8)',
  description:
    '`v_chat_list` rows, by `last_message_at` newest first, keyset paginated. Closed, hidden and archived conversations are not listed.',
  request: { query: CursorOnlyQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation'),
    200: { description: 'One page.', content: json(ConversationsPageSchema) },
  },
});

export const conversationsSearchRoute = createRoute({
  ...route('Chat'),
  method: 'get',
  path: '/conversations/search',
  summary: 'Search matches and messages (D8, D10)',
  description:
    'Nicknames and message bodies in the caller’s own conversations; `conversation_id` limits it to one thread (D10 search in chat). `q` is at least 2 characters (422 `validation`). Scope per GAP-MOD08-12 (Recommendation).',
  request: { query: ConversationSearchQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found'),
    200: { description: 'Matching conversations.', content: json(ConversationSearchPageSchema) },
  },
});

export const conversationThreadRoute = createRoute({
  ...route('Chat'),
  method: 'get',
  path: '/conversations/{id}/messages',
  summary: 'A chat thread (D9)',
  description:
    'Messages newest first with attachments and reactions, keyset paginated with `before`; the caller’s participant state; the other member’s read watermark for viewers with `chat.read_receipts` only (Gold; rule 12). 404 when the caller is not a participant.',
  request: { params: ConversationIdParamsSchema, query: ThreadQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found'),
    200: { description: 'One page of the thread.', content: json(ThreadPageSchema) },
  },
});

export const messageSendRoute = createRoute({
  ...route('Chat', 'messages.user'),
  method: 'post',
  path: '/conversations/{id}/messages',
  summary: 'Send a message (D9)',
  description:
    'Needs `chat.full` (403 `entitlement`, upsell `D15` Premium; rule 8); effects need `chat.message_effects` and an active effect the sender’s role meets (rule 11). Limited by `messages.user` (30 a minute) and `messages.daily` (1,000 a day; rule 21). A repeat of `client_msg_id` returns the original message with `replayed: true` (rule 22). Failures map to `send_failure_t` (ES6): 422 `safety_filter` (the message is not stored and never auto-resent; rule 14), 403 `conversation_limit` (upsell `D15` Premium or Gold), 403 `restricted` (new threads only; rule 13), 429 `rate_limited`. 409 `conversation_not_live` when the conversation is not open, and also when either member has blocked the other, so a block is never revealed (TRX-257; 1MM-STD-13 §4.5). `body` at most `chat.message_max_chars` (ceiling 2,000). 409 `media_not_ready` while an attachment is still being processed, moderated or (a voice note) transcribed (P-0862, GAP-MOD08-67): retry later; 422 `validation` for one rejected, of another kind or not the sender’s.',
  request: {
    params: ConversationIdParamsSchema,
    body: { content: json(SendMessageRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'entitlement',
      'conversation_limit',
      'safety_filter',
      'restricted',
      'rate_limited',
      'conversation_not_live',
      'not_found',
      'media_not_ready',
    ),
    200: { description: 'The message.', content: json(SendMessageResultSchema) },
  },
});

export const conversationReadRoute = createRoute({
  ...route('Chat', 'chat.actions'),
  method: 'post',
  path: '/conversations/{id}/read',
  summary: 'Mark read up to a message (D9)',
  description:
    'The watermark only moves forward. `read.updated` goes to Gold viewers only, and only when the reader sends receipts (rule 12).',
  request: {
    params: ConversationIdParamsSchema,
    body: { content: json(ReadMarkRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found', 'rate_limited'),
    204: { description: 'Marked.' },
  },
});

export const conversationPatchRoute = createRoute({
  ...route('Chat', 'chat.actions'),
  method: 'patch',
  path: '/conversations/{id}',
  summary: 'Mute, archive, per-chat read receipts (D10)',
  description:
    '`muted`, `archived` and `send_read_receipts` (true, false, or null to inherit `user_settings.send_read_receipts`; TRX-037). Last write wins; archive and mute do not release a slot.',
  request: {
    params: ConversationIdParamsSchema,
    body: { content: json(ConversationPatchSchema), required: true },
  },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found', 'rate_limited'),
    200: { description: 'The caller’s state.', content: json(ParticipantStateSchema) },
  },
});

export const conversationMediaRoute = createRoute({
  ...route('Chat'),
  method: 'get',
  path: '/conversations/{id}/media',
  summary: 'Shared media (D10)',
  request: { params: ConversationIdParamsSchema, query: CursorOnlyQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found'),
    200: { description: 'One page.', content: json(ConversationMediaPageSchema) },
  },
});

// ---- Messages ----

export const messageReactionSetRoute = createRoute({
  ...route('Chat', 'messages.user'),
  method: 'put',
  path: '/messages/{id}/reaction',
  summary: 'React to a message (D9)',
  description:
    'One emoji per member per message (1–16 characters; the set is GAP-MOD08-09); a second PUT replaces it. Sends `message.reaction`.',
  request: {
    params: MessageIdParamsSchema,
    body: { content: json(ReactionSetRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found', 'rate_limited'),
    200: { description: 'The reaction.', content: json(MessageReactionSchema) },
  },
});

export const messageReactionDeleteRoute = createRoute({
  ...route('Chat', 'messages.user'),
  method: 'delete',
  path: '/messages/{id}/reaction',
  summary: 'Remove my reaction (D9)',
  description: 'Naturally idempotent. Sends `message.reaction` with `emoji` null.',
  request: { params: MessageIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found', 'rate_limited'),
    204: { description: 'Removed.' },
  },
});

export const messageDeleteRoute = createRoute({
  ...route('Chat', 'chat.actions'),
  method: 'delete',
  path: '/messages/{id}',
  summary: 'Delete my message (D9)',
  description:
    'Sets `deleted_at`; a repeat is a no-op. 404 also when the caller is not the sender. Sends `message.deleted`. 409 `conversation_not_live` when the conversation is closed or hidden for the caller, or either member has blocked the other, as a send answers there (P-1032); nothing is sent then.',
  request: { params: MessageIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'not_found',
      'conversation_not_live',
      'rate_limited',
    ),
    204: { description: 'Deleted.' },
  },
});

// ---- Direct Specs and requests ----

export const directSpecCreateRoute = createRoute({
  ...route('Direct Specs'),
  method: 'post',
  path: '/direct-specs',
  summary: 'Send a Direct Spec (D11)',
  description:
    'Gold only (403 `entitlement`, upsell `D15` Gold); `direct_specs.per_week` (20 a week) and at most `gold.new_account_abroad_ds_7d` abroad in the first 7 days of Gold: 402 `quota_exhausted` with `limit` and `used` (rule 16). `note` is 1 to `direct_spec.note_max` characters; the contact-detail filter refuses it with 422 `safety_filter`. 403 `restricted`; a member who cannot be reached (hidden, gone, or a block either way) is 404 `not_found`, so a block is never told; 409 `conversation_exists` for a pending request or a live thread (`uq_dm_pending_pair`, `uq_conv_live_pair`; rule 17). The answer’s `status` is `pending` or `filtered`. Idempotent by `uq_dm_pending_pair`; an `Idempotency-Key` is also accepted (Recommendation, §4.1).',
  request: {
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
    body: { content: json(DirectSpecRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'entitlement',
      'quota_exhausted',
      'restricted',
      'profile_paused',
      'safety_filter',
      'conversation_exists',
      'not_found',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The request.', content: json(DmRequestSchema) },
  },
});

export const requestsListRoute = createRoute({
  ...route('Direct Specs'),
  method: 'get',
  path: '/requests',
  summary: 'Message requests (H7)',
  description:
    '`list` `pending` (default) or `filtered` (likely spam; rule 18), with the sender’s card. The sender never sees read status before acceptance (rule 12).',
  request: { query: RequestsQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation'),
    200: { description: 'One page.', content: json(RequestsPageSchema) },
  },
});

export const requestAcceptRoute = createRoute({
  ...route('Direct Specs'),
  method: 'post',
  path: '/requests/{id}/accept',
  summary: 'Accept a request (H7, H8)',
  description:
    'Opens the conversation (`state` `open`, `opened_via` `dm_accepted`) and uses a slot (rule 18): 403 `conversation_limit` at the limit (upsell `D15` Premium or Gold), 403 `entitlement` without `chat.full`. 409 `not_pending` when the request was already answered or expired. Sends `request.updated`. Carries the fair-use `notice` past the Gold soft cap (TRX-001). An `Idempotency-Key` is accepted (optional; P-1172): a repeat with the same key and body returns the first answer, so a retry after a lost answer is not refused.',
  request: {
    params: RequestIdParamsSchema,
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'conversation_limit',
      'entitlement',
      'not_pending',
      'not_found',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The conversation.', content: json(RequestAcceptedSchema) },
  },
});

export const requestDeclineRoute = createRoute({
  ...route('Direct Specs'),
  method: 'post',
  path: '/requests/{id}/decline',
  summary: 'Decline a request (H7)',
  description:
    'The conversation closes with `closed_reason` `declined`; sends `request.updated` and `conversation.closed`. 409 `not_pending` when the request was already answered or expired. An `Idempotency-Key` is accepted (optional; P-1172): a repeat with the same key and body returns the first answer, so a retry after a lost answer is not refused.',
  request: {
    params: RequestIdParamsSchema,
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'not_pending',
      'not_found',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    204: { description: 'Declined.' },
  },
});

// ---- Calls (deferred, [OD-20]) ----

const CALLS_OFF =
  ' Deferred: 404 `feature_disabled` while `calls.enabled` is off (MF4 shows "Coming soon"; rule 25).';

export const callStartRoute = createRoute({
  // P-1051 (TRX-827): call starts per member.
  ...route('Calls', 'calls.user'),
  method: 'post',
  path: '/conversations/{id}/calls',
  summary: 'Start an audio or video call (MF4)',
  description: `Gold (\`calls.audio_video\`; 403 \`entitlement\`, upsell \`D15\` Gold), inside an existing chat only; one ringing call per conversation (409 \`illegal_state\`). Never recorded.${CALLS_OFF}`,
  request: {
    params: ConversationIdParamsSchema,
    body: { content: json(CallStartRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'feature_disabled',
      'entitlement',
      'illegal_state',
      'not_found',
      'rate_limited',
    ),
    200: { description: 'The call and the room token.', content: json(CallJoinSchema) },
  },
});

const callAction = (action: 'answer' | 'decline' | 'end', summary: string) =>
  ({
    ...route('Calls'),
    method: 'post',
    path: `/calls/{id}/${action}`,
    summary,
    description: `Participants only; 409 \`illegal_state\` when the call is not in a state that allows it.${CALLS_OFF}`,
    request: { params: CallIdParamsSchema },
  }) as const;

const CALL_ACTION_PROBLEMS = problemResponses(
  ...memberGuardProblems(),
  'feature_disabled',
  'illegal_state',
  'not_found',
);

export const callAnswerRoute = createRoute({
  ...callAction('answer', 'Answer a call (MF4)'),
  responses: {
    ...CALL_ACTION_PROBLEMS,
    200: { description: 'The call and the room token.', content: json(CallJoinSchema) },
  },
});

export const callDeclineRoute = createRoute({
  ...callAction('decline', 'Decline a call (MF4)'),
  responses: {
    ...CALL_ACTION_PROBLEMS,
    200: { description: 'The call.', content: json(CallSchema) },
  },
});

export const callEndRoute = createRoute({
  ...callAction('end', 'End a call (MF4)'),
  responses: {
    ...CALL_ACTION_PROBLEMS,
    200: { description: 'The call.', content: json(CallSchema) },
  },
});

export const callFeedbackRoute = createRoute({
  ...route('Calls'),
  method: 'post',
  path: '/calls/{id}/feedback',
  summary: 'How did it feel? (MF5)',
  description: `\`feeling\` great, ok or bad; one per member per call (a repeat is refused with 409 \`illegal_state\`).${CALLS_OFF}`,
  request: {
    params: CallIdParamsSchema,
    body: { content: json(CallFeedbackRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'feature_disabled',
      'illegal_state',
      'not_found',
    ),
    204: { description: 'Recorded.' },
  },
});

/** The MOD-08 member routes, in the order of plan §4.1. */
export const MESSAGING_MEMBER_ROUTES = [
  matchesListRoute,
  introOpenRoute,
  introMessageRoute,
  introDecisionRoute,
  introSkipRoute,
  matchUnmatchRoute,
  conversationsListRoute,
  conversationsSearchRoute,
  conversationThreadRoute,
  messageSendRoute,
  conversationReadRoute,
  messageReactionSetRoute,
  messageReactionDeleteRoute,
  messageDeleteRoute,
  conversationPatchRoute,
  conversationMediaRoute,
  directSpecCreateRoute,
  requestsListRoute,
  requestAcceptRoute,
  requestDeclineRoute,
  callStartRoute,
  callAnswerRoute,
  callDeclineRoute,
  callEndRoute,
  callFeedbackRoute,
] as const;

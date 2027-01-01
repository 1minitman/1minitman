// MOD-08 intro, chat and Direct Specs (`/v1`). Each task adds its own block of exports.

// MOD-08-API-03 (P-0446, TRX-247): intro open, presence, timer and the one intro message.
export { introSeconds, messageOpen, openRefusal, sideOf, textLength } from './domain/intro';
export {
  createIntroService,
  INTRO_PRESENCE_SECONDS,
  introPresenceKey,
  redisIntroPresence,
  type IntroMessageView,
  type IntroPresence,
  type IntroService,
  type IntroSessionView,
  type PresenceRedis,
} from './infrastructure/intro-store';
export { mountIntroRoutes, requestLanguage, type IntroRoutesDeps } from './http/intro-routes';

// MOD-08-API-05 (P-0449, TRX-255): the chat list, search, thread and media reads.
export {
  createChatReads,
  READ_RECEIPTS_ENTITLEMENT,
  type ChatCodecs,
  type ChatReads,
  type ChatReadsDeps,
} from './application/chat';
export {
  nullChatSigner,
  signChatPhoto,
  type ChatReader,
  type ChatSigner,
  type SignedMedia,
} from './application/chat-ports';
export { ChatStoreError, driverCode, scrubbed } from './application/scrub';
export {
  CHAT_PAGE_SETTINGS,
  CHAT_PAGE_SIZE,
  containsPattern,
  previewOf,
  THREAD_PAGE_SIZE,
  watermarkAsked,
} from './domain/chat';
export {
  mountChatListRoutes,
  mountChatThreadRoutes,
  type ChatRoutesDeps,
} from './http/chat-routes';
export { chatCodecs, postgresChatReader } from './infrastructure/chat-store';

// MOD-08-API-06 (P-0450, TRX-257): the chat send.
export {
  createMessageSender,
  type MessageSender,
  type MessageSenderDeps,
  type SendMessageRequest,
} from './application/send';
export type { SendContext, SendLimiter, SendStore } from './application/send-ports';
export {
  abuseSurfaceFor,
  bodyHash,
  charCount,
  EARLY_MESSAGE_COUNT_DEFAULT,
  MESSAGE_MAX_CHARS_DEFAULT,
  positiveInt,
} from './domain/send';
export { mountSendRoutes, type SendRoutesDeps } from './http/send-routes';
export { postgresSendStore } from './infrastructure/send-store';
export { messageView, messageViews, type MessageView } from './application/chat';

// MOD-08-API-07 (P-0451, TRX-262): read marking, settings, reactions and delete.
export {
  createConversationActions,
  type ConversationActions,
  type ConversationActionsDeps,
} from './application/actions';
export type {
  ActionsStore,
  ReactionRow,
  ReactionTarget,
  ReadContext,
  SettingsPatch,
} from './application/actions-ports';
export { participantView } from './application/chat';
export { mountActionsRoutes, type ActionsRoutesDeps } from './http/actions-routes';
export { postgresActionsStore } from './infrastructure/actions-store';

// MOD-08-API-10 (P-0454, TRX-265): the chat's WebSocket events.
export {
  messagingSocketEvents,
  type MessagingSocketDeps,
  type SocketContext,
} from './application/socket-events';
export {
  TYPING_TTL_SECONDS,
  type LocaleOf,
  type TypingAllowance,
  type TypingStore,
} from './application/socket-ports';
export { registerMessagingSocketEvents, type SocketRegistrar } from './http/socket-routes';
export { postgresLocaleOf, typingKey, typingStore } from './infrastructure/typing-store';
// MOD-08-API-08 (P-0452, TRX-264): Direct Specs and DM requests.
export {
  CHAT_FULL_ENTITLEMENT,
  DIRECT_SPECS_ENTITLEMENT,
  DIRECT_SPECS_UPSELL,
  DS_CONFIG,
  DS_DEFAULTS,
  intOr,
  limitOf,
  overFairUse,
  REQUESTS_PAGE_SETTINGS,
  REQUESTS_PAGE_SIZE,
} from './domain/direct-specs';
export {
  createDirectSpecs,
  type DirectSpecRequest,
  type DirectSpecs,
  type DirectSpecsDeps,
} from './application/direct-specs';
export type { AnswerContext, DirectSpecStore, InboxRow } from './application/direct-spec-ports';
export { mountDirectSpecRoutes, type DirectSpecRoutesDeps } from './http/direct-spec-routes';
export { postgresDirectSpecStore, requestsCodec } from './infrastructure/direct-spec-store';
// MOD-08-API-09 (P-0453, TRX-266): unmatch and the one close path (closeConversation for MOD-09).
// The conversation.closed frame rule lives in @1minitman/db, shared with the worker (P-1371).
export { closedFrames, type ClosedFrame } from '@1minitman/db';
export {
  createConversationCloser,
  type ConversationCloser,
  type ConversationCloserDeps,
} from './application/close';
export type { CloseStore, UnmatchOutcome } from './application/close-ports';
export { mountUnmatchRoutes, type UnmatchRoutesDeps } from './http/unmatch-routes';
export { postgresCloseStore } from './infrastructure/close-store';
export {
  chatMediaSigning,
  postgresChatSigner,
  type SignChatMedia,
} from './infrastructure/chat-media';

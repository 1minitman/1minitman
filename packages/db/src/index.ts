export {
  AppEnvMismatchError,
  assertAppEnv,
  checkAppEnv,
  createDatabase,
  STATEMENT_TIMEOUT_MS,
} from './client';
export type { Database, DatabaseOptions, DatabaseSurface, Db } from './client';
export { listMigrations, migrate, migrationStatus } from './migrator';
export {
  allowIdle,
  allowIdleSql,
  IDLE_MARGIN_MS,
  idleAllowanceMs,
  TransactionContextError,
  withAdminTx,
  withMemberTx,
  withWorkerTx,
} from './transactions';
export type { Tx } from './transactions';
export {
  isKeysetId,
  isKeysetKey,
  isKeysetSortKey,
  splitKeysetLeadKey,
  KEYSET_TEXT_KEY_MAX,
  keysetKey,
  keysetPage,
  keysetPlan,
} from './keyset';
export type {
  KeysetIdKind,
  KeysetKind,
  KeysetLead,
  KeysetPageResult,
  KeysetPlan,
  KeysetPosition,
  KeysetSort,
} from './keyset';
export { isVersionToken, updateIfMatch, versionToken } from './optimistic';
export type { ConditionalUpdate, RowVersion } from './optimistic';
export { OutboxInputError, writeOutbox } from './outbox';
export type {
  MemberRecipient,
  OtherRecipient,
  OutboxNotification,
  OutboxWriteResult,
} from './outbox';
export { enqueueNotification, UnknownTemplateError } from './notification-outbox';
export type { EnqueueNotification, EnqueueResult } from './notification-outbox';
// P-1033 (TRX-809): the templates about another member, which carry an `actor`.
export { ACTOR_TEMPLATES, NAMED_NON_ACTOR_TEMPLATES } from './notification-actors';
// MOD-16-API-05c (P-0704): the retention registry, from 1MM-DB-06 §5, read by A36 and the worker.
export { RETENTION_REGISTRY, type RetentionRule } from './retention-registry';
export {
  CHECKIN_LOCATION_DAYS,
  expiredCheckinLocations,
  OPEN_ESCALATION_STATUSES,
} from './checkin-location';
export {
  forgetDevicePushTokens,
  forgetEndedSessionsPushTokens,
  forgetPushToken,
  PUSH_SENDABLE_PERMISSIONS,
  recordPushOutcomes,
  registerPushToken,
  sendablePushTokens,
} from './push-tokens';
export type { PushOutcome, PushTokenRecord, RegisterPushTokenInput } from './push-tokens';
export { markNotificationOpened } from './notification-opened';
export {
  BROADCAST_MAX_PER_DAY_KEY,
  broadcastAudienceWhere,
  broadcastRuleSixteen,
  readBroadcastRuleFacts,
} from './broadcast-audience';
export type { BroadcastAudienceFilter, BroadcastRuleFacts } from './broadcast-audience';
export { pushBadgeCount, unreadActivitySql, unreadChatsSql } from './unread-badge';
export {
  INTERNAL_EVENT_PREFIXES,
  INTERNAL_SOURCES,
  isInternalEventId,
  isInternalSource,
  recordWebhookEvent,
} from './webhooks';
export type { NewWebhookEvent, StoredWebhookEvent } from './webhooks';
export { auditHashInput, auditLogConditions, auditLogWhere, likePrefix } from './audit-log';
export {
  isMemberObjectKeySql,
  MEMBER_OBJECT_KEY_PREFIXES,
  memberObjectKeyPrefixes,
  pendingMemberObjectsSql,
} from './member-object-keys';
export {
  AUDIT_CHAIN_BATCH_SIZE,
  auditChainBounds,
  walkAuditChain,
  type AuditChainBounds,
  type AuditChainBreak,
  type AuditChainWalk,
  type AuditChainWalkOptions,
} from './audit-chain';
export type { AuditLogFilters } from './audit-log';
export {
  BREAK_GLASS_ACTIVATED,
  BREAK_GLASS_CLOSED,
  BREAK_GLASS_HOURS,
  BREAK_GLASS_INCIDENT,
  BreakGlassRefused,
  breakGlassAccount,
  breakGlassExpired,
  breakGlassLink,
  closeBreakGlass,
  openBreakGlass,
  openBreakGlassGrant,
  superAdminRecipients,
  superAdminRecipientsSql,
} from './break-glass';
export type {
  BreakGlassAccount,
  BreakGlassAudit,
  BreakGlassAuditEntry,
  BreakGlassClosed,
  BreakGlassOpened,
  BreakGlassRefusal,
  SqlTag,
} from './break-glass';
export {
  DEFAULT_FAILOVER_THRESHOLD,
  FAILOVER_LOOKBACK,
  OTP_SMS_KEYS,
  otpFailoverState,
  otpSmsVendor,
  readOtpSmsSettings,
} from './otp-sms';
export type { FailoverState, OtpSmsSettings, QuerySql } from './otp-sms';
export {
  DEFAULT_VENDOR_DOWN_THRESHOLD,
  readVendorDownThreshold,
  VENDOR_DOWN_THRESHOLD_KEY,
  vendorOutage,
} from './vendor-outage';
export type { VendorOutage } from './vendor-outage';
export { PUBLIC_REMOTE_CONFIG_KEYS, REMOTE_CONFIG_KEYS } from './generated/remote-config-keys';
export { LATEST_MIGRATION } from './generated/migrations';
export {
  CLAIM_TIMEOUT_DEFAULT_MINUTES,
  CLAIM_TIMEOUT_KEY,
  claimTimeoutMinutes,
  releaseStaleClaims,
} from './review-claims';
// MOD-09-WRK-01 part (P-0619, TRX-409): the age-check expiry step of cases.release_stale.
export {
  AGE_CHECK_EXPIRE_ACTION,
  AGE_CHECK_TARGET,
  expireAgeChecks,
  type ExpiredAgeCheck,
} from './age-check-expiry';
export type { ReleasedClaim } from './review-claims';
export {
  approvalRefusal,
  approveBadgeApplication,
  BADGE_REVIEW_CASE_KIND,
  BADGE_REVIEWABLE_STATUSES,
  badgeApprovedDedupeKey,
} from './badge-approval';
export type {
  BadgeApprovalInput,
  BadgeApprovalRefusal,
  BadgeApprovalResult,
  BadgeApproved,
  BadgeDecider,
} from './badge-approval';
export { grantEntitlement, revokeEntitlement } from './entitlement-grants';
export {
  applyBillingCredit,
  claimBadgePayment,
  paidDaysBetween,
  recordBillingCredit,
  requestWebBillingHandoff,
} from './billing-ports';
export type { BillingEnvironment, WebBillingHandoff } from './billing-ports';
export type { GrantActor, GrantInput, GrantSource } from './entitlement-grants';
export type { RemoteConfigKey, RemoteConfigValue } from './generated/remote-config-keys';
export type {
  RemoteConfigKeySpec,
  RemoteConfigValueOf,
  RemoteConfigValueType,
} from './remote-config-keys';
export { betaInviteCodeHash } from './beta-invites';
export {
  analyticsPartitionCoverage,
  ANALYTICS_EVENTS_TABLE,
  ANALYTICS_PARTITION_MONTHS,
  coveredMonths,
  hasAnalyticsConsent,
  partitionName,
} from './analytics';
export type { PartitionCoverage, PartitionMonth } from './analytics';
export { dealBreakerCount, dealbreakerMatchCountSql } from './dealbreakers';
export {
  recordLivenessResult,
  recordVerification,
  requestLivenessManualReview,
  VerificationWriteRefused,
  verificationWriteRefusal,
} from './verification-writes';
export type {
  LivenessResult,
  VerificationRecordInput,
  VerificationWriteRefusal,
} from './verification-writes';
export {
  dailySpecCap,
  DiscoveryGuardError,
  recordReaction,
  spendSpecView,
  undoReaction,
} from './discovery';
export type {
  ReactionOutcome,
  ReactionRefusal,
  RecordReactionInput,
  RecordReactionResult,
  SpendSpecViewInput,
  SpendSpecViewResult,
  UndoReactionInput,
  UndoReactionResult,
} from './discovery';
export {
  decideIntro,
  isBlockedPair,
  MessagingGuardError,
  deleteMessage,
  markRead,
  recordMessageFailure,
  sendIntroMessage,
  sendMessage,
  unmatch,
} from './messaging';
export type {
  ChatSendKind,
  DeleteMessageResult,
  MarkReadResult,
  MessageFailureReason,
  RecordMessageFailureInput,
  SendMessageInput,
  SendMessageRefusal,
  SendMessageResult,
} from './messaging';
export type {
  DecideIntroInput,
  DecideIntroOutcome,
  DecideIntroResult,
  IntroMessageRow,
  SendIntroMessageInput,
  SendIntroMessageRefusal,
  SendIntroMessageResult,
  UnmatchInput,
  UnmatchResult,
} from './messaging';
export {
  DEFAULT_STRENGTH_WEIGHTS,
  parseStrengthWeights,
  profileStrength,
  readStrengthInputs,
  readStrengthWeights,
  recomputeProfileStrength,
  STRENGTH_ELEMENTS,
  STRENGTH_PHOTO_TARGET,
  STRENGTH_PROMPT_TARGET,
  strengthPlanOfRole,
  strengthShares,
  writeStrength,
} from './profile-strength';
export type {
  Strength,
  StrengthElement,
  StrengthInputs,
  StrengthPlan,
  StrengthWeights,
} from './profile-strength';
// MOD-07-WRK-02 (P-0436, TRX-240): Spotlight's eligibility, on/off switch and live key, shared with
// MOD-07-API-08.
export {
  parsePeakWindow,
  spotlightConfig,
  spotlightConfigured,
  spotlightEligible,
  spotlightEligibleSql,
  spotlightLiveKey,
} from './spotlight';
export type { PeakWindow, SpotlightConfig } from './spotlight';
// MOD-08-WRK-01 and -03 (P-0440, P-0441, TRX-242, TRX-245): the intro and DM request expiry
// writes, shared with MOD-08-API-04.
export {
  claimExpiredIntroAnnouncement,
  endLiveIntro,
  EXPIRED_CLOSE_REASON,
  expireDmRequest,
  expireIntroSession,
} from './messaging-expiry';
export type { EndedIntro, ExpiredDmRequest, ExpiredIntro } from './messaging-expiry';
// MOD-08-API-03 (P-0446, TRX-247): opening the intro through `open_intro()` (migration 0079).
export { openIntro } from './messaging';
export type { OpenIntroInput, OpenIntroResult } from './messaging';
// MOD-08-API-04 (P-0448, TRX-258): the intro skip through `skip_intro()` (migration 0085).
export { skipIntro } from './messaging';
export type { SkipIntroInput, SkipIntroResult } from './messaging';
// MOD-08-API-09 (P-0453, TRX-266): the one close path for a conversation (migration 0091).
export {
  closeConversation,
  conversationsClosedByUnmatch,
  unhideConversation,
} from './close-conversation';
export type {
  CloseConversationInput,
  CloseConversationRefusal,
  CloseConversationResult,
  ClosedConversation,
  UnhideConversationResult,
} from './close-conversation';
// The conversation.closed frame rule, shared by the API and the worker (GAP-MOD09-52, P-1371).
export { closedFrames } from './closed-frames';
export type { ClosedFrame } from './closed-frames';
// MOD-09-API-03 (P-0484, TRX-277): blocks (migration 0099); blockMember runs in the caller's
// transaction, so "Block and report" (MOD-09-API-04) blocks in the report's transaction.
export { blockMember, finalizeBlock, listMyBlocks, unblockMember } from './blocks';
export type { FinalizedBlock } from './blocks';
export type {
  BlockedListCursor,
  BlockedMemberRow,
  BlockMemberInput,
  BlockMemberRefusal,
  BlockMemberResult,
  BlockSurface,
  UnblockMemberInput,
  UnblockMemberResult,
  UnblockVia,
} from './blocks';
// MOD-08-API-08 (P-0452, TRX-264): Direct Specs and DM request answers (migration 0089).
export { acceptDmRequest, declineDmRequest, sendDirectSpec } from './direct-specs';
export type {
  DirectSpecRow,
  DmAnswerRefusal,
  DmAnswerResult,
  SendDirectSpecInput,
  SendDirectSpecRefusal,
  SendDirectSpecResult,
} from './direct-specs';
// MOD-09-API-02 (P-0482, TRX-275): the trust-signal writer (migration 0098).
export { recordTrustSignal, TRUST_SIGNAL_KINDS, TrustSignalWeightMissing } from './trust-signals';
export type { TrustSignalInput, TrustSignalKind } from './trust-signals';
// MOD-18-DB-02 (P-0596): the view- and table-backed metric reads, for the admin API.
export {
  MAX_RANGE_DAYS,
  MAU_WINDOW_DAYS,
  MIN_CELL_FLOOR,
  SMALL_CELL,
  assertRange,
  cellRules,
  cellRulesAt,
  type CellRules,
  mauWindowDays,
  FUNNEL_WINDOWS_DAYS,
  type FunnelWindow,
  funnelWindowsDays,
  OVERVIEW_RANGES_DAYS,
  overviewRangesDays,
  memberCell,
  memberCellAt,
  type MemberCell,
  rateCell,
  rateCellAt,
  round4,
  totalUnlessRevealing,
  type RateCell,
  type RateParts,
} from './analytics-cells';
export {
  memberScopeSql,
  scopedMembersSql,
  type AnalyticsScope,
  type MemberFilter,
} from './analytics-scope';
export {
  FUNNEL_STEPS,
  funnel,
  type FunnelBreakdown,
  type FunnelQuery,
  type FunnelResult,
  type FunnelStep,
  type FunnelStepCell,
  type FunnelTotalCell,
} from './analytics-funnel';
export {
  MAX_RETENTION_PERIODS,
  retention,
  type RetentionQuery,
  type RetentionRow,
} from './analytics-retention';
export { matchingHealth, type MatchingHealth, type MatchingQuery } from './analytics-matching';
export { safetyKpis, type SafetyKpis, type SafetyQuery } from './analytics-safety';
export { badgeMeasures, type BadgeMeasures, type BadgeQuery } from './analytics-badge';
export { paidMeasures, type PaidMeasures, type PaidQuery } from './analytics-paid';
export { markets, type MarketRow, type MarketsQuery, type MarketsTotal } from './analytics-markets';
export {
  dailyActiveByPlatform,
  dailyActiveMembers,
  installs,
  moderationQueues,
  monthlyActiveMembers,
  overviewForCountry,
  overviewTotals,
  revenueForCountry,
  usabilityScorecard,
  webRedirects,
  type CountryRevenue,
  type CountryTotals,
  type DayRange,
  type OverviewTotals,
  type UsabilityScorecard,
} from './analytics-reads';
export {
  addTrustedContact,
  removeTrustedContact,
  answerCheckin,
  recordMeetupFeedback,
  raiseEscalation,
  snoozeCheckin,
  setCheckinCoarseLocation,
  cancelMeetup,
  cancelMeetupsForPair,
  createMeetup,
  MeetupGuardError,
  meetupRefusalOf,
  proposeMeetupTime,
  respondMeetup,
} from './meetup-writes';
export type {
  AddTrustedContactInput,
  CoarsePoint,
  EscalationKind,
  RaisedEscalation,
  RaiseEscalationInput,
  CreateMeetupInput,
  MeetupRefusal,
  MeetupWrite,
  RespondMeetupResult,
  RsvpAnswer,
} from './meetup-writes';
export { mintShareToken, SHARE_TOKEN_PATTERN, shareTokenHash } from './share-tokens';
export {
  liveKinds,
  recomputedStatus,
  settleAccountStatus,
  unhideProfile,
} from './account-sanctions';
export type { AccountStatus as SanctionAccountStatus, RestrictionKind } from './account-sanctions';
// MOD-13-API-09 (P-0587): the A15 queue row, shared by the admin desk and checkin.escalate.
export {
  ESCALATION_ROW_SELECT,
  isoTime,
  isoTimeOrNull,
  readEscalationRow,
  toEscalationRow,
  type EscalationQueueRow,
  type EscalationRowRaw,
} from './escalation-rows';
export {
  ADMIN_QUEUE_CHANNEL,
  listenForQueueChanges,
  type QueueChangeListener,
  type QueueChangeListenerOptions,
} from './queue-changes';

// MOD-15-API-08b (P-0645): the A29 waitlist filters, shared by the admin API and the worker.
export {
  WAITLIST_IDENTIFIER_COLUMN,
  waitlistEntriesWhere,
  type WaitlistEntryFilters,
} from './waitlist-admin';
export { scheduleNextRunAt, type ScheduleCalendar } from './analytics-schedule';
export {
  dailyActiveSeries,
  kpiSeries,
  moderationTotals,
  monthlyActiveCount,
  openDisputes,
  revenueSeries,
  roleDriftCount,
  viewsRefreshedAt,
  type KpiPoint,
  type OverviewInterval,
  type RevenuePoint,
} from './analytics-overview';
export { otpDelivery, type OtpDelivery } from './analytics-otp';
export {
  applyOtpReceipt,
  OTP_RECEIPT_WINDOW_HOURS,
  recordOtpSend,
  type OtpSendResult,
} from './otp-delivery';
// P-1005 (TRX-781): vendor call timeouts from remote_config, with the coded fallbacks.
export {
  readVendorTimeout,
  readVendorTimeoutSql,
  VENDOR_TIMEOUTS,
  vendorIdleMs,
  vendorTimeoutFrom,
  type VendorTimeoutKey,
  type VendorTimeoutRule,
} from './vendor-timeouts';

// P-1411 / P-1412 (TRX-1186, TRX-1187): the same-pool detector's deliberate way out.
export { outsideTransaction, SamePoolQueryError } from './same-pool-guard';

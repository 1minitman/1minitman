import { createExpoPushSender } from '@1minitman/messaging';
import {
  createDetectionStore,
  createIpRuleReads,
  registerIpRuleExecutors,
} from './modules/network-rules';
import { createTrafficStore } from './modules/network-traffic';
import { createEdgeTrafficReads, edgeTrafficReaderFromProcess } from './modules/network-edge';
import {
  createWafReads,
  createWafStore,
  redisWafStatusCache,
  wafReaderFromProcess,
} from './modules/network-waf';
import {
  createLiveSamplePublisher,
  createNetworkStream,
  LIVE_WATCH_SETTINGS,
  NETWORK_STREAM_SETTINGS,
} from './modules/network-live';
import { NETWORK_SAMPLES_CHANNEL } from './platform/realtime/channels';
import { createIpRuleCheck, postgresIpRuleLoader } from './platform/ip-rules';
import { postgresIncidents } from './modules/network-incidents';
import {
  createMemberStatus,
  createPresenceWriter,
  postgresPreferenceSource,
  postgresStatusStore,
  redisLivePresence,
} from './modules/discovery';
import {
  ADMIN_GROUPS_PAGE_SETTINGS,
  createGroupsAdmin,
  createGroupsCreate,
  createGroupsInvites,
  createGroupsManage,
  createGroupsMembership,
  createGroupsMessages,
  createGroupsReads,
  createGroupSystemMessages,
  groupMessagesCodec,
  groupsCodecs,
  groupsInvitesCodecs,
  postgresGroupsAdminStore,
  postgresGroupsInvitesStore,
  postgresGroupsManageStore,
  postgresGroupsMessagesStore,
  postgresGroupsReader,
  postgresGroupsMembershipWriter,
  postgresGroupsWriter,
} from './modules/groups';
import { createAnalyticsModule } from './modules/analytics';
import {
  createDeck,
  createDiscoveryModule,
  databaseAppliedSpecConsent,
  createHideList,
  HIDDEN_LIST,
  createLikes,
  createLikesSettings,
  createMatchViews,
  createServedRecorder,
  createSpecProfiles,
  memberLocalDay,
  postgresLikesReader,
  postgresHiddenProfiles,
  postgresMatchReader,
  postgresSpecProfileReader,
  postgresCandidateSource,
  postgresDeckReader,
  postgresSpecLedger,
  redisDeckCache,
  redisDeckInvalidation,
  redisRefillQueue,
  resolverDeckEntitlements,
  specQuotaPort,
  pendingReactionCapture,
  pendingReactionReplay,
  postgresRestrictionCheck,
  redisPresence,
  redisUnreadBadge,
  variantCardPhotoSigner,
} from './modules/discovery';
import { assertAppEnv, createDatabase, withMemberTx } from '@1minitman/db';
import { vendorTimeoutReader } from './platform/vendor-timeout';
import { INBOX_CHANGED_EVENT } from '@1minitman/contracts';
import { RedisClient } from 'bun';
import { createApp } from './app';
import { loadEnv } from './config/env';
import { API_OPTIONAL_FEATURES, warnOffFeatures } from './config/off-features';
import { HELP_PAGE_SETTINGS, postgresHelpStore } from './modules/help';
import {
  ADMIN_HELP_PAGE_SETTINGS,
  postgresAdminHelpStore,
  postgresFeedbackStore,
  postgresSupportMacroStore,
} from './modules/help-admin';
import {
  ADMIN_SUPPORT_PAGE_SETTINGS,
  createSupportReplyAnnouncer,
  postgresAdminSupportStore,
  postgresSupportEventTicket,
  postgresSupportStore,
  supportStreamEvents,
  supportTicketReassigner,
  withSupportStreamEvents,
} from './modules/support';
import { createPromptsModule } from './modules/profile-prompts';
import {
  createAdminAccess,
  createPasskeyVerifier,
  createRedisSignInState,
  SESSION_REVOKED_EVENT,
  SECURITY_ALERT_EVENT,
  AUDIT_APPENDED_EVENT,
  AUDIT_APPENDED_PERMISSION,
  adminScopes,
  onAuditCommitted,
  SIGNIN_SETTINGS,
} from './modules/admin-access';
import { createModerationModule, MEDIA_HISTORY_SETTINGS } from './modules/media-moderation';
import { createSafetyCatalogueModule, registerReasonExecutors } from './modules/safety-catalogue';
import {
  CASE_HISTORY_SETTINGS,
  caseApprovalLink,
  createCaseExtras,
  createSafetyCasesModule,
  mod05Restrictions,
  sanctionDurationsOn,
  supportTicketCases,
  watchersOnDecide,
} from './modules/safety-cases';
import {
  BLOCKED_BY_MANY_SETTINGS,
  postgresSafetyRisk,
  registerRiskExecutors,
} from './modules/safety-risk';
import {
  createInstallsImport,
  postgresAdminAnalytics,
  readOnlyReader,
} from './modules/analytics-admin';
import { postgresSafetyReports, reportQueueCounts } from './modules/safety-reports';
import {
  badgeQueueCounts,
  banRequesterFrom,
  createBadgeReviewModule,
} from './modules/verification';
import { postgresResearch } from './modules/research';
import { postgresAnalyticsReports } from './modules/analytics-reports';
import { registerLadderExecutor } from './modules/safety-ladder';
import { appealApprovalLink, createSafetyAppealsModule, mod05Lift } from './modules/safety-appeals';
import { createQueueRegistry, moderationCaseReassigner } from './modules/review-queue';
import { ADMIN_STREAM_SCOPE_RULES } from './admin-stream-scope-rules';
import {
  configurePasswordHashing,
  createRangeBreachCheck,
  defaultHashPermits,
  dummyPasswordHash,
} from './platform/passwords';
import { createRekognitionClient, rekognitionConfigFromEnv } from '@1minitman/storage';
import { createFieldCipher, fieldKeySourceFromEnv } from './platform/crypto';
import { postgresApplicationsStore, postgresApplyStore } from './modules/careers';
import { postgresGrantsStore, postgresOpenStore } from './modules/investor-grants';
import { postgresStoryStore } from './modules/stories';
import { createEntitlementResolver, createEntitlementSignal } from '@1minitman/entitlements';
import {
  createCatalogueRepository,
  createMemberOptionsSource,
  registerCatalogueExecutors,
} from './modules/catalogues';
import {
  createCmsMediaService,
  createCmsStoryPhotoService,
  createLinkChecker,
  postgresCmsCollectionsStore,
  postgresCmsSettingsStore,
  postgresCmsStore,
  postgresPublicContentStore,
  postgresPublishingStore,
  registerCmsExecutors,
} from './modules/cms';
import {
  createWebCheckoutModule,
  postgresDisputeStore,
  postgresRefundReads,
  registerBillingExecutors,
  registerBillingWebhooks,
} from './modules/billing';
import { billingCreditPort, billingPort } from './modules/billing-adapters';
import { createTrials } from './modules/billing-trials';
import {
  createSpotlightMember,
  postgresSpotlightAdmin,
  postgresSpotlightMember,
  SPOTLIGHT_PERMISSION,
} from './modules/spotlight';
import {
  ESTIMATE_MAX_AGE_SETTING,
  createAnnouncementRepository,
  createMemberAnnouncements,
  createMemberPushTokens,
  createMemberNotificationOpens,
  createEmailUnsubscribe,
  createMemberPreferences,
  createMemberActivity,
  createNotifications,
  createBroadcastRepository,
  createDeliveryLogs,
  createTemplatePreview,
  adminTestCodeText,
  createTestDestinationStore,
  redisPendingTestCodes,
  createTemplateRepository,
  registerAnnouncementExecutors,
  registerBroadcastExecutors,
  registerTemplateExecutors,
  registerTwilioStatusWebhook,
} from './modules/notifications';
import { createLegalRepository, registerLegalExecutors } from './modules/legal-documents';
import {
  createAdminConsentReads,
  createAdminDeletionReads,
  createAdminLegalHoldReads,
  createAdminPrivacyRequestStore,
  createAdminConsentReceiptReads,
  createConsentReceiptStore,
  createPrivacyEvidenceService,
  createAdminRetentionReads,
  createMemberConsents,
  createMemberDeletion,
  postgresMemberConsentStore,
  postgresMemberDeletionStore,
  privacyVersionFrom,
  registerBirthDateRectifyExecutor,
  registerLegalHoldExecutors,
  registerPrivacyExecutors,
  PRIVACY_EVIDENCE_SETTING,
} from './modules/privacy';
import {
  createAdminExportStore,
  postgresMemberPrivacyRequests,
  createMemberExports,
  postgresMemberExportStore,
} from './modules/privacy';
import {
  wholeWithin,
  createConfigAdminRepository,
  createConfigBootstrapModule,
  createPlatformConfigModule,
  createReadOnlyGateModule,
  FLAGS_CACHE_KEY,
  createPlatformAdminRepository,
  registerConfigExecutors,
  registerPlatformExecutors,
} from './modules/platform-config';
import { FORM_TIMING_KEYS, formTokensFor } from './modules/public-forms';
import { parseLimits, postgresWebUploadStore, WEB_UPLOAD_KEYS } from './modules/web-uploads';
import { NEWSLETTER_SETTING_KEYS, postgresNewsletterStore } from './modules/newsletter';
import {
  createWaitlistAdminStore,
  postgresWaitlistStore,
  registerWaitlistExecutors,
} from './modules/waitlist';
import { CONTACT_KEYS, parseContactLimits, postgresContactStore } from './modules/contact';
import {
  argon2CodeHasher,
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createCredentialConfig,
  createAccountRepository,
  createCredentialCore,
  createEmailSignupModule,
  outboxCodeEmailSender,
  createMemberSetupModule,
  createOnboardingModule,
  createPasswordReset,
  RESET_START_FLOOR_MS,
  resetSessionPorts,
  createRedisResetTokens,
  createResetStore,
  createPhoneSignInModule,
  createSmsGate,
  postgresNumberCountry,
  postgresSmsCapAlert,
  createSessionTokens,
  createOAuthModule,
  createSignInMethodsModule,
  createSignInModule,
  createPasswordChange,
  createSignOut,
  oauthAudiencesFromEnv,
  integrityVerifierFor,
  phoneSignInBlocked,
  simSwapSignalFor,
  postgresAccountStatus,
  postgresSessionRevocation,
  postgresEntitlementSource,
  postgresUnreadCounts,
  redisEntitlementCache,
} from './modules/member-identity';
import {
  REPORT_SCREENSHOTS_SETTING,
  createReports,
  postgresAbuseRuleEvaluator,
  postgresReportStore,
  postgresRulePackSource,
} from './modules/safety';
import {
  createSafetyRulesModule,
  registerRuleExecutors,
  RULE_HITS_SETTINGS,
} from './modules/safety-rules';
import {
  createMediaService,
  createPreferencesService,
  createProfileService,
  pendingRowMediaQueue,
  postgresMediaStore,
  postgresPreferencesStore,
  postgresProfileStore,
  createVariantSigner,
  VARIANT_URL_SETTINGS,
} from './modules/member-profile';
import {
  createMemberPlanChoices,
  postgresMemberPlanChoicesStore,
} from './modules/member-plan-choices';
import {
  CHAT_PAGE_SETTINGS,
  REQUESTS_PAGE_SETTINGS,
  chatCodecs,
  createChatReads,
  createConversationActions,
  createIntroService,
  createDirectSpecs,
  createMessageSender,
  postgresDirectSpecStore,
  createConversationCloser,
  postgresCloseStore,
  postgresLocaleOf,
  postgresSendStore,
  registerMessagingSocketEvents,
  requestsCodec,
  typingStore,
  chatMediaSigning,
  postgresChatSigner,
  postgresActionsStore,
  postgresChatReader,
  redisIntroPresence,
  signChatPhoto,
} from './modules/messaging';
import { blockedListCodec, createBlockService, postgresBlockStore } from './modules/safety-blocks';
import {
  ADMIN_EVENTS_PAGE_SETTINGS,
  ESCALATIONS_PAGE_SETTINGS,
  VENUES_PAGE_SETTINGS,
  createMeetups,
  registerTwilioSmsWebhook,
  createTrustedContacts,
  createSharePage,
  postgresShareStore,
  postgresTrustedContactsStore,
  createVenuesSearch,
  postgresMeetupsStore,
  postgresVenuesReader,
  venuesCodecs,
  createEscalations,
  escalationEvents,
  escalationQueueCounts,
  postgresEscalationsStore,
  postgresAdminEventsStore,
  escalationReassigner,
  createMeetupEvents,
  postgresMeetupEventsStore,
} from './modules/meetups';
import {
  createCheckReadiness,
  createCheckWorker,
  createSiteDeployerCheck,
  migrationsProbe,
  postgresProbe,
  redisProbe,
  workerHeartbeatReader,
  workerProbe,
} from './modules/system';
import { BODY_LIMIT_SETTINGS, MAX_BODY_BYTES } from './platform/body-limit';
import { createLiveSettings, remoteConfigRead } from './platform/settings';
import {
  createAdminGuards,
  createMemberGuards,
  createRedisSessionDenyList,
  denyAllMemberAuthPorts,
} from './platform/auth';
import { createRedisIdempotencyStore, IDEMPOTENCY_SETTINGS } from './platform/idempotency';
import { REDIS_SETTINGS } from './platform/redis-timeouts';
import { postgresRedirectCountStore } from './modules/redirect-events';
import { createLogger, errorLabel } from './platform/logger';
import { createCursorCodec } from './platform/pagination';
import {
  clampDownloadSeconds,
  createR2Storage,
  evidenceStorageFor,
  DEFAULT_DOWNLOAD_URL_SECONDS,
  DEFAULT_STORAGE_TIMEOUT_MS,
  r2ConfigFromEnv,
} from './platform/storage';
import { createTranslationsModule, snapshotStoreFromEnv, icuProblem } from './modules/translations';
import { createPlans, postgresPlansStore } from './modules/billing-plans';
import {
  createRequestMetrics,
  createSentryTelemetry,
  postgresMetricsSink,
  startMetricsFlusher,
} from './platform/observability';
import {
  type AdminEventInput,
  createAdminStreamHub,
  createRedisConnectionRegistry,
  createRedisRelay,
  createWebSocketGateway,
  withTimeout,
  ADMIN_STREAM_SETTINGS,
  WS_SETTINGS,
} from './platform/realtime';
import {
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
  publishPolicyChange,
  subscribeToPolicyChanges,
  checkRateLimit,
} from './platform/rate-limit';
import {
  createAdminSearch,
  createAdminSearchRegistry,
  SEARCH_QUERY_SETTINGS,
} from './platform/search';
import { createConsoleRepository } from './modules/console';
import { postgresAgeCheckSubmitter } from './modules/safety-age-check';
import {
  createAccountSignal,
  createAppealService,
  createMemberActions,
  createSanctions,
  createStandingService,
  postgresMemberActionStore,
  postgresMemberScope,
  registerMemberAdminExecutors,
  postgresRestrictionReader,
  postgresSanctionOptions,
  postgresSanctionStore,
  postgresStandingStore,
} from './modules/member-administration';
import {
  badgePaymentFor,
  createLivenessStep,
  LIVENESS_FACE_REF_COLUMN,
  createPhoneStep,
  ensureDraft,
  mainPhotoAccepted,
  markStepDone,
  awsLivenessVendor,
  LIVENESS_PASS_CONFIDENCE_KEY,
  passConfidenceOf,
  placeholderLivenessVendor,
  placeholderNumberLookup,
  postgresBadgeStore,
  postgresLivenessStore,
  postgresPhoneStepStore,
  postgresSubmissionStore,
  postgresVerificationStore,
  readApplicationView,
  redisPendingPhones,
} from './modules/verification';
import {
  createAdminBillingStore,
  createAdminBillingWrites,
  createPayouts,
  registerBillingChangeExecutors,
  createMemberBillingStore,
  invoiceStorageFromEnv,
} from './modules/billing';
import {
  createMemberDirectory,
  createMemberReveals,
  createRevealStore,
  memberSearchProvider,
  MEMBER_EXPORT_MODULE,
  memberExportScopeCheck,
  registerMemberExportExecutors,
} from './modules/member-administration';
import {
  createMember360Store,
  createRowReveals,
  createRowRevealStore,
} from './modules/member-administration';
import {
  createWebhookIntake,
  pendingRowWebhookQueue,
  postgresWebhookStore,
} from './platform/webhooks';
import { SERVER_IDLE_TIMEOUT_SECONDS } from './platform/http/server-timeouts';

// Composition root: the only place that knows concrete infrastructure.
const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL, { service: 'api', env: env.APP_ENV });
// P-1151 (TRX-925): the Argon2id permits, before anything hashes (the dummy hash below).
configurePasswordHashing({
  permits: env.PASSWORD_HASH_CONCURRENCY ?? defaultHashPermits(),
});
// Sentry before anything else (MOD-00-API-09, DEC-003): tracing wraps the pools below, so one
// trace joins a request to its queries (TRX-097). No DSN, no telemetry.
const telemetry = createSentryTelemetry({
  dsn: env.SENTRY_DSN_API,
  environment: env.APP_ENV,
  release: env.APP_VERSION,
  tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
});

const database = createDatabase({
  url: env.DATABASE_URL,
  surface: 'member',
  appEnv: env.APP_ENV,
  max: env.DATABASE_POOL_MAX,
  applicationName: 'api',
  instrument: telemetry.instrumentSql,
});
// P-1003 (TRX-779): the live settings, one snapshot of the `remote_config` values read in hot
// paths, refreshed every 60 s (MOD-02 rule 3). Modules register their keys; started below.
const liveSettings = createLiveSettings({
  read: remoteConfigRead(database),
  onError: (error) =>
    logger.warn('live settings refresh failed; keeping the last values', {
      error: errorLabel(error),
    }),
});
const bodyLimitSetting = liveSettings.register(BODY_LIMIT_SETTINGS);
const wsSetting = liveSettings.register(WS_SETTINGS);
const adminStreamSetting = liveSettings.register(ADMIN_STREAM_SETTINGS);
const networkStreamSetting = liveSettings.register(NETWORK_STREAM_SETTINGS);
const liveWatchSetting = liveSettings.register(LIVE_WATCH_SETTINGS);
const idempotencySetting = liveSettings.register(IDEMPOTENCY_SETTINGS);
const signInSetting = liveSettings.register(SIGNIN_SETTINGS);
// P-1007 (TRX-783): list and page sizes, read per request.
const listSetting = liveSettings.register({
  ...CHAT_PAGE_SETTINGS,
  ...REQUESTS_PAGE_SETTINGS,
  ...HELP_PAGE_SETTINGS,
  ...VENUES_PAGE_SETTINGS,
  ...ADMIN_HELP_PAGE_SETTINGS,
  ...ADMIN_EVENTS_PAGE_SETTINGS,
  ...ESCALATIONS_PAGE_SETTINGS,
  ...ADMIN_GROUPS_PAGE_SETTINGS,
  ...ADMIN_SUPPORT_PAGE_SETTINGS,
  ...CASE_HISTORY_SETTINGS,
  ...MEDIA_HISTORY_SETTINGS,
  ...RULE_HITS_SETTINGS,
  ...BLOCKED_BY_MANY_SETTINGS,
});
const redisSetting = liveSettings.register(REDIS_SETTINGS);
const variantUrlSetting = liveSettings.register(VARIANT_URL_SETTINGS);
// P-1006 (TRX-782): the request-path Redis commands' timeout, read at each command (the Redis
// adapters below are all built after this line). The seen-events, deck and pending-phone stores
// keep their own larger values as floors.
const redisCommandTimeout = redisSetting['vendors.redis.command_timeout_ms'];
const liveBodyLimits = {
  member: bodyLimitSetting['platform.body_limit_bytes.member'],
  admin: bodyLimitSetting['platform.body_limit_bytes.admin'],
  public: bodyLimitSetting['platform.body_limit_bytes.public'],
  webhooks: bodyLimitSetting['platform.body_limit_bytes.webhooks'],
  other: bodyLimitSetting['platform.body_limit_bytes.other'],
};
// The admin surface has its own pool and login; admin modules take it through withAdminTx.
const adminDatabase = createDatabase({
  url: env.ADMIN_DATABASE_URL,
  surface: 'admin',
  appEnv: env.APP_ENV,
  max: env.ADMIN_DATABASE_POOL_MAX,
  applicationName: 'api-admin',
  instrument: telemetry.instrumentSql,
});
// TRX-056: in production each login must carry app.env = 'production' as a role setting.
await Promise.all([assertAppEnv(database), assertAppEnv(adminDatabase)]);
const redis = new RedisClient(env.REDIS_URL);
// A subscribed connection can run no other command, so the reload listener has its own.
const redisSubscriber = new RedisClient(env.REDIS_URL);
// MOD-10-API-02 (P-0507): after an entitlement change commits, `ent:{user_id}` goes and the
// member's own sockets hear `entitlements.changed` (no data). A failure is logged; the change stands.
const entitlementSignal = createEntitlementSignal({
  redis,
  // P-1006: it ran at the realtime command timeout (100 ms), so it reads the command key.
  timeoutMs: redisCommandTimeout,
  onError: (_memberId, error) =>
    logger.warn('entitlement signal failed', {
      error: errorLabel(error),
    }),
});

// Limits come only from rate_limit_policies: loaded before the first request (a failure stops the
// start), then reloaded on every change message and after a reconnect (MOD-00-API-03).
const rateLimitPolicies = createPolicyStore(postgresPolicySource(database), logger);
await rateLimitPolicies.reload();
const stopPolicyReload = await subscribeToPolicyChanges(redisSubscriber, rateLimitPolicies, logger);
const rateLimits = {
  policies: rateLimitPolicies,
  limiter: createRedisRateLimiter(redis, redisCommandTimeout),
};

// Realtime (MOD-00-API-07): one relay over its own subscriber connection, shared by the member
// WebSocket gateway and the admin SSE hub. Token checks deny by default until MOD-03; the admin
// stream filter until MOD-01, which also mounts GET /admin/v1/stream.
const realtimeSubscriber = new RedisClient(env.REDIS_URL);
// The member's entitlements, cache first (DD §14): the account read (ruling R2) and D2's Invisible.
const memberEntitlements = createEntitlementResolver({
  source: postgresEntitlementSource(database),
  cache: redisEntitlementCache(redis, redisCommandTimeout),
  onCacheError: (operation, error) =>
    logger.warn('entitlement cache unavailable, read from the database', {
      operation,
      error: errorLabel(error),
    }),
});
const relay = createRedisRelay({
  subscriber: realtimeSubscriber,
  publisher: redis,
  logger,
  timeoutMs: redisCommandTimeout,
});
// Member tokens (MOD-03-API-02): with the Ed25519 key pair, access tokens verify, `M+` reads the
// re-auth window and `POST /v1/auth/refresh` rotates. Without it (only `local` may start so)
// every guarded member route stays 401 and refresh answers 503.
const accessTokenKeys = accessTokenKeysFromEnv(env);
const accessTokens = accessTokenKeys
  ? createAccessTokens(accessTokenKeys, accessTokenIssuer(env.APP_ENV))
  : null;
const sessionTokens = accessTokens
  ? createSessionTokens({
      database,
      redis,
      access: accessTokens,
      logger,
      reauthTimeoutMs: redisCommandTimeout,
    })
  : null;
if (!sessionTokens) {
  logger.warn('member tokens are off: no JWT key pair', {
    missing: ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY'],
  });
}
// P-1005 (TRX-781; migration 0293): each vendor call reads its timeout key when it is made, and
// uses the coded value when the key is unset or out of its bounds, or cannot be read (a config
// read that fails must not fail the vendor call it times). The readers run only once requests
// arrive, after `platformConfig` below exists.
const vendorTimeout = vendorTimeoutReader((key) => platformConfig.remoteConfig.get(key));
const breachTimeoutMs = vendorTimeout('vendors.pwned.timeout_ms');
// The credential core (MOD-03-API-01), shared by sign-in, the password reset and the password
// change (MOD-03-API-08).
const credentialCore = createCredentialCore({
  database,
  redis,
  redisTimeoutMs: redisCommandTimeout,
  rateLimits,
  breach: createRangeBreachCheck({ baseUrl: env.PWNED_RANGE_URL, timeoutMs: breachTimeoutMs }),
  integrity: integrityVerifierFor(env.APP_ENV),
  logger,
});
// Field encryption of `_enc` columns (TRX-057, 1MM-ADR-0083): KMS in production, the local
// master key before it. Without a key every `_enc` read and write refuses (503).
const fieldKeys = fieldKeySourceFromEnv(env, {
  timeoutMs: vendorTimeout('vendors.aws.timeout_ms'),
});
// P-1345 (TRX-1120; GAP-MOD06-19): Rekognition for the face check, null until the owner creates
// the face collection (env.ts refuses a collection without a complete key in production).
const rekognition = rekognitionConfigFromEnv(env, {
  timeoutMs: vendorTimeout('vendors.aws.timeout_ms'),
});
if (!fieldKeys) {
  logger.warn('field encryption is off: TOTP factors cannot be used', {
    missing: [env.APP_ENV === 'production' ? 'AWS_KMS_KEY_ID' : 'FIELD_ENCRYPTION_KEY'],
  });
}
// The one-time code e-mail (P-0977, TRX-752; GAP-MOD03-24, -31): N39 through the outbox, the code
// sealed. Without a field key there is no sender, so every code step by e-mail answers 503.
const codeEmailSender = fieldKeys
  ? outboxCodeEmailSender({ database, cipher: createFieldCipher(fieldKeys) })
  : undefined;

// Password reset (MOD-03-API-05) behind R1-R4. The code e-mail is the outbox's N39 (P-0977); the
// session ports are the member token service (P-0998, TRX-773): R3 ends every session (deny list,
// then revoked `password_changed`) and opens this device's with `auth_method = reset`. Without the
// JWT key pair (local only) complete answers 503, as every token route does.
const credentialConfig = createCredentialConfig(database);
const memberRecovery = createPasswordReset({
  ...(codeEmailSender ? { sender: codeEmailSender } : {}),
  otp: credentialCore.otp,
  store: createResetStore(database),
  tokens: createRedisResetTokens(redis, redisCommandTimeout),
  newPassword: credentialCore.newPassword,
  otpTtlMinutes: () => credentialConfig.otpTtlMinutes(),
  ...(sessionTokens
    ? { sessions: resetSessionPorts({ database, tokens: sessionTokens, logger }) }
    : {}),
  // P-1051 (TRX-827): every start answers after the same least time, whether or not it mails.
  startFloorMs: RESET_START_FLOOR_MS,
});
// Member sign-in (MOD-03-API-04) on the credential core (API-01) and the token service. The e-mail
// code is N39 (P-0977); the phone codes wait for their template (GAP-MOD03-36) and answer 503. It shares the credential core above. The SIM-swap signal
// (rule 15; GAP-MOD03-77) keeps production's new-device codes off the phone when no vendor answers.
const simSwapSignal = simSwapSignalFor(env.SIM_SWAP_SIGNAL, logger);
const memberSignIn = sessionTokens
  ? createSignInModule({
      database,
      redis,
      redisTimeoutMs: redisCommandTimeout,
      core: credentialCore,
      sessions: sessionTokens,
      logger,
      appEnv: env.APP_ENV,
      ...(simSwapSignal ? { simSwap: simSwapSignal } : {}),
      // The e-mail code (new device, re-auth) is N39 (P-0977); the phone codes wait for an SMS
      // and WhatsApp template (GAP-MOD03-36), so those channels answer 503.
      ...(codeEmailSender ? { senders: { email: codeEmailSender } } : {}),
    })
  : null;
const memberAuthPorts = {
  ...denyAllMemberAuthPorts(),
  denyList: createRedisSessionDenyList(redis, redisCommandTimeout),
  accountStatus: postgresAccountStatus(database),
  // MOD-05-API-05: the live restriction's scopes for routes that name one (rule 9).
  restrictions: postgresRestrictionReader(database),
  ...(accessTokens && sessionTokens
    ? { tokens: accessTokens, recentAuth: sessionTokens.recentAuth }
    : {}),
};
// Live presence (P-0437, TRX-238): each heartbeat refreshes or removes `presence:{user_id}`.
const presence = createPresenceWriter({
  live: redisLivePresence(redis, redisCommandTimeout),
  preferences: postgresPreferenceSource(database),
  entitlements: memberEntitlements,
});
const gateway = createWebSocketGateway({
  onHeartbeat: (principal) => presence.heartbeat(principal.memberId),
  tokens: memberAuthPorts.tokens,
  denyList: memberAuthPorts.denyList,
  revocations: postgresSessionRevocation(database),
  relay,
  registry: createRedisConnectionRegistry(redis, redisCommandTimeout),
  // Feature events that name a `rateLimitPolicy` (MOD-08 `chat.actions`) consume it here.
  rateLimits,
  // TRX-267 (P-0472): the per-socket frame cap, admin-managed; read once per socket per minute.
  frameCap: () => platformConfig.remoteConfig.get('realtime.socket_frames_per_minute'),
  // P-1003: the realtime.ws_* keys through the live settings.
  authTimeoutMs: wsSetting['realtime.ws_auth_timeout_ms'],
  maxFrameBytes: wsSetting['realtime.ws_max_frame_bytes'],
  slowConsumerBytes: wsSetting['realtime.ws_slow_consumer_bytes'],
  maxPendingFrames: wsSetting['realtime.ws_max_pending_frames'],
  logger,
});

// P-1365 (GAP-MOD13-11): MOD-13's member frames (`meetup.updated`, `trusted_contact.updated`),
// after the commit, to the audience 0366's definers allow.
const meetupEvents = createMeetupEvents({
  store: postgresMeetupEventsStore(database, adminDatabase),
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
});

// Vendor webhooks (MOD-00-API-08): owning modules register their vendors on `webhooks`. Until a
// processing queue is named (GAP-MOD00-29) a stored event waits as `received` for webhooks.retry.
const webhooks = createWebhookIntake({
  store: postgresWebhookStore(database),
  queue: pendingRowWebhookQueue,
  logger,
});

// Notifications (MOD-11-API-01): the enqueue port, the e-mail and SMS senders, and the Resend and
// Termii webhooks on the intake above.
const notifications = createNotifications({
  env,
  webhooks,
  logger,
  sendTimeoutMs: vendorTimeout('vendors.default.timeout_ms'),
});

// MOD-10-API-03: the RevenueCat webhook on the same intake; 503 until its secret is set.
registerBillingWebhooks({ env, webhooks, logger });

// A trusted contact's YES / STOP reply by SMS (MOD-13-API-07, P-0586): `/webhooks/twilio-sms`, on
// only with Twilio's auth token and the API's public URL (the signature covers the full URL);
// otherwise 503 like every unconfigured vendor (P-1038), so nothing unsigned is ever taken. The
// worker applies the stored replies.
registerTwilioSmsWebhook({ env, webhooks, logger });
// P-1490 (GAP-MOD18-12): Twilio's status callbacks for the codes it sends; 503 until configured.
registerTwilioStatusWebhook({ env, webhooks, logger });

// Admin access (MOD-01): the session cookie and pipeline (API-01, API-03) and sign-in (API-04).
// Console export links (GAP-MOD01-05 (d)): signed in the `exports` bucket when storage is set.
// Without it the API still starts and a link answers `dependency_unavailable`.
// P-0993 (migration 0281, GAP-MOD00-38): the storage port's timeout and the default life of a
// download link are admin-managed keys, read on every call; the closures run only once requests
// arrive, after `platformConfig` below exists.
const storageSettings = {
  timeoutMs: () =>
    platformConfig.remoteConfig.getOr('vendors.r2.timeout_ms', DEFAULT_STORAGE_TIMEOUT_MS),
  linkSeconds: async () =>
    clampDownloadSeconds(
      await platformConfig.remoteConfig.getOr(
        'storage.download_url_seconds',
        DEFAULT_DOWNLOAD_URL_SECONDS,
      ),
    ),
};
// Receipt PDFs (MOD-10-API-05a, GAP-MOD10-36): links are signed in their own bucket when it is set.
const invoiceStorage = invoiceStorageFromEnv(env, storageSettings);
if (!invoiceStorage && env.APP_ENV !== 'local') {
  logger.warn('receipt links are off: no receipts bucket', { missing: ['R2_BUCKET_INVOICES'] });
}
const exportsStorage =
  (env.R2_ENDPOINT || env.R2_ACCOUNT_ID) && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY
    ? createR2Storage({
        ...r2ConfigFromEnv(env),
        timeoutMs: storageSettings.timeoutMs,
        digestTimeoutMs: vendorTimeout('vendors.r2.digest_timeout_ms'),
      })
    : null;
// P-1055 (TRX-831; P-1052 M11): evidence (report and appeal screenshots, age-check documents,
// privacy evidence) is signed with its own token when R2_EVIDENCE_* is set (both or neither, else
// the API stops here); without it the media token signs it, as before.
const evidence = evidenceStorageFor(env, exportsStorage, storageSettings.timeoutMs);
const evidenceStorage = evidence.storage;
if (exportsStorage && !evidence.ownToken && env.APP_ENV !== 'local') {
  logger.warn('evidence is signed with the media token: no evidence token set', {
    missing: ['R2_EVIDENCE_ACCESS_KEY_ID', 'R2_EVIDENCE_SECRET_ACCESS_KEY'],
  });
}
// P-1258 (TRX-1032; GAP-MOD04-57): without an evidence bucket, evidence's clean copies share
// `originals` with profile media, so the evidence token cannot be scoped to evidence alone.
if (exportsStorage && !evidence.ownBucket && env.APP_ENV !== 'local') {
  logger.warn('evidence is kept in the originals bucket: no evidence bucket set', {
    missing: ['R2_BUCKET_EVIDENCE'],
  });
}
if (!exportsStorage) {
  logger.warn('console export links are off: storage not set', {
    missing: ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
  });
}
const adminAccess = createAdminAccess({
  appEnv: env.APP_ENV,
  database: adminDatabase,
  exportsStorage,
  // P-1236 (TRX-1010; GAP-MOD01-20): each module's own read rule decides who receives its
  // broadcasts, so a scoped holder's stream matches what their REST reads show.
  streamScopeRules: ADMIN_STREAM_SCOPE_RULES,
  // Called after a commit, never during start-up, so `adminStream` below is defined by then.
  sessionsEnded: (adminId) =>
    adminStream.publishToAdmin(adminId, {
      type: SESSION_REVOKED_EVENT,
      data: {},
      permission: null,
    }),
  // A sign-in alert to the admin it is about and to each holder of admins.manage (TRX-121).
  alertRaised: async (alert) => {
    for (const adminId of alert.recipients) {
      await adminStream.publishToAdmin(adminId, {
        type: SECURITY_ALERT_EVENT,
        data: { id: alert.id, rule: alert.rule, admin_id: alert.adminId },
        permission: null,
      });
    }
  },
  logger,
  // Approval events and bell rows after each committed request and decision (TRX-116).
  approvalEvents: (adminId, event) => adminStream.publishToAdmin(adminId, event),
  signIn: {
    // P-1003: admin.pending_signin_seconds (lower-only) for the pending sign-in and the cookie.
    pendingSeconds: signInSetting['admin.pending_signin_seconds'],
    state: createRedisSignInState(redis, undefined, {
      pendingSeconds: signInSetting['admin.pending_signin_seconds'],
      timeoutMs: redisCommandTimeout,
    }),
    cipher: createFieldCipher(fieldKeys),
    passkeys: createPasskeyVerifier(env.ADMIN_CONSOLE_ORIGIN),
    breach: createRangeBreachCheck({ baseUrl: env.PWNED_RANGE_URL, timeoutMs: breachTimeoutMs }),
  },
});
// MOD-02-API-05: flag, remote-config and maintenance changes through the approval engine.
// GAP-MOD02-34: each approved config change rings the super admins' bell and, after commit,
// sends them config.changed. Called after a commit, so `adminStream` is defined by then.
const configNews = (adminId: string, event: AdminEventInput) =>
  adminStream.publishToAdmin(adminId, event);
registerConfigExecutors(adminAccess.approvalRegistry, configNews);
// MOD-10-API-10c (P-0528): A21 price and matrix changes on approval.
registerBillingChangeExecutors(adminAccess.approvalRegistry);
// MOD-02-API-06: rate limits, vendors and markets; an approved rate-limit change tells every API
// instance to reload its policies (rule 15).
registerPlatformExecutors(
  adminAccess.approvalRegistry,
  () => publishPolicyChange(redis),
  configNews,
);
// MOD-02-API-07: the catalogue changes that need a second admin.
registerCatalogueExecutors(adminAccess.approvalRegistry);
// MOD-10-API-08a: refunds wait for a second admin (rule 14).
registerBillingExecutors(adminAccess.approvalRegistry);
// MOD-15-API-04: the site settings that change through approval (TRX-364).
registerCmsExecutors(adminAccess.approvalRegistry);
registerTemplateExecutors(adminAccess.approvalRegistry);
// MOD-16-API-01 (P-0575): publishing a legal version, four eyes under legal.publish.
registerLegalExecutors(adminAccess.approvalRegistry);
// MOD-16-API-04 (P-0624): "Erase now", four eyes under users.erase; nothing is erased here. On
// approval the member's sessions are revoked through the token service and deny-listed after the
// commit (P-1399); without
// it (no JWT key pair, local only) an approval that has sessions to end fails closed (503).
const tokenServiceDown = () =>
  Promise.reject(new Error('member token service is off: no JWT key pair'));
registerPrivacyExecutors(
  adminAccess.approvalRegistry,
  sessionTokens
    ? {
        deny: (ids) => sessionTokens.deny(ids),
        revoke: (tx, input) => sessionTokens.revoke(tx, input),
        logger,
      }
    : { deny: tokenServiceDown, revoke: tokenServiceDown },
);
// MOD-16-API-05a (P-0702): placing and releasing a legal hold run on approval.
registerLegalHoldExecutors(adminAccess.approvalRegistry);
// MOD-17-API-04 (P-0773): IP rule create, update and remove under security.ip_lists.
registerIpRuleExecutors(adminAccess.approvalRegistry);
// P-0757 (MOD-16 rule 28): birth-date rectification from a privacy request, under approval.
registerBirthDateRectifyExecutor(adminAccess.approvalRegistry);
registerBroadcastExecutors(adminAccess.approvalRegistry);
registerMemberExportExecutors(adminAccess.approvalRegistry);
// P-1043 (TRX-819): a country-scoped users.export holder downloads an A09 export only while every
// member it names is in their scope.
adminAccess.exportScopes.register(MEMBER_EXPORT_MODULE, memberExportScopeCheck(adminDatabase));
// MOD-15-API-08b (P-0645): the waitlist export and the launch message.
registerWaitlistExecutors(adminAccess.approvalRegistry);
registerAnnouncementExecutors(adminAccess.approvalRegistry);
// MOD-09-API-09: abuse rules change only by approval (rule 28).
registerRuleExecutors(adminAccess.approvalRegistry);
// MOD-09-API-09c: sanction reason codes change only by approval (GAP-MOD09-72).
registerReasonExecutors(adminAccess.approvalRegistry);
// MOD-09-API-09b (P-0499): device ban and unban, four eyes under users.ban (GAP-MOD09-06).
registerRiskExecutors(adminAccess.approvalRegistry);
// MOD-09-API-08: the sanctions ladder changes only through its own executor (rule 27).
registerLadderExecutor(adminAccess.approvalRegistry);
// Admin global search (MOD-00 stage B): modules register their result types here; each is read
// only by the holders of its permission, checked by MOD-01's pipeline. Members (P-0893): a
// nickname or an id's last 8, through the directory's own where-clause, never an email or phone.
const adminSearchRegistry = createAdminSearchRegistry();
adminSearchRegistry.register(memberSearchProvider(adminDatabase));
const adminSearch = createAdminSearch({
  registry: adminSearchRegistry,
  ports: adminAccess.ports,
  logger,
  // P-1008 (TRX-784, GAP-MOD00-82): the console's search length, within the contract's 2..100.
  queryLength: async () => ({
    min: wholeWithin(
      await platformConfig.remoteConfig.getOr(
        'admin.search_query_min_chars',
        SEARCH_QUERY_SETTINGS.min.fallback,
      ),
      SEARCH_QUERY_SETTINGS.min,
    ),
    max: wholeWithin(
      await platformConfig.remoteConfig.getOr(
        'admin.search_query_max_chars',
        SEARCH_QUERY_SETTINGS.max.fallback,
      ),
      SEARCH_QUERY_SETTINGS.max,
    ),
  }),
});
// The admin event stream (MOD-00-API-07): MOD-01 decides who receives each event.
const adminStream = createAdminStreamHub({
  relay,
  filter: adminAccess.streamFilter,
  logger,
  maxQueued: adminStreamSetting['realtime.admin_stream_max_queued'],
});
// Each committed audit row to the holders of audit.read (GAP-MOD01-05 (e), TRX-121).
onAuditCommitted((rows) => {
  for (const row of rows) {
    void adminStream
      .publishToAll({
        type: AUDIT_APPENDED_EVENT,
        data: { id: String(row.id), action: row.action, created_at: row.createdAt.toISOString() },
        permission: AUDIT_APPENDED_PERMISSION,
      })
      .catch((error: unknown) =>
        logger.warn('audit.appended not published', { error: errorLabel(error) }),
      );
  }
});
// P-1202 (TRX-976): the support inbox's events on the admin stream.
const supportEvents = supportStreamEvents(adminStream, logger);
if (!env.ADMIN_CONSOLE_ORIGIN) {
  logger.warn('admin passkeys are off: ADMIN_CONSOLE_ORIGIN not set', {
    missing: ['ADMIN_CONSOLE_ORIGIN'],
  });
}
if (env.APP_ENV !== 'local' && !env.ADMIN_EDGE_SECRET) {
  logger.warn('admin surface is closed: ADMIN_EDGE_SECRET not set', {
    missing: ['ADMIN_EDGE_SECRET'],
  });
}
// P-1163 (TRX-937): each optional feature that is off says so once, outside local (names only).
warnOffFeatures(env.APP_ENV, API_OPTIONAL_FEATURES, process.env, (message, fields) =>
  logger.warn(message, fields),
);

// Translations (MOD-02-API-08): publish snapshots go to the R2 bucket when
// R2_BUCKET_I18N_SNAPSHOTS is set (P-0346), else to a directory (TRX-129). On a hosted service
// that directory does not outlive a deploy, so there it is not durable and a publish is refused
// with 503 (GAP-MOD02-17).
const snapshots = snapshotStoreFromEnv(env, { timeoutMs: storageSettings.timeoutMs });
const translations = createTranslationsModule({
  adminDatabase,
  memberDatabase: database,
  snapshots,
});
if (!snapshots.durable) {
  logger.warn('translation publishing is off: no R2 bucket for snapshots', {
    missing: ['R2_BUCKET_I18N_SNAPSHOTS'],
  });
}

// Request rollups (MOD-00 behaviour 15): measured in memory, flushed each minute to
// api_request_rollups and api_request_samples on the member pool, off the request path.
// MOD-17-API-03b (P-0845): each sample also goes to the A32 Live view over the relay, only while a
// stream is open on some instance; Redis down only pauses the view (never a request or the flusher).
const networkSamplesWatchers = async () => {
  const answer = (await redis.send('PUBSUB', ['NUMSUB', NETWORK_SAMPLES_CHANNEL])) as unknown[];
  return Number(answer[1] ?? 0);
};
const liveSamples = createLiveSamplePublisher({
  relay,
  watchers: networkSamplesWatchers,
  logger,
  checkMs: liveWatchSetting['network.live_watch_check_ms'],
});
const networkLive = createNetworkStream({
  relay,
  access: adminAccess.streamFilter,
  logger,
  maxQueued: networkStreamSetting['network.stream_max_queued'],
});
const metrics = createRequestMetrics({ onSample: liveSamples.offer });
const metricsFlusher = startMetricsFlusher({
  metrics,
  sink: postgresMetricsSink(database),
  logger,
});

// MOD-02: remote config and flags (API-01), `GET /v1/config` on the member login (API-02), and the
// website's config behind `GET /public/v1/config` and the website form guard (API-03).
const platformConfig = createPlatformConfigModule({
  database,
  redis,
  logger,
  redisTimeoutMs: redisCommandTimeout,
});
// MOD-05: a sanction tells the member's sockets after commit (`ent:{id}` cleared first).
const accountSignal = createAccountSignal({
  del: (key) => redis.del(key),
  publishToUser: (memberId, frame) => gateway.publishToUser(memberId, frame),
  logger,
  timeoutMs: redisCommandTimeout,
});
// P-1284 (TRX-1058; GAP-MOD05-10, GAP-MOD10-71): MOD-10's BillingPort behind MOD-05's and
// MOD-09's sanctions, in place of the no-op. A suspension pauses the member's web (Flutterwave)
// plan, a lift resumes it and credits the paid days lost, a ban cancels it at its period end and an
// A11 credit is applied (MOD-05 rules 11–13, 17). Each call runs after the caller's commit and only
// writes a billing.sync hand-off or a credit through 0127's definers on the admin login: no vendor
// is called in the admin's request. Store plans keep billing (AD-25): no hand-off is written.
const memberAdminBilling = billingPort(adminDatabase, { requestedBy: 'MOD-05' });
const safetyBilling = billingPort(adminDatabase, { requestedBy: 'MOD-09' });
// MOD-05-API-05: A11 restrict, suspend and lift. A suspension ends the member's sessions through
// MOD-03's session tokens, so without the token key pair the routes answer 503.
const memberSanctions = sessionTokens
  ? createSanctions({
      store: postgresSanctionStore({ database: adminDatabase, revoker: sessionTokens }),
      scope: postgresMemberScope(adminDatabase),
      durations: () => platformConfig.remoteConfig.getOr('safety.sanction_durations', {}),
      denyList: sessionTokens,
      billing: memberAdminBilling,
      signal: accountSignal,
      warn: (message, fields) => logger.warn(message, fields),
    })
  : null;
// MOD-05-API-06: ban, unban and duplicate resolution, executed by a second admin's approval. A ban
// ends the member's sessions through MOD-03's session tokens, so without them the routes answer 503.
// P-0681 (TRX-461): a ban filed from a MOD-09 case or an unban from an appeal finishes the case or
// the appeal when its approval executes, and frees it when the request is rejected or cancelled.
const caseApprovalSide = caseApprovalLink({ onDecided: watchersOnDecide });
const appealApprovalSide = appealApprovalLink();
if (sessionTokens) {
  registerMemberAdminExecutors(adminAccess.approvalRegistry, {
    sessions: sessionTokens,
    deny: sessionTokens,
    signal: accountSignal,
    billing: memberAdminBilling,
    logger,
    appEnv: env.APP_ENV,
    caseLink: {
      banExecuted: caseApprovalSide.banExecuted,
      unbanExecuted: appealApprovalSide.unbanExecuted,
      approvalClosed: (tx, input) =>
        input.appealId
          ? appealApprovalSide.approvalClosed(tx, { ...input, appealId: input.appealId })
          : caseApprovalSide.approvalClosed(tx, input),
    },
  });
}
// `i18n` in the bootstrap is each locale's published catalogue version (TRX-035, TRX-142).
const configBootstrap = createConfigBootstrapModule({
  database,
  config: platformConfig,
  catalogueVersions: translations.versions,
  // The public OAuth client ids for the web app (TRX-171): the audiences the API checks.
  oauthClientIds: {
    googleWeb: env.GOOGLE_OAUTH_WEB_CLIENT_ID,
    appleServices: env.APPLE_SERVICES_ID,
  },
  // Whether P1 is offered (TRX-194, GAP-MOD03-99): the phone module's own answer, asked per call.
  // `memberPhone` is composed further down, before the server takes its first request.
  signInMethods: () => ({ phone: memberPhone?.offered ?? false }),
});
const readOnlyGate = createReadOnlyGateModule({ database, logger });
// Email sign-up (MOD-03-API-03a). The code e-mail is N39 through the outbox (P-0977; GAP-MOD03-24),
// to an address with no account yet; `email/verify` needs the member token key pair.
const memberSignup = createEmailSignupModule({
  ...(codeEmailSender ? { sender: codeEmailSender } : {}),
  database,
  redis,
  redisTimeoutMs: redisCommandTimeout,
  rateLimits,
  flags: platformConfig.flags,
  integrity: integrityVerifierFor(env.APP_ENV),
  ...(sessionTokens ? { sessions: sessionTokens } : {}),
  logger,
});
// Onboarding (MOD-03-API-03b): the steps after the e-mail code, the age gate and completion.
const memberOnboarding = createOnboardingModule({
  database,
  redis,
  redisTimeoutMs: redisCommandTimeout,
  breach: createRangeBreachCheck({ baseUrl: env.PWNED_RANGE_URL, timeoutMs: breachTimeoutMs }),
  outbox: notifications.outbox,
  logger,
});
// P-1155: a saved location, preferences or international countries drops the member's cached deck
// lists, so the next page is built from what was saved. A Redis failure only logs.
const deckChanged = redisDeckInvalidation(redis, {
  timeoutMs: redisCommandTimeout,
  onError: (error) =>
    logger.warn('deck lists not dropped', {
      error: errorLabel(error),
    }),
});
// Nickname, location, consents and the legal read (MOD-03-API-03c).
const memberSetup = createMemberSetupModule({
  database,
  logger,
  appEnv: env.APP_ENV,
  deckChanged,
});

// MOD-04-API-02: answers, partner preferences and the pool count (P-0385).
const profilePreferences = createPreferencesService({
  store: postgresPreferencesStore(database),
  entitlements: memberEntitlements,
  deckChanged,
});
// P-0407: signed GETs of processed media renditions (variants bucket only), for the member's own
// slots; without storage the slots carry no URL.
const variantSigner = exportsStorage
  ? createVariantSigner({
      storage: exportsStorage,
      // P-1396: from the live snapshot, so a signature inside a transaction does no I/O.
      ttlSeconds: () => Promise.resolve(variantUrlSetting['media.variant_url_ttl_seconds']()),
    })
  : undefined;
// MOD-12-API-02/03: the Groups reads, shared by the create path's answer.
const groupsReads = createGroupsReads({
  reader: postgresGroupsReader(database),
  flags: platformConfig.flags,
  codecs: groupsCodecs(),
});
// MOD-12-API-08 (TRX-365): the owner and admin controls through 0175's definers.
const groupsManage = createGroupsManage({
  store: postgresGroupsManageStore(database),
  writer: postgresGroupsWriter(database),
  reads: groupsReads,
  flags: platformConfig.flags,
  abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
});
// MOD-12-API-07 (TRX-361): the group meet-up card's frames (P-1288: MOD-13 writes the card in its
// own transaction and announces it here after the commit).
const groupSystemMessages = createGroupSystemMessages({
  store: postgresGroupsMessagesStore(database),
  flags: platformConfig.flags,
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
});
// MOD-04-API-01: the member's own profile; bio, job title and employer through the abuse rules.
const memberProfile = createProfileService({
  store: postgresProfileStore(database, variantSigner ? { signer: variantSigner } : {}),
  entitlements: memberEntitlements,
  abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
});
// MOD-04-API-04: the member's media. Uploads go to the quarantine bucket with the same R2 token
// as the export links; without storage the routes answer 503. `media.process` takes the
// `processing` rows (MOD-04-WRK-01): the API's login cannot reach the pg-boss schema.
const memberMedia = exportsStorage
  ? createMediaService({
      store: postgresMediaStore(database, variantSigner ? { signer: variantSigner } : {}),
      storage: exportsStorage,
      entitlements: memberEntitlements,
      queue: pendingRowMediaQueue,
      logger,
      appEnv: env.APP_ENV,
    })
  : null;
if (!memberMedia) {
  logger.warn('member media is off: storage not set', {
    missing: ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
  });
}
// MOD-04-API-05: the shared review queue and A13 moderation. A deactivated admin's claims go back
// to the queue (MOD-01 rule 41). The preview links need storage; without it they are null.
// Profile strength is recomputed in each decision's transaction.
const reviewQueues = createQueueRegistry();
adminAccess.queueReassigners.register(moderationCaseReassigner);
// MOD-14-API-03 (P-0546): a deactivated admin's open support tickets.
adminAccess.queueReassigners.register(supportTicketReassigner);
// MOD-13-API-09 (rule 30): a deactivated admin's open escalations go back to the desk.
adminAccess.queueReassigners.register(escalationReassigner);
const mediaModeration = createModerationModule({
  database: adminDatabase,
  config: platformConfig.remoteConfig,
  appEnv: env.APP_ENV,
  adminStream,
  ...(exportsStorage ? { storage: exportsStorage } : {}),
  logger,
  historyMax: listSetting['media.history_max'],
  registry: reviewQueues,
});
// MOD-09-API-06: A14 cases on the same registry. P-0650 (TRX-431): a case's warning, restriction
// or suspension is MOD-05's own write in the case's transaction; a ban answers 503 until P-0681
// (GAP-MOD09-40, partly closed). A suspension ends sessions, so without MOD-03's session tokens
// the placeholder stays.
// MOD-09-API-08: A16 appeals on the same registry. P-0650: an overturn lifts a restriction or a
// suspension through MOD-05's lift; P-0681: a ban's overturn files MOD-05's unban for a second
// admin (GAP-MOD09-56); owed paid days are booked and applied by MOD-10's billing adapter in the
// appeal's transaction (P-0739, GAP-MOD09-57; P-0522's `billingCreditPort`, database writes only).
const safetyAppeals = createSafetyAppealsModule({
  database: adminDatabase,
  historyItems: listSetting['cases.history_items'],
  credits: billingCreditPort(),
  config: platformConfig.remoteConfig,
  registry: reviewQueues,
  ...(exportsStorage ? { storage: exportsStorage } : {}),
  ...(evidenceStorage ? { evidenceStorage } : {}),
  lift: mod05Lift({
    signal: accountSignal,
    billing: safetyBilling,
    warn: (message, fields) => logger.warn(message, fields),
    // The unban executes only where MOD-05's executors are registered (session tokens).
    ...(sessionTokens ? { approvals: adminAccess.approvals } : {}),
  }),
});
// P-0650, P-0681: a case's (and a failed age check's) sanctions through MOD-05, a ban filed for
// its second admin in the decision's transaction. Needs MOD-03's session tokens, as A11 does.
const caseRestrictions = sessionTokens
  ? mod05Restrictions({
      revoker: sessionTokens,
      denyList: sessionTokens,
      signal: accountSignal,
      billing: safetyBilling,
      durations: sanctionDurationsOn,
      warn: (message, fields) => logger.warn(message, fields),
      approvals: adminAccess.approvals,
    })
  : undefined;
const safetyCases = createSafetyCasesModule({
  database: adminDatabase,
  historyItems: listSetting['cases.history_items'],
  config: platformConfig.remoteConfig,
  scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
  registry: reviewQueues,
  adminStream,
  // MOD-09-API-06b (P-0490): watchers hear of a decision in its own transaction.
  onDecided: watchersOnDecide,
  logger,
  ...(caseRestrictions ? { restrictions: caseRestrictions } : {}),
});
// MOD-09-API-06b (P-0490): watch, QA and the age check. A failed age check bans through the same
// RestrictionPort as a case decision: a `minor` ban filed for its second admin (P-0681, rule 19).
// The ID links sign in `originals` when storage is set; without it that route answers 503.
const caseExtras = createCaseExtras(
  adminDatabase,
  caseRestrictions,
  // P-1055: the age-check ID links, signed with the evidence token.
  evidenceStorage ?? undefined,
  storageSettings.linkSeconds,
);
// MOD-09-API-07 (P-0491): A14 reports and the frozen evidence viewer; evidence media is signed
// with P-0407's signer for the console (at most 5 minutes), none without storage.
const safetyReports = postgresSafetyReports({
  database: adminDatabase,
  config: platformConfig.remoteConfig,
  ...(variantSigner ? { signer: variantSigner } : {}),
  // P-0760: screenshots (kind evidence) are signed in `originals`, where media.process keeps them;
  // P-1055: with the evidence token.
  ...(evidenceStorage ? { storage: evidenceStorage } : {}),
});
// MOD-13-API-09: A15, the safety desk on the admin database; a write announces
// `escalation.updated` on the admin hub after it commits.
const safetyDesk = createEscalations({
  store: postgresEscalationsStore(adminDatabase, listSetting['meetup.escalations_page_size']),
  events: escalationEvents(adminStream),
  logger,
});
// MOD-06-API-07: A12, the Black Badge review, on the same registry and claim rules. "Also ban"
// goes through A11's approval (`member.ban`), asked only by a decider who holds `users.ban`.
// Refunds are the worker's `badge.refund` (rule 15), never a decision's.
// MOD-18-API-06 (P-0954): A35 research on the admin pool.
const research = postgresResearch(adminDatabase);
const badgeReview = createBadgeReviewModule({
  database: adminDatabase,
  config: platformConfig.remoteConfig,
  adminStream,
  ban: banRequesterFrom(adminAccess),
  // GAP-MOD06-18 (P-0960): an approval clears the member's cached entitlements and tells them.
  signal: accountSignal,
  logger,
  registry: reviewQueues,
});
// Product events (MOD-18-API-02). Answers 503 until the owner sets `analytics.batch_max_events`
// (GAP-MOD18-18).
const analytics = createAnalyticsModule({
  database,
  redis,
  redisTimeoutMs: redisCommandTimeout,
  logger,
  remoteConfig: platformConfig.remoteConfig,
});
// Reactions, Undo and Rewind (MOD-07-API-04): the Redis served set, the restriction read, the
// N01–N03 outbox and the match events after commit. A refused Like's pending action is stored in
// the reaction's transaction by MOD-06's store (P-0776, GAP-MOD07-18).
const discovery = createDiscoveryModule({
  database,
  redis,
  redisTimeoutMs: redisCommandTimeout,
  outbox: notifications.outbox,
  publish: (memberId, frame) =>
    withTimeout(gateway.publishToUser(memberId, frame), redisCommandTimeout, 'publish'),
  logger,
  pendingCapture: pendingReactionCapture(),
  // GAP-MOD07-21: a member restricted from discovery or new conversations cannot react.
  restrictionCheckFor: postgresRestrictionCheck,
});
// MOD-06-API-08 (TRX-229): replays a verified member's gated Like or Somewhat once, through
// MOD-07's live reaction path (P-0776, GAP-MOD07-19: the replayer registered).
const pendingReplay = pendingReactionReplay(database, discovery.reactions, (error, actionId) =>
  logger.warn('pending action replay failed', {
    action_id: actionId,
    error: error instanceof Error ? error.name : 'unknown',
  }),
);

// P-0618 (TRX-403), the deck's wiring follow-up: the cards' photo signer (MOD-04's variant
// signer, null without storage) and the consent port (applied by `shared_spec_keys()` in the
// database, TRX-252), shared by the spec profile, the likes list and
// the match views. Presence counts `online` only (TRX-238).
const cardPhotoSigner = variantCardPhotoSigner(database, variantSigner);
// P-0809 (TRX-584): chat attachments and intro voice notes, signed only for a member who may see
// them (chat_media_variants(), migration 0230); P-0825 (TRX-599): the other member's shown main
// photo through the cards' signer. Null without storage.
const chatSigner = postgresChatSigner(database, variantSigner, cardPhotoSigner);
const specConsent = databaseAppliedSpecConsent();
const unreadBadge = redisUnreadBadge(redis, redisCommandTimeout);
// The badge is a cached count: a failure to update it never fails the read (rule 23: no member data).
const onBadgeError = (error: unknown) =>
  logger.warn('unread badge update failed', {
    error: errorLabel(error),
  });
// GAP-MOD07-20 (P-0775, TRX-550): what D7 and D4 show joins the served set, so liking back works;
// the reaction still spends the day's quota (rule 10). A failed add is logged; the read stands.
const discoveryServedRecorder = createServedRecorder({
  served: discovery.servedSet,
  localDay: (memberId) =>
    withMemberTx(database, memberId, (tx) => memberLocalDay(tx, memberId, new Date())),
  onError: (error) =>
    logger.warn('served set not updated', {
      error: errorLabel(error),
    }),
});
const discoverySpecProfiles = createSpecProfiles({
  reader: postgresSpecProfileReader(database),
  signer: cardPhotoSigner,
  consent: specConsent,
  restrictions: postgresRestrictionCheck(database),
  served: discoveryServedRecorder,
});
const discoveryLikes = createLikes({
  reader: postgresLikesReader(database),
  signer: cardPhotoSigner,
  entitlements: memberEntitlements,
  badge: unreadBadge,
  onBadgeError,
  served: discoveryServedRecorder,
});
// P-1156: one presence reader for the match views and the deck, so a Redis without MGET is logged
// once and both then read one key at a time.
const discoveryPresence = redisPresence(redis, redisCommandTimeout, (command, error) =>
  logger.warn('redis refused a batched command; reading one key at a time', {
    command,
    error: errorLabel(error),
  }),
);
const discoveryMatchViews = createMatchViews({
  reader: postgresMatchReader(database),
  signer: cardPhotoSigner,
  consent: specConsent,
  presence: discoveryPresence,
  badge: unreadBadge,
  entitlements: memberEntitlements,
  onBadgeError,
});

// P-0621 (TRX-404), the deck (MOD-07-API-02 part b): rule 12's candidates from
// `discovery_candidates()` (migration 0194), deal-breakers with Premium+, the 50 cached per tab,
// the merged spec quota and served set, and the cards' shared adapters above.
const deckEntitlements = resolverDeckEntitlements(memberEntitlements);
const discoveryDeck = createDeck({
  candidates: postgresCandidateSource(database, deckEntitlements),
  consent: specConsent,
  // P-1183: a Redis without EVAL is logged once; the remainder is then compared and written apart.
  cache: redisDeckCache(redis, redisCommandTimeout, (command, error) =>
    logger.warn('redis refused a scripted command; writing the deck list in two steps', {
      command,
      error: errorLabel(error),
    }),
  ),
  served: discovery.servedSet,
  reader: postgresDeckReader(database, undefined, deckEntitlements.dealbreakers),
  signer: cardPhotoSigner,
  presence: discoveryPresence,
  restriction: postgresRestrictionCheck(database),
  entitlements: deckEntitlements,
  quota: specQuotaPort({
    database,
    quota: discovery.specQuota,
    ledger: postgresSpecLedger(database),
    redis,
  }),
  // P-0622 (TRX-405): a low list is queued for feed.refill; a queue failure only logs.
  refill: redisRefillQueue({ redis, entitlements: deckEntitlements }),
  onRefillError: (error) =>
    logger.warn('feed refill request failed', {
      error: errorLabel(error),
    }),
  // P-1150 (TRX-924): a read serves the page without the day's de-dup; a write answers 503.
  onServedSetError: (error, step) =>
    logger.warn(
      step === 'read'
        ? 'served set unavailable, deck served without the day de-dup'
        : 'served set unavailable, deck page refused',
      { error: errorLabel(error) },
    ),
  // P-1293 (TRX-1067): a deck cache read builds the list; a write after the page is recorded only logs.
  onDeckCacheError: (error, step) =>
    logger.warn(
      step === 'read'
        ? 'deck cache unavailable, list built for this request'
        : 'deck cache not written, page served',
      { error: errorLabel(error) },
    ),
});

// Google and Apple sign-in (MOD-03-API-06a) on the same core and sign-in step. The S2 code e-mail
// is N39 through the outbox (P-0977; GAP-MOD03-31).
const memberOAuth =
  sessionTokens && memberSignIn
    ? createOAuthModule({
        database,
        redis,
        redisTimeoutMs: redisCommandTimeout,
        rateLimits,
        flags: platformConfig.flags,
        core: credentialCore,
        signIn: memberSignIn,
        sessions: sessionTokens,
        audiences: oauthAudiencesFromEnv(env),
        jwksTimeoutMs: vendorTimeout('vendors.oauth_jwks.timeout_ms'),
        logger,
        ...(codeEmailSender ? { sender: codeEmailSender } : {}),
      })
    : null;
// Phone sign-in (MOD-03-API-07) on the same core and sign-in step. The SMS sender waits for MOD-11's
// template (GAP-MOD03-36): both routes answer 503 until it is wired. Production answers 404
// `feature_disabled` until a SIM-swap vendor answers (rule 15; GAP-MOD03-77).
if (phoneSignInBlocked(env.APP_ENV, simSwapSignal)) {
  logger.warn('phone sign-in is off in production: no SIM-swap vendor (GAP-MOD03-77)');
}
// P-1049/P-1051 (TRX-825, TRX-827): the countries a paid text may go to (`sms.allowed_countries`),
// and the gate phone sign-in and trusted contacts send through (the allow-list, sms.country and
// sms.global). The Black Badge phone step checks the same list itself.
const smsAllowedCountries = async (): Promise<readonly string[]> => {
  const value: unknown = await platformConfig.remoteConfig.getOr('sms.allowed_countries', []);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
};
const smsGate = createSmsGate({
  countryOf: postgresNumberCountry(database),
  allowedCountries: smsAllowedCountries,
  limit: (policy, subject) => checkRateLimit(rateLimits, policy, subject, logger),
  // Coordinator, 26 Dec 2026: a reached cap is an ops notice (jobs.read holders), once a window.
  capReached: postgresSmsCapAlert(database, logger),
});
const memberPhone = memberSignIn
  ? createPhoneSignInModule({
      database,
      core: credentialCore,
      signIn: memberSignIn,
      smsGate,
      appEnv: env.APP_ENV,
      ...(simSwapSignal ? { simSwap: simSwapSignal } : {}),
      logger,
    })
  : null;
// MOD-03-API-06b: D17's sign-in methods, beside the providers they link.
// MOD-04-API-03: PM8 prompts. Profile strength (API-01) is recomputed on each change once it lands.
const memberPrompts = createPromptsModule({
  database,
  config: platformConfig,
  logger,
  ...(variantSigner ? { signer: variantSigner } : {}),
});
const memberSignInMethods = memberOAuth
  ? createSignInMethodsModule({
      database,
      redis,
      redisTimeoutMs: redisCommandTimeout,
      core: credentialCore,
      audiences: oauthAudiencesFromEnv(env),
      jwksTimeoutMs: vendorTimeout('vendors.oauth_jwks.timeout_ms'),
      logger,
    })
  : null;

// MOD-08-API-09: the one close path; MOD-09-API-03's blocks announce what they close through it.
const conversationCloser = createConversationCloser({
  store: postgresCloseStore(database),
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
});
// MOD-08-API-03 (TRX-247): intro open and message; presence in Redis, frames on the gateway.
const memberIntros = createIntroService({
  database,
  entitlements: createEntitlementResolver({
    source: postgresEntitlementSource(database),
    cache: redisEntitlementCache(redis, redisCommandTimeout),
  }),
  abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
  presence: redisIntroPresence(redis, redisCommandTimeout),
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
  signMedia: chatMediaSigning(variantSigner),
});

// MOD-08-API-07 (TRX-262): read marking, settings, reactions and delete (migration 0087).
const memberConversationActions = createConversationActions({
  store: postgresActionsStore(database),
  reader: postgresChatReader(database),
  entitlements: createEntitlementResolver({
    source: postgresEntitlementSource(database),
    cache: redisEntitlementCache(redis, redisCommandTimeout),
  }),
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
  // P-0805 (GAP-MOD08-09): the owner's reaction set, read at each reaction; null while not set.
  reactionSet: () => platformConfig.remoteConfig.get('chat.reaction_set'),
});

// MOD-08-API-06 (TRX-257): the chat send through send_message() (migration 0084).
const memberSend = createMessageSender({
  store: postgresSendStore(database),
  reader: postgresChatReader(database),
  signer: chatSigner,
  entitlements: createEntitlementResolver({
    source: postgresEntitlementSource(database),
    cache: redisEntitlementCache(redis, redisCommandTimeout),
  }),
  abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
  limit: (policy, memberId) => checkRateLimit(rateLimits, policy, memberId, logger),
  publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
  logger,
});

// MOD-08-API-10 (P-0454, TRX-265): the chat's client-to-server WebSocket events, on the same
// services as REST; typing is capped by `chat.typing` (dropped silently over it).
registerMessagingSocketEvents(gateway, {
  sender: memberSend,
  actions: memberConversationActions,
  openIntro: (memberId, sessionId) => memberIntros.open(memberId, sessionId),
  typing: typingStore(database, redis),
  typingAllowed: async (memberId) => {
    const check = await checkRateLimit(rateLimits, 'chat.typing', memberId, logger);
    return (
      check.outcome !== 'limited' &&
      check.outcome !== 'locked' &&
      !(check.outcome === 'unavailable' && check.refuse)
    );
  },
  localeOf: postgresLocaleOf(database),
});

// P-1087 (TRX-863): the worker's Redis heartbeat, for GET /health/worker and /ready.
const checkWorker = createCheckWorker(workerHeartbeatReader(redis, redisCommandTimeout));
const app = createApp({
  env,
  logger,
  bodyLimits: liveBodyLimits,
  // MOD-17-API-02 (P-0771): live deny rules from `ip_access_rules`, on the member login.
  ipRules: createIpRuleCheck({ load: postgresIpRuleLoader(database), logger }),
  observability: { metrics, telemetry },
  checkReadiness: createCheckReadiness({
    database: postgresProbe(database),
    redis: redisProbe(redis, redisCommandTimeout),
    // P-1087 (TRX-863): the newest migration the code knows is applied.
    migrations: migrationsProbe(database),
    // For information only: never changes /ready's status or code.
    worker: workerProbe(checkWorker),
  }),
  checkWorker,
  surfaces: {
    rateLimits,
    auth: {
      // Member tokens from MOD-03-API-02 when the key pair is set; deny-all otherwise.
      member: createMemberGuards(memberAuthPorts),
      admin: createAdminGuards(adminAccess.ports),
    },
    // P-1003: the lease of a running request, platform.idempotency_lease_seconds.
    idempotency: {
      ...createRedisIdempotencyStore(redis, redisCommandTimeout),
      leaseMs: () => idempotencySetting['platform.idempotency_lease_seconds']() * 1000,
    },
    realtime: { gateway, adminStream },
    adminSearch,
    webhooks,
    notifications,
    siteConfig: platformConfig.siteConfig,
    // MOD-14-API-06 (P-0562, TRX-347): website uploads into quarantine, scanned before any use.
    webUploads: {
      appEnv: env.APP_ENV,
      limits: async () =>
        parseLimits({
          maxBytes: await platformConfig.remoteConfig.getOr(WEB_UPLOAD_KEYS.maxBytes, 5_242_880),
          urlTtlSeconds: await platformConfig.remoteConfig.getOr(
            WEB_UPLOAD_KEYS.urlTtlSeconds,
            600,
          ),
          contactTypes: await platformConfig.remoteConfig.getOr(WEB_UPLOAD_KEYS.contactTypes, []),
          evidenceTypes: await platformConfig.remoteConfig.getOr(WEB_UPLOAD_KEYS.evidenceTypes, []),
          cvTypes: await platformConfig.remoteConfig.getOr(WEB_UPLOAD_KEYS.cvTypes, []),
          storyPhotoTypes: await platformConfig.remoteConfig.getOr(
            WEB_UPLOAD_KEYS.storyPhotoTypes,
            [],
          ),
        }),
      store: postgresWebUploadStore(database),
      ...(exportsStorage ? { storage: exportsStorage } : {}),
    },
    // MOD-14-API-07 (P-0565, TRX-350): website contact submissions and safety reports, stored
    // and acknowledged here; the worker's `contact.route_submissions` opens their tickets and
    // cases (P-0640, TRX-424).
    // MOD-15-API-09 part a (P-0859, TRX-633): job applications; CVs open from the uploads' storage.
    careers: {
      apply: postgresApplyStore(database, fieldKeys ? createFieldCipher(fieldKeys) : null),
      applications: postgresApplicationsStore(
        adminDatabase,
        exportsStorage,
        storageSettings.linkSeconds,
      ),
    },
    // MOD-15-API-06 grants (P-0871, TRX-646): grants on the admin login, opens on the member one.
    investorGrants: {
      grants: postgresGrantsStore({
        database: adminDatabase,
        cipher: fieldKeys ? createFieldCipher(fieldKeys) : null,
        appEnv: env.APP_ENV,
      }),
      open: postgresOpenStore(database, exportsStorage),
    },
    // MOD-15-API-09 part b (P-0913, TRX-688): story shares; W08 carries the partner's link.
    stories: postgresStoryStore(database, fieldKeys ? createFieldCipher(fieldKeys) : null),
    contact: {
      store: postgresContactStore(database),
      cipher: fieldKeys ? createFieldCipher(fieldKeys) : null,
      limits: async () =>
        parseContactLimits({
          retentionMonths: await platformConfig.remoteConfig.getOr(
            CONTACT_KEYS.retentionMonths[0],
            CONTACT_KEYS.retentionMonths[1],
          ),
          maxAttachments: await platformConfig.remoteConfig.getOr(
            CONTACT_KEYS.maxAttachments[0],
            CONTACT_KEYS.maxAttachments[1],
          ),
          safetyMaxAttachments: await platformConfig.remoteConfig.getOr(
            CONTACT_KEYS.safetyMaxAttachments[0],
            CONTACT_KEYS.safetyMaxAttachments[1],
          ),
        }),
    },
    // MOD-15-API-08 (P-0620, TRX-427): the website waitlist (double opt-in, W01 by the outbox).
    waitlist: postgresWaitlistStore({
      database,
      cipher: fieldKeys ? createFieldCipher(fieldKeys) : null,
      appEnv: env.APP_ENV,
    }),
    // MOD-16-API-06 (P-0706, TRX-484): W03's consent receipts (never an IP or a user agent).
    consentReceipts: createConsentReceiptStore(database),
    // MOD-15-API-10 (P-0852, TRX-639): the edge's signed redirect counts; no secret, 503.
    redirectEvents: {
      secret: env.REDIRECT_EVENTS_SECRET,
      store: postgresRedirectCountStore(database),
      logger: logger.child({ module: 'redirect-events' }),
    },
    // MOD-15-API-07 (P-0856, TRX-630): the build's export and preview drafts, as the member API
    // through 0253's definers (never the admin login on a public route); no token or secret: 503.
    publicContent: {
      buildToken: env.CMS_BUILD_TOKEN,
      previewSecret: env.CMS_PREVIEW_SECRET,
      store: postgresPublicContentStore(database),
      logger: logger.child({ module: 'cms-public' }),
    },
    // MOD-11-API-07 (P-0559, TRX-344): the website newsletter (double opt-in, W03 by the outbox).
    newsletter: postgresNewsletterStore({
      database,
      cipher: fieldKeys ? createFieldCipher(fieldKeys) : null,
      appEnv: env.APP_ENV,
      settings: async () => ({
        resendHours: Number(
          await platformConfig.remoteConfig.getOr(
            NEWSLETTER_SETTING_KEYS.resendHours[0],
            NEWSLETTER_SETTING_KEYS.resendHours[1],
          ),
        ),
        confirmDays: Number(
          await platformConfig.remoteConfig.getOr(
            NEWSLETTER_SETTING_KEYS.confirmDays[0],
            NEWSLETTER_SETTING_KEYS.confirmDays[1],
          ),
        ),
      }),
    }),
    // MOD-14-API-05 (P-0554, TRX-339): the public form pipeline's token, timings and origins.
    publicForms: {
      tokens: formTokensFor(env.APP_ENV, env.PUBLIC_FORM_TOKEN_KEY),
      timings: async () => ({
        minSubmitSeconds: Number(
          await platformConfig.remoteConfig.getOr(
            FORM_TIMING_KEYS.minSubmitSeconds[0],
            FORM_TIMING_KEYS.minSubmitSeconds[1],
          ),
        ),
        tokenTtlSeconds: Number(
          await platformConfig.remoteConfig.getOr(
            FORM_TIMING_KEYS.tokenTtlSeconds[0],
            FORM_TIMING_KEYS.tokenTtlSeconds[1],
          ),
        ),
      }),
      allowedOrigins: env.CORS_ALLOWED_ORIGINS,
    },
    configBootstrap,
    readOnlyGate,
    memberProfile,
    profilePreferences,
    ...(memberMedia ? { memberMedia } : {}),
    // MOD-10-API-04a: web checkout; 503 until Flutterwave is configured, 403 until GAP-MOD10-50.
    webCheckout: createWebCheckoutModule({
      database,
      env,
      flutterwaveTimeoutMs: vendorTimeout('vendors.flutterwave.timeout_ms'),
    }),
    trials: createTrials(database, { secret: env.TRIAL_IDENTITY_KEY, appEnv: env.APP_ENV }),
    mediaModeration: {
      moderation: mediaModeration,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    safetyRules: createSafetyRulesModule({
      database: adminDatabase,
      logger,
      topMembers: listSetting['abuse_rules.hits_top_members'],
    }),
    safetyCatalogue: createSafetyCatalogueModule({ database: adminDatabase }),
    safetyLadder: { database: adminDatabase },
    queueCounts: {
      database: adminDatabase,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
      appealSlaHours: () => platformConfig.remoteConfig.getOr('appeals.sla_hours', 48),
    },
    safetyAppeals: {
      appeals: safetyAppeals,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    safetyCases: {
      cases: safetyCases,
      caseExtras,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    // MOD-09-API-09b (P-0499): the A17 risk views; counts, ids and enums only.
    safetyRisk: {
      risk: postgresSafetyRisk({
        database: adminDatabase,
        config: platformConfig.remoteConfig,
        topMembers: listSetting['risk.top_members'],
      }),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    // MOD-18-API-04b (P-0607): the A34 analytics tabs; aggregates and cells only.
    adminAnalytics: {
      analytics: postgresAdminAnalytics(adminDatabase),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    // MOD-18-API-03 (P-0970, TRX-745): the A33 overview, each queue counted by its own store.
    adminOverview: {
      reader: readOnlyReader(adminDatabase),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
      queues: {
        badges: (actor) => badgeQueueCounts(adminDatabase, actor),
        reports: (actor) => reportQueueCounts(adminDatabase, actor),
        escalations: (actor) => escalationQueueCounts(adminDatabase, actor),
      },
      approvalsWaiting: (adminId) => adminAccess.approvals.count(adminId, 'waiting'),
    },
    // MOD-17-API-05 (P-0656, TRX-437): the security incidents register.
    networkIncidents: postgresIncidents(adminDatabase),
    networkIpRules: createIpRuleReads(adminDatabase),
    networkDetections: createDetectionStore(adminDatabase),
    networkTraffic: createTrafficStore(adminDatabase),
    // MOD-17-API-06 (P-1120): the WAF page; the PLACEHOLDER reader until MOD-17-OPS-01's token.
    networkWaf: createWafReads({
      store: createWafStore(adminDatabase),
      cache: redisWafStatusCache(redis, redisCommandTimeout),
      reader: wafReaderFromProcess(env.APP_ENV),
      logger,
    }),
    // GAP-MOD17-02 (P-1474): the edge traffic; the PLACEHOLDER reader until MOD-17-OPS-01's token.
    // Paths map to this app's own routes, read when the first request comes (the app is built by
    // then).
    networkEdge: {
      reads: createEdgeTrafficReads({
        reader: edgeTrafficReaderFromProcess(env.APP_ENV),
        routePaths: () =>
          app.routes.filter((route) => route.method !== 'ALL').map((route) => route.path),
        logger,
      }),
      maxRangeDays: () => createTrafficStore(adminDatabase).maxRangeDays(),
    },
    networkLive,
    safetyReports: {
      reports: safetyReports,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    // MOD-12-API-09 (TRX-369): A18 Groups for staff, written by the admin API itself.
    adminGroups: {
      groups: createGroupsAdmin({
        store: postgresGroupsAdminStore(adminDatabase, listSetting['groups.admin_page_size']),
        publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
        logger,
        // Rule 1 is member-facing (P-0833): the frames wait while groups.enabled is off.
        flags: platformConfig.flags,
      }),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    safetyDesk: {
      escalations: safetyDesk,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    },
    adminEvents: {
      events: postgresAdminEventsStore(adminDatabase, listSetting['meetup.admin_page_size']),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
      cancelled: (meetupId) => meetupEvents.meetupUpdated(null, meetupId, 'cancelled'),
    },
    research,
    // MOD-18-API-05 (P-0955): A34 saved reports and schedules on the admin pool.
    analyticsReports: postgresAnalyticsReports(adminDatabase),
    analyticsScopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
    badgeReview: {
      review: badgeReview,
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
      adminChecks: adminAccess.ports,
    },
    memberIdentity: {
      reset: memberRecovery,
      // MOD-03-API-09: the billing web app's cookie session; writes only from allowed origins.
      web: { appEnv: env.APP_ENV, allowedOrigins: env.CORS_ALLOWED_ORIGINS },
      ...(sessionTokens
        ? {
            tokens: sessionTokens,
            signOut: createSignOut({ database, tokens: sessionTokens, logger }),
          }
        : {}),
      // PUT /v1/me/password (MOD-03-API-08, GAP-MOD03-76): re-auth's check, the E5 policy.
      ...(sessionTokens && memberSignIn
        ? {
            passwordChange: createPasswordChange({
              database,
              checkCurrent: (memberId, password) => memberSignIn.checkPassword(memberId, password),
              newPassword: credentialCore.newPassword,
              tokens: sessionTokens,
              logger,
            }),
          }
        : {}),
      // MOD-03-API-08: the member's own account and the read-only entitlements (ruling R2).
      repository: createAccountRepository(database),
      entitlements: memberEntitlements,
      // P-1030 (TRX-806): Show active status off removes the live key at once; on restores it.
      activeStatusSaved: async (memberId, shown) => {
        try {
          await presence.activeStatusSaved(memberId, shown);
        } catch (error) {
          logger.warn('live presence not updated after a settings change', {
            error: errorLabel(error),
          });
        }
      },
      ...(memberSignIn ? { signIn: memberSignIn } : {}),
    },
    memberSignup,
    ...(memberOAuth ? { memberOAuth } : {}),
    memberOnboarding,
    memberSetup,
    // MOD-16-API-02 (P-0592): the consent history and the genotype and faith switches; a switch's
    // row records the Privacy Policy version MOD-03's legal read serves (GAP-MOD16-25).
    memberConsents: createMemberConsents({
      store: postgresMemberConsentStore(database),
      privacyVersion: privacyVersionFrom((kind, locale) => memberSetup.readLegal(kind, locale)),
    }),
    // MOD-16-API-04 (P-0624): account deletion and Keep on the token service's re-auth window and
    // deny list; after a change the account signal clears the entitlement cache and tells the
    // member's sockets the new status (P-0801, GAP-MOD16-33).
    ...(sessionTokens
      ? {
          memberDeletion: createMemberDeletion({
            store: postgresMemberDeletionStore(database, (tx, input) =>
              sessionTokens.revoke(tx, input),
            ),
            sessions: sessionTokens,
            logger,
            statusChanged: (memberId, status) => accountSignal.changed(memberId, status),
          }),
        }
      : {}),
    // MOD-16-API-03 (P-0627): the data export; its links are signed in the `exports` bucket for
    // at most `storage.download_url_seconds` (ruling Q1; P-0993); without storage the link answers
    // 503.
    // P-0802 (GAP-MOD16-63): the member's own privacy requests (migration 0233's definer).
    memberPrivacyRequests: postgresMemberPrivacyRequests(database),
    memberExports: createMemberExports({
      store: postgresMemberExportStore(database),
      sign: exportsStorage
        ? (key, seconds) =>
            exportsStorage.presignDownload(
              { bucket: 'exports', key },
              { expiresInSeconds: seconds },
            )
        : null,
      linkSeconds: storageSettings.linkSeconds,
    }),
    // MOD-06-API-02: B0 and B7.
    memberBadge: postgresBadgeStore(database, pendingReplay),
    // MOD-06-API-05: submit, status and fix; payment is the sandbox fake outside production and
    // 503 in production until MOD-10.
    memberBadgeSubmission: postgresSubmissionStore(
      database,
      badgePaymentFor(env.APP_ENV),
      pendingReplay,
    ),
    // MOD-06-API-06: PM4; after a withdrawal, the entitlement cache goes and the sockets hear it.
    memberVerification: postgresVerificationStore(database),
    // MOD-10-API-05a: BL1 and BL2; sandbox rows never show in production (GAP-MOD10-35). Receipt
    // links are signed in R2_BUCKET_INVOICES; without it a rendered receipt answers 503.
    // MOD-10-API-10a: A19, A21–A23 reads on the admin login.
    adminBilling: createAdminBillingStore(adminDatabase),
    // MOD-10-API-10b: the A19 writes (replay, resync, Mark explained).
    adminBillingWrites: createAdminBillingWrites(adminDatabase),
    // P-0876 (TRX-651): A23 payouts, on the admin login.
    payouts: createPayouts(adminDatabase),
    // MOD-18-API-07 (P-0980, TRX-755): the A34 installs CSV import.
    installsImport: createInstallsImport(adminDatabase),
    memberBilling: createMemberBillingStore(database, {
      environments: env.APP_ENV === 'production' ? ['production'] : ['production', 'sandbox'],
    }),
    ...(invoiceStorage ? { invoiceStorage } : {}),
    verificationWithdrawn: (memberId) => entitlementSignal.changed(memberId),
    // MOD-08-API-03 (TRX-247): intro open and message (one service, shared with the chat socket).
    memberIntros,
    // MOD-08-API-05 (TRX-255): the chat list and search, mounted; attachments signed (P-0809),
    // shown photos signed (P-0825).
    memberGroups: groupsReads,
    memberGroupsMembership: createGroupsMembership({
      writer: postgresGroupsMembershipWriter(database),
      flags: platformConfig.flags,
    }),
    memberGroupsInvites: createGroupsInvites({
      store: postgresGroupsInvitesStore(database),
      flags: platformConfig.flags,
      codecs: groupsInvitesCodecs(),
    }),
    // MOD-12-API-08 (TRX-365): the owner and admin controls through 0175's definers.
    memberGroupsManage: groupsManage,
    // MOD-12-API-06 (TRX-345): group messages through 0158's definers.
    memberGroupsMessages: createGroupsMessages({
      store: postgresGroupsMessagesStore(database),
      flags: platformConfig.flags,
      entitlements: memberEntitlements,
      abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
      limit: (policy, memberId) => checkRateLimit(rateLimits, policy, memberId, logger),
      publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
      codec: groupMessagesCodec(),
      logger,
    }),
    memberGroupsCreate: createGroupsCreate({
      writer: postgresGroupsWriter(database),
      reads: groupsReads,
      flags: platformConfig.flags,
      entitlements: memberEntitlements,
      abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
    }),
    memberChat: createChatReads({
      reader: postgresChatReader(database),
      signer: chatSigner,
      entitlements: createEntitlementResolver({
        source: postgresEntitlementSource(database),
        cache: redisEntitlementCache(redis, redisCommandTimeout),
      }),
      codecs: chatCodecs(),
      pageSizes: {
        chat: listSetting['chat.page_size'],
        thread: listSetting['chat.thread_page_size'],
      },
    }),
    memberConversationActions,
    memberSend,
    // MOD-13-API-02 (TRX-334): EV2's venue search.
    memberVenues: createVenuesSearch({
      reader: postgresVenuesReader(database),
      codecs: venuesCodecs(),
      pageSize: listSetting['meetup.venues_page_size'],
    }),
    // MOD-13-API-06 (TRX-362): LG5, by token hash through 0142's definers.
    publicSharePage: createSharePage({ store: postgresShareStore(database) }),
    // MOD-13-API-05 (TRX-353): trusted contacts through migration 0165's definers.
    memberTrustedContacts: createTrustedContacts({
      store: postgresTrustedContactsStore(database),
      smsGate,
      // P-1283: the consent record carries the Privacy Policy version served (GAP-MOD16-25).
      privacyVersion: privacyVersionFrom((kind, locale) => memberSetup.readLegal(kind, locale)),
      updated: meetupEvents.trustedContactUpdated,
    }),
    // MOD-13-API-03 (TRX-340): meet-ups through migration 0154's definers.
    memberMeetups: createMeetups({
      store: postgresMeetupsStore(database),
      // MOD-13-API-09: a new escalation reaches the desk (notice, `escalation.created`).
      escalationRaised: (id) => safetyDesk.announceRaised(id),
      // P-1288 (GAP-MOD13-16, GAP-MOD12-42): a group event's card frames after the commit.
      groupCards: {
        posted: (actorId, groupId, messageId) =>
          groupSystemMessages.announcePosted(actorId, groupId, messageId),
        unpinned: (actorId, groupId) => groupsManage.announceUpdated(actorId, groupId),
      },
      updated: meetupEvents.meetupUpdated,
      entitlements: createEntitlementResolver({
        source: postgresEntitlementSource(database),
        cache: redisEntitlementCache(redis, redisCommandTimeout),
      }),
    }),
    // MOD-08-API-08 (TRX-264): Direct Specs and DM requests through migration 0089's functions.
    memberDirectSpecs: createDirectSpecs({
      store: postgresDirectSpecStore(database),
      entitlements: createEntitlementResolver({
        source: postgresEntitlementSource(database),
        cache: redisEntitlementCache(redis, redisCommandTimeout),
      }),
      abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
      signer: chatSigner,
      codec: requestsCodec(),
      pageSize: listSetting['dm_request.page_size'],
      publish: (userId, frame) => gateway.publishToUser(userId, frame as never),
      logger,
    }),
    // MOD-08-API-09 (TRX-266): unmatch through migration 0091's one close path.
    memberCloser: conversationCloser,
    // MOD-09-API-03 (TRX-277): blocks through migration 0099 and the close path above.
    // MOD-09-API-04 (TRX-278): reports, their evidence (0100), case, money signal and also_block.
    memberReports: createReports({
      store: postgresReportStore(database, {
        undoSeconds: () => platformConfig.remoteConfig.getOr('block.undo_seconds', 6),
      }),
      abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
      announce: conversationCloser.announceClosed,
      logger,
      // P-1008 (TRX-784): at most the contract's 5.
      screenshotsMax: async () =>
        wholeWithin(
          await platformConfig.remoteConfig.getOr(
            'reports.screenshots_max',
            REPORT_SCREENSHOTS_SETTING.fallback,
          ),
          REPORT_SCREENSHOTS_SETTING,
        ),
    }),
    memberBlocks: createBlockService({
      store: postgresBlockStore(database),
      announce: conversationCloser.announceClosed,
      meetupCancelled: (actorId, meetupId) =>
        meetupEvents.meetupUpdated(actorId, meetupId, 'cancelled'),
      config: {
        undoSeconds: () => platformConfig.remoteConfig.getOr('block.undo_seconds', 6),
        rematchHours: () => platformConfig.remoteConfig.getOr('block.rematch_hours', 48),
      },
      ...(variantSigner ? { signer: variantSigner } : {}),
      codec: blockedListCodec(),
      logger,
    }),
    // MOD-07-API-07: D2 status; the note passes the abuse rules for status_note.
    statusSaved: async (memberId, chosen) => {
      try {
        await presence.saved(memberId, chosen);
      } catch (error) {
        logger.warn('live presence not updated after a status change', {
          error: errorLabel(error),
        });
      }
    },
    // P-0882 (TRX-035): the tab badges on GET /v1/me; new likes exactly as GET /v1/likes/summary.
    memberUnread: postgresUnreadCounts(database, {
      newLikes: async (memberId) =>
        (await postgresLikesReader(database).summary(memberId)).new_likes,
    }),
    memberStatus: createMemberStatus({
      store: postgresStatusStore(database),
      entitlements: memberEntitlements,
      abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter }),
    }),
    // MOD-06-API-03: B1 and B2. No code sender is wired until MOD-11's template (GAP-MOD03-36,
    // P-0420), so both routes answer 503; the line-type lookup is a placeholder (GAP-MOD06-14).
    // MOD-06-API-04: B5. The AWS Face Liveness adapter waits for the owner's credentials; the
    // placeholder vendor refuses in production (GAP-MOD06-19).
    badgeLiveness: createLivenessStep({
      store: postgresLivenessStore(database),
      // P-1345 (TRX-1120): AWS once the face collection and the access key are set.
      vendor: rekognition
        ? awsLivenessVendor({
            client: createRekognitionClient(rekognition),
            passConfidence: async () =>
              passConfidenceOf(await platformConfig.remoteConfig.get(LIVENESS_PASS_CONFIDENCE_KEY)),
            // P-1362 (TRX-1137): IndexFaces' own timeout, inside AWS's 3-minute window.
            indexTimeoutMs: vendorTimeout('vendors.aws.index_faces_timeout_ms'),
          })
        : placeholderLivenessVendor(env.APP_ENV),
      // P-1362: a face neither deleted nor recorded is logged by session id only.
      logger,
      // P-1362: the passed session's FaceId, sealed for the worker; no field key, no pass.
      ...(fieldKeys
        ? {
            sealFace: (sessionId: string, faceId: string) =>
              createFieldCipher(fieldKeys).encrypt(
                LIVENESS_FACE_REF_COLUMN,
                sessionId,
                new TextEncoder().encode(faceId),
              ),
          }
        : {}),
      tracking: { ensureDraft, markStepDone, readApplicationView, mainPhotoAccepted },
    }),
    badgePhone: createPhoneStep({
      otp: credentialCore.otp,
      store: postgresPhoneStepStore(database),
      lookup: placeholderNumberLookup(env.APP_ENV),
      pending: redisPendingPhones(redis, redisCommandTimeout),
      tracking: { ensureDraft, markStepDone, readApplicationView },
      limit: (policy, subject) => checkRateLimit(rateLimits, policy, subject, logger),
      allowedCountries: smsAllowedCountries,
      // P-1298 (TRX-1072): the phone is verified; the pending key lapses with the code.
      onPendingDropError: (error) =>
        logger.warn('pending phone not removed after verification', {
          error: errorLabel(error),
        }),
    }),
    ...(memberPhone ? { memberPhone } : {}),
    ...(memberSignInMethods ? { memberSignInMethods } : {}),
    memberPrompts,
    memberHelp: postgresHelpStore(database),
    memberHelpPageSize: listSetting['help.page_size'],
    // P-1202 (GAP-MOD14-61): the staff inbox's events on the admin stream, after each commit.
    memberSupport: withSupportStreamEvents(
      postgresSupportStore(database),
      supportEvents,
      postgresSupportEventTicket(adminDatabase),
      logger,
    ),
    adminSupport: {
      store: postgresAdminSupportStore(adminDatabase, {
        events: supportEvents,
        announcer: createSupportReplyAnnouncer({
          outbox: notifications.outbox,
          publish: (memberId, frame) =>
            withTimeout(
              gateway.publishToUser(memberId, frame as never),
              redisCommandTimeout,
              'publish',
            ),
          logger,
        }),
        // P-0552 (GAP-MOD14-24 closed): an escalation opens or reuses the ticket's A14 case.
        escalation: supportTicketCases,
      }),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
      pageSize: listSetting['support.admin_page_size'],
    },
    // MOD-14-API-04 (P-0572): help centre, support macros and feedback for staff.
    adminHelp: {
      help: postgresAdminHelpStore(adminDatabase),
      macros: postgresSupportMacroStore(adminDatabase),
      feedback: postgresFeedbackStore(adminDatabase),
      scopesOf: (adminId, permission) => adminScopes(adminDatabase, adminId, permission),
      pageSize: listSetting['help.admin_page_size'],
    },
    // MOD-09-API-02b (TRX-281): the client abuse-rule pack.
    memberRulePack: postgresRulePackSource(database),
    // MOD-05-API-04: needs member-identity's session tokens (revoke); off when member tokens are.
    ...(sessionTokens
      ? {
          memberActions: createMemberActions({
            store: postgresMemberActionStore({ database: adminDatabase, sessions: sessionTokens }),
            scope: postgresMemberScope(adminDatabase),
            sessions: sessionTokens,
            signal: accountSignal,
            billing: memberAdminBilling,
            logger,
          }),
        }
      : {}),
    ...(memberSanctions ? { memberSanctions } : {}),
    // P-0695 (GAP-MOD05-19): what the A11 dialogs offer for one member.
    memberSanctionOptions: postgresSanctionOptions({
      database: adminDatabase,
      scope: postgresMemberScope(adminDatabase),
      durations: () => platformConfig.remoteConfig.getOr('safety.sanction_durations', {}),
    }),
    ...(sessionTokens ? { memberBans: { scope: postgresMemberScope(adminDatabase) } } : {}),
    memberStanding: {
      standing: createStandingService({
        store: postgresStandingStore(database),
        // MOD-16-API-01b (GAP-MOD16-22): the re-accept block, from the member set-up module.
        legal: { pendingFor: (memberId) => memberSetup.legalPending({ memberId }) },
        logger,
      }),
      appeals: createAppealService({ store: postgresStandingStore(database) }),
    },
    // MOD-09-API-05 (P-0502): the member's ID for an age check, through submit_age_check().
    memberAgeCheck: postgresAgeCheckSubmitter(database),
    memberAnnouncements: createMemberAnnouncements(database),
    memberPushTokens: createMemberPushTokens(database),
    memberNotificationOpens: createMemberNotificationOpens(database),
    memberPreferences: createMemberPreferences(database),
    emailUnsubscribe: createEmailUnsubscribe(database),
    publicSiteUrl: env.PUBLIC_SITE_URL,
    memberPlanChoices: createMemberPlanChoices({
      store: postgresMemberPlanChoicesStore(database, {
        // GAP-MOD10-35 (TRX-298): a production lapse only in production; testers see sandbox too.
        environments: env.APP_ENV === 'production' ? ['production'] : ['production', 'sandbox'],
      }),
      deckChanged,
    }),
    // P-1415 (TRX-1190): the actor's photo is signed as the chat thread signs the other member's.
    memberActivity: createMemberActivity(database, (userId, mediaId) =>
      signChatPhoto(chatSigner, userId, mediaId),
    ),
    // D16 read-all: as the worker after an inbox row (TRX-151 (3)), the cached count first.
    inboxChanged: async (memberId) => {
      try {
        await withTimeout(redis.del(`badge:${memberId}`), redisCommandTimeout, 'badge clear');
        await withTimeout(
          gateway.publishToUser(memberId, { type: INBOX_CHANGED_EVENT, data: {} }),
          redisCommandTimeout,
          'publish',
        );
      } catch (error) {
        logger.warn('activity read-all: inbox signal failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    },
    analyticsEvents: analytics.ingest,
    // MOD-08-API-11: calls stay off behind `calls.enabled`; no call service until MOD-08-API-D1.
    memberCalls: { flags: platformConfig.flags },
    discoveryReactions: discovery.reactions,
    // MOD-07-API-05: the hide list (H5).
    discoveryHideList: createHideList(postgresHiddenProfiles(database), {
      codec: createCursorCodec({ ...HIDDEN_LIST, kind: 'timestamp' }),
      signer: cardPhotoSigner,
    }),
    // MOD-07-API-06: the likes summary and filter.
    discoveryLikesSettings: createLikesSettings({
      reader: postgresLikesReader(database),
      entitlements: memberEntitlements,
    }),
    // P-0618: the spec profile, the likes list and the match views.
    discoveryDeck,
    discoverySpecProfiles,
    discoveryLikes,
    discoveryMatchViews,
    adminAccess: {
      readMe: adminAccess.readMe,
      ...(adminAccess.signIn ? { signIn: adminAccess.signIn } : {}),
      approvals: adminAccess.approvals,
      rbac: adminAccess.rbac,
      auditLog: adminAccess.auditLog,
      exports: adminAccess.exports,
      adminDirectory: adminAccess.adminDirectory,
      adminDevices: adminAccess.adminDevices,
      breakGlass: adminAccess.breakGlass,
    },
    legalDocuments: createLegalRepository(adminDatabase),
    // MOD-16-API-02 (P-0592): A36 Consents, consent state only.
    privacyConsents: createAdminConsentReads(adminDatabase),
    // MOD-16-API-04 (P-0624): A36 Deletions with the hold state.
    privacyDeletions: createAdminDeletionReads(adminDatabase),
    // MOD-16-API-05a (P-0702): A36 legal holds; never the subject's own data.
    privacyLegalHolds: createAdminLegalHoldReads(adminDatabase),
    // MOD-16-API-06 (P-0706): the consent receipts list.
    consentReceiptReads: createAdminConsentReceiptReads(adminDatabase),
    // MOD-16-API-05b (P-0703): the A36 register; completing an erase_account request ends the
    // member's sessions through the token service, as "Erase now" does.
    // P-0759 (TRX-536): privacy request evidence, in quarantine then `originals`; 503 without storage.
    privacyEvidence: createPrivacyEvidenceService({
      database: adminDatabase,
      config: platformConfig.remoteConfig,
      // P-1055: privacy evidence moves with the evidence token.
      ...(evidenceStorage ? { storage: evidenceStorage } : {}),
      appEnv: env.APP_ENV,
      logger,
    }),
    privacyRequests: createAdminPrivacyRequestStore(adminDatabase, {
      sessions: sessionTokens
        ? {
            deny: (ids) => sessionTokens.deny(ids),
            revoke: (tx, input) => sessionTokens.revoke(tx, input),
            logger,
          }
        : { deny: tokenServiceDown, revoke: tokenServiceDown },
    }),
    // P-1008 (TRX-784): at most the contract's 10.
    privacyEvidenceMax: async () =>
      wholeWithin(
        await platformConfig.remoteConfig.getOr(
          'privacy.evidence_max',
          PRIVACY_EVIDENCE_SETTING.fallback,
        ),
        PRIVACY_EVIDENCE_SETTING,
      ),
    // MOD-16-API-05c (P-0704): A36 Retention and Biometrics; counts and dates only.
    privacyRetention: createAdminRetentionReads(adminDatabase),
    // MOD-16-API-03 (P-0627): A36 Exports; never the storage key.
    privacyExports: createAdminExportStore(adminDatabase),
    notificationTemplates: {
      repository: createTemplateRepository(adminDatabase),
      // MOD-11-API-04b: preview and the e-mail test send, through the API's e-mail sender. Both
      // link bases are optional (GAP-MOD11-20): unset, a `{link}` part says so.
      preview: createTemplatePreview({
        database: adminDatabase,
        email: notifications.email,
        // P-1423 (TRX-1198): push and SMS test sends, to the admin's own destinations.
        sms: notifications.sms,
        push: createExpoPushSender({
          ...(env.EXPO_PUSH_ACCESS_TOKEN ? { accessToken: env.EXPO_PUSH_ACCESS_TOKEN } : {}),
        }),
        ...(fieldKeys
          ? {
              destinations: createTestDestinationStore({
                database: adminDatabase,
                cipher: createFieldCipher(fieldKeys),
              }),
            }
          : {}),
        links: { site: env.PUBLIC_SITE_URL, console: env.ADMIN_CONSOLE_ORIGIN },
        icuCheck: (value) => {
          const problem = icuProblem(value);
          return problem?.code === 'icu_syntax'
            ? { message: problem.message, line: problem.line, column: problem.column }
            : null;
        },
      }),
      // P-1423 (TRX-1198; GAP-MOD11-02): the admin's own push and SMS test destinations; an SMS
      // number kept only after its code, the code's hash in Redis behind P-1298's guard.
      ...(fieldKeys
        ? {
            testDestinations: {
              store: createTestDestinationStore({
                database: adminDatabase,
                cipher: createFieldCipher(fieldKeys),
              }),
              pending: redisPendingTestCodes(redis, redisCommandTimeout),
              sms: notifications.sms,
              hasher: argon2CodeHasher,
              codeText: adminTestCodeText(adminDatabase),
            },
          }
        : {}),
    },
    notificationBroadcasts: {
      repository: createBroadcastRepository(adminDatabase),
      // P-1008 (TRX-784, GAP-MOD11-33).
      estimateMaxAgeMinutes: async () =>
        wholeWithin(
          await platformConfig.remoteConfig.getOr(
            'notifications.broadcast_estimate_max_age_minutes',
            ESTIMATE_MAX_AGE_SETTING.fallback,
          ),
          ESTIMATE_MAX_AGE_SETTING,
        ),
    },
    waitlistAdmin: createWaitlistAdminStore(adminDatabase),
    notificationAnnouncements: { repository: createAnnouncementRepository(adminDatabase) },
    notificationLogs: createDeliveryLogs({ database: adminDatabase }),
    console: { repository: createConsoleRepository(adminDatabase) },
    // MOD-05-API-01: the PII reveal on the admin pool.
    memberAdmin: {
      reveals: createMemberReveals({ store: createRevealStore(adminDatabase) }),
      directory: createMemberDirectory(adminDatabase),
    },
    // MOD-05-API-03a: Member 360 and the row-level reveal on the admin pool.
    member360: {
      // GAP-MOD05-14 (P-0674): media renditions signed for the console, as the member side.
      reads: createMember360Store(adminDatabase, variantSigner ? { signer: variantSigner } : {}),
      rowReveals: createRowReveals({ store: createRowRevealStore(adminDatabase) }),
    },
    configAdmin: {
      repository: createConfigAdminRepository(adminDatabase),
      dropFlagCache: async () => {
        await redis.send('DEL', [FLAGS_CACHE_KEY]);
      },
    },
    platformAdmin: { repository: createPlatformAdminRepository(adminDatabase) },
    translations,
    adminRefunds: postgresRefundReads(adminDatabase),
    adminDisputes: postgresDisputeStore(adminDatabase),
    // MOD-10-API-01 (P-0506): the plans read; the max-age and the compare-row flags are read at
    // each request.
    plans: createPlans({
      store: postgresPlansStore(database),
      maxAgeSeconds: () => platformConfig.remoteConfig.get('plans.cache_max_age_seconds'),
      flagOn: (key) => platformConfig.flags.isOn(key, { platform: 'web' }),
    }),
    catalogues: {
      repository: createCatalogueRepository(adminDatabase),
      memberOptions: createMemberOptionsSource(database),
    },
    // MOD-07-API-08: Spotlight (member reads in the member's transaction; admin changes audited).
    spotlight: {
      member: createSpotlightMember(postgresSpotlightMember(database)),
      admin: postgresSpotlightAdmin(adminDatabase, variantSigner ? { signer: variantSigner } : {}),
      scopesOf: (adminId) => adminScopes(adminDatabase, adminId, SPOTLIGHT_PERMISSION),
    },
    // MOD-15-API-02: A28 pages, sections and blocks, as the admin API (never the member API, TRX-341).
    cms: {
      store: postgresCmsStore(adminDatabase),
      settings: postgresCmsSettingsStore(adminDatabase),
      // MOD-15-API-05 (P-0769): the media library, uploads to quarantine; 503 without storage.
      media: createCmsMediaService({
        database: adminDatabase,
        config: platformConfig.remoteConfig,
        ...(exportsStorage ? { storage: exportsStorage } : {}),
        logger,
      }),
      // P-1187 (TRX-961): a story share's photos copied within quarantine into the library.
      storyPhotos: createCmsStoryPhotoService({
        database: adminDatabase,
        ...(exportsStorage ? { storage: exportsStorage } : {}),
        logger,
      }),
      // MOD-15-API-06a (P-0854): journal categories and authors; rule 16's guarded link check.
      collections: postgresCmsCollectionsStore(adminDatabase),
      linkChecker: createLinkChecker(),
      // MOD-15-API-07 (P-0856): preview links (no secret: 503) and the publish runs list.
      publishing: postgresPublishingStore(adminDatabase),
      previewSecret: env.CMS_PREVIEW_SECRET,
      // P-1442 (TRX-1217): a link's url on the preview project; empty: no url.
      previewOrigin: env.CMS_PREVIEW_ORIGIN,
      // P-1426 (TRX-1201): A29's runs list says what the worker's site deployer is, from its
      // heartbeat (the deployer's settings live on the worker only).
      deployerConfigured: createSiteDeployerCheck(
        workerHeartbeatReader(redis, redisCommandTimeout),
      ),
    },
  },
});

// The dummy hash an unknown e-mail is checked against (admin and member sign-in), made before the
// server listens: otherwise the first unknown e-mail after each start also pays for making it, a
// timing difference rule 8 (MOD-01) forbids (P-0296).
await dummyPasswordHash();

// `fetch` passes the server on, so the WebSocket route can upgrade the request.
// The live settings' first read, then every 60 s; until it lands every key reads its default.
liveSettings.start();
const server = Bun.serve({
  port: env.API_PORT,
  // The server's own cap, behind the per-surface limits of bodyLimits() (MOD-00-API-05).
  maxRequestBodySize: MAX_BODY_BYTES,
  // P-1144: above the admin streams' heartbeat, which Bun's 10 s default cut (server-timeouts.ts).
  idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS,
  fetch: (request, bunServer) => app.fetch(request, bunServer),
  websocket: gateway.websocket,
});
logger.info('api listening', { url: `http://localhost:${server.port}`, docs: '/docs' });

const shutdown = async (signal: string) => {
  logger.info('shutting down', { signal });
  // Drain: admin streams end and sockets close with 1001 so clients reconnect to another
  // replica; an open stream would otherwise keep server.stop() waiting.
  adminStream.close();
  networkLive.close();
  await gateway.close();
  await server.stop();
  await stopPolicyReload().catch(() => {});
  // The last partial minute is written before the pool closes; queued Sentry data is sent.
  // A failed sign-in's alert rules run after its answer (P-0914): they finish before the pool
  // closes, or are logged as dropped.
  const dropped = (await adminAccess.signIn?.securityAlerts.drain(2_000)) ?? 0;
  if (dropped > 0) logger.warn('sign-in alert rules dropped at shutdown', { count: dropped });
  await metricsFlusher.stop().catch(() => {});
  await telemetry.flush(2_000).catch(() => false);
  redisSubscriber.close();
  realtimeSubscriber.close();
  redis.close();
  await Promise.all([database.close(), adminDatabase.close()]);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

import { mountStatusRoutes, type MemberStatusService, type Presence } from '../modules/discovery';
import {
  type BadgeStore,
  type SubmissionStore,
  type VerificationStore,
  mountBadgeRoutes,
  mountLivenessRoutes,
  mountPhoneStepRoutes,
  mountVerificationRoutes,
  type LivenessStep,
  type PhoneStep,
} from '../modules/verification';
import {
  mountGroupsAdminRoutes,
  mountGroupsCreateRoutes,
  mountGroupsManageRoutes,
  mountGroupsInvitesRoutes,
  mountGroupsMembershipRoutes,
  mountGroupsMessagesRoutes,
  mountGroupsReadRoutes,
  type GroupsAdmin,
  type GroupsCreate,
  type GroupsInvites,
  type GroupsManage,
  type GroupsMembership,
  type GroupsMessages,
  type GroupsReads,
} from '../modules/groups';
import {
  mountEscalationRoutes,
  mountAdminEventsRoutes,
  type AdminEvents,
  mountMeetupsRoutes,
  mountShareRoutes,
  type EscalationRoutesDeps,
  type Escalations,
  type SharePage,
  mountTrustedContactsRoutes,
  type TrustedContacts,
  mountVenuesRoutes,
  type Meetups,
  type VenuesSearch,
} from '../modules/meetups';
import { registerDocsOnlyMemberRoutes, registerDocsOnlyPublicRoutes } from './docs-only';
import {
  mountAdminBillingReadRoutes,
  mountMemberBillingRoutes,
  type AdminBillingStore,
  type AdminBillingWrites,
  type MemberBillingStore,
  mountPayoutsRoutes,
  type Payouts,
} from '../modules/billing';
import type { Bucket, ObjectStorage } from '../platform/storage';
import { SURFACES, WEBHOOKS_BASE_PATH, type SurfaceName } from '@1minitman/contracts';
import {
  mountAdminAccessRoutes,
  type AdminAccessRoutesDeps,
  type Scope,
} from '../modules/admin-access';
import {
  mountCatalogueAdminRoutes,
  mountMemberOptionRoutes,
  type CatalogueRepository,
  type MemberOptionsSource,
} from '../modules/catalogues';
import {
  mountCmsAdminRoutes,
  mountCmsCollectionAdminRoutes,
  mountCmsMediaAdminRoutes,
  mountCmsStoryPhotoAdminRoutes,
  mountCmsPublicContentRoutes,
  mountCmsPublishingAdminRoutes,
  mountCmsSettingsAdminRoutes,
  type CmsCollectionsStore,
  type CmsPublicContentDeps,
  type PublishingStore,
  type CmsMediaService,
  type CmsStoryPhotoService,
  type CmsSettingsStore,
  type CmsStore,
  type LinkChecker,
} from '../modules/cms';
import { mountEventRoutes, type EventIngest } from '../modules/analytics';
import {
  mountApplicationsAdminRoutes,
  mountCareerApplyRoutes,
  type ApplicationsStore,
  type ApplyStore,
} from '../modules/careers';
import {
  mountInvestorDocumentOpenRoute,
  mountInvestorGrantsAdminRoutes,
  type GrantsStore,
  type OpenStore,
} from '../modules/investor-grants';
import { mountStoryRoutes, type StoryStore } from '../modules/stories';
import { mountCallRoutes, type CallRoutesDeps } from '../modules/calls';
import {
  mountHideRoutes,
  mountDeckRoute,
  mountLikesListRoute,
  mountLikesRoutes,
  mountMatchViewRoute,
  mountReactionRoutes,
  mountSpecProfileRoute,
  type HideList,
  type Deck,
  type Likes,
  type LikesSettings,
  type MatchViews,
  type Reactions,
  type SpecProfiles,
} from '../modules/discovery';
import {
  mountMemberAdminRoutes,
  mountMemberDirectoryRoutes,
  type MemberDirectory,
  type MemberReveals,
} from '../modules/member-administration';
import {
  isContactShaped,
  mountMember360Routes,
  type Member360Reads,
  type RowReveals,
} from '../modules/member-administration';
import {
  mountAccountRoutes,
  mountMemberSetupRoutes,
  mountPublicLegalRoutes,
  mountOAuthRoutes,
  mountOnboardingRoutes,
  mountPhoneSignInRoutes,
  mountSignInMethodsRoutes,
  mountSignInRoutes,
  mountSignupRoutes,
  mountResetRoutes,
  mountTokenRoutes,
  type AccountRoutesDeps,
  type EmailSignup,
  type ResetRoutesDeps,
  type MemberSetup,
  type OAuthSignIn,
  type Onboarding,
  type PhoneSignIn,
  type SignInMethods,
  type SignInModule,
  type TokenRoutesDeps,
  type UnreadCounts,
  webSessionGuard,
} from '../modules/member-identity';
import {
  mountBroadcastAdminRoutes,
  mountLogAdminRoutes,
  mountAnnouncementAdminRoutes,
  mountAnnouncementMemberRoutes,
  mountPushTokenMemberRoutes,
  mountNotificationMemberRoutes,
  mountPreferenceMemberRoutes,
  mountEmailUnsubscribeRoutes,
  mountTemplateAdminRoutes,
  mountTestDestinationRoutes,
  type TestDestinationDeps,
  type DeliveryLogs,
  type Notifications,
  type BroadcastRepository,
  type TemplatePreview,
  type AnnouncementRepository,
  type MemberAnnouncements,
  type MemberPushTokens,
  type MemberNotificationOpens,
  type MemberPreferences,
  type EmailUnsubscribe,
  type MemberActivity,
  type TemplateRepository,
} from '../modules/notifications';
import { mountLegalAdminRoutes, type LegalRepository } from '../modules/legal-documents';
import { mountRedirectEventsRoutes, type RedirectCountStore } from '../modules/redirect-events';
import type { Logger } from '../platform/logger';
import {
  mountAdminConsentReceiptRoutes,
  mountAdminConsentRoutes,
  mountConsentReceiptRoutes,
  mountAdminDeletionRoutes,
  mountAdminLegalHoldRoutes,
  mountAdminPrivacyEvidenceRoutes,
  mountAdminPrivacyRequestRoutes,
  mountAdminRetentionRoutes,
  mountMemberConsentRoutes,
  mountMemberDeletionRoutes,
  type AdminConsentReads,
  type AdminConsentReceiptReads,
  type ConsentReceiptStore,
  type PrivacyEvidenceService,
  type AdminDeletionReads,
  type AdminLegalHoldReads,
  type AdminPrivacyRequestStore,
  type AdminRetentionReads,
  type MemberConsents,
  type MemberDeletion,
} from '../modules/privacy';
import {
  mountAdminExportRoutes,
  mountMemberExportRoutes,
  mountMemberPrivacyRequestRoutes,
  type MemberPrivacyRequests,
  type AdminExportStore,
  type MemberExports,
} from '../modules/privacy';
import {
  mountConfigAdminRoutes,
  mountConfigRoute,
  mountPlatformAdminRoutes,
  NEVER_READ_ONLY,
  READ_ONLY_EXEMPT_ROUTES,
  readOnlyGuard,
  unwiredConfigBootstrap,
  type ConfigAdminRepository,
  mountSiteConfigRoutes,
  unavailableSiteConfig,
  type ConfigBootstrapReader,
  type PlatformAdminRepository,
  type ReadOnlyGate,
  type SiteConfig,
} from '../modules/platform-config';
import {
  mountCatalogueRoute,
  mountTranslationAdminRoutes,
  unwiredTranslations,
  type Translations,
} from '../modules/translations';
import { mountPlanRoutes, unwiredPlans, type Plans } from '../modules/billing-plans';
import type { AdminGuards, MemberGuards } from '../platform/auth';
import type { DeriveContext } from '../platform/http/derive-responses';
import { createRouter, type Router } from '../platform/http/router';
import {
  mountModerationRoutes,
  type Moderation,
  type ModerationRoutesDeps,
} from '../modules/media-moderation';
import {
  mountAdminBillingRoutes,
  mountWebBillingRoutes,
  type DisputeStore,
  type RefundReads,
  type WebCheckout,
} from '../modules/billing';
import { mountCatalogueRoutes, type SafetyCatalogue } from '../modules/safety-catalogue';
import { mountSafetyCaseRoutes, type CaseExtras, type SafetyCases } from '../modules/safety-cases';
import { mountRuleRoutes, type SafetyRules } from '../modules/safety-rules';
import { mountRiskRoutes, type SafetyRisk } from '../modules/safety-risk';
import {
  mountAdminAnalyticsRoutes,
  mountInstallsRoutes,
  mountOverviewRoutes,
  type AdminAnalytics,
  type InstallsImport,
  type OverviewPorts,
} from '../modules/analytics-admin';
import { mountLadderRoutes } from '../modules/safety-ladder';
import { mountAppealRoutes, type SafetyAppeals } from '../modules/safety-appeals';
import { mountQueueCountRoutes } from '../modules/queue-counts';
import type { Database } from '@1minitman/db';
import { mountReportRoutes, type SafetyReports } from '../modules/safety-reports';
import { mountIncidentRoutes, type Incidents } from '../modules/network-incidents';
import {
  mountDetectionRoutes,
  mountIpRuleRoutes,
  type DetectionStore,
  type IpRuleReads,
} from '../modules/network-rules';
import { mountTrafficRoutes, type TrafficStore } from '../modules/network-traffic';
import { mountWafRoutes, type WafReads } from '../modules/network-waf';
import { mountEdgeTrafficRoutes, type EdgeTrafficRoutesDeps } from '../modules/network-edge';
import { mountNetworkStreamRoutes, type NetworkStream } from '../modules/network-live';
import { mountRulePackRoutes, type RulePackSource } from '../modules/safety';
import { mountTrialRoutes, type Trials } from '../modules/billing-trials';
import { mountResearchRoutes, type Research } from '../modules/research';
import { mountReportsRoutes, type AnalyticsReports } from '../modules/analytics-reports';
import type { IdempotencyStore } from '../platform/idempotency';
import { mountBlockRoutes, type BlockService } from '../modules/safety-blocks';
import { mountReportRoutes as mountMemberReportRoutes, type Reports } from '../modules/safety';
import {
  mountFormTokenRoute,
  unwiredFormTimings,
  type PublicFormDeps,
} from '../modules/public-forms';
import { mountUploadRoute, type UploadRouteDeps } from '../modules/web-uploads';
import { mountContactRoutes, type ContactDeps } from '../modules/contact';
import { mountNewsletterRoutes, type NewsletterStore } from '../modules/newsletter';
import {
  mountWaitlistAdminRoutes,
  mountWaitlistRoutes,
  type WaitlistAdminStore,
  type WaitlistStore,
} from '../modules/waitlist';
import {
  mountActionsRoutes,
  mountChatListRoutes,
  mountChatThreadRoutes,
  mountIntroRoutes,
  mountSendRoutes,
  mountDirectSpecRoutes,
  mountUnmatchRoutes,
  type DirectSpecs,
  type ConversationCloser,
  type ChatReads,
  type ConversationActions,
  type MessageSender,
  type IntroService,
} from '../modules/messaging';
import {
  mountBadgeAdminRoutes,
  type BadgeAdminRoutesDeps,
  type BadgeReview,
} from '../modules/verification';
import type { RateLimits } from '../platform/rate-limit';
import type { AdminStreamHub, WebSocketGateway } from '../platform/realtime';
import { emptyAdminSearch, mountAdminSearchRoute, type AdminSearch } from '../platform/search';
import { mountConsoleRoutes, type ConsoleRepository } from '../modules/console';
import { mountHelpRoutes, type HelpStore } from '../modules/help';
import { mountHelpAdminRoutes, type HelpAdminRoutesDeps } from '../modules/help-admin';
import {
  mountAdminSupportRoutes,
  mountSupportRoutes,
  type AdminSupportRoutesDeps,
  type SupportStore,
} from '../modules/support';
import {
  mountMemberActionRoutes,
  mountBanRoutes,
  mountSanctionRoutes,
  type MemberScope,
  mountStandingRoutes,
  type AppealService,
  type MemberActions,
  type SanctionOptions,
  type Sanctions,
  type StandingService,
} from '../modules/member-administration';
import { mountPromptRoutes, type Prompts } from '../modules/profile-prompts';
import {
  mountMediaRoutes,
  mountPreferencesRoutes,
  mountProfileRoutes,
  type MediaService,
  type PreferencesService,
  type ProfileService,
} from '../modules/member-profile';
import {
  mountMemberPlanChoicesRoutes,
  type MemberPlanChoices,
} from '../modules/member-plan-choices';
import {
  mountSpotlightAdminRoutes,
  mountSpotlightMemberRoutes,
  type SpotlightAdminStore,
  type SpotlightMemberService,
} from '../modules/spotlight';
import { mountAgeCheckSubmitRoutes, type AgeCheckSubmitter } from '../modules/safety-age-check';
import { mountWebhookRoutes, type WebhookIntake } from '../platform/webhooks';

/**
 * One router per API surface. A feature module adds its routes to the surface it serves:
 *
 *   member   /v1          member access token          (app, billing web app)
 *   public   /public/v1   no auth, rate limited        (website)
 *   admin    /admin/v1    staff session + permission   (admin console)
 *
 * Build order for every feature: API route here -> admin console -> website -> app.
 * Register module routers inside the matching function below.
 */
/** A scoped module left out: its routes answer 503 before any scope is read. */
const noScopes = (): Promise<Scope[]> => Promise.resolve([]);

/** What modules receive. It grows as modules are added (database, use cases, ...). */
export interface SurfaceDeps {
  /**
   * Policies from `rate_limit_policies` and the Redis limiter. Attach with
   * `rateLimit(deps.rateLimits, '<policy key>')`, or call `checkRateLimit()` from a handler.
   */
  rateLimits: RateLimits;
  /**
   * Route guards. Member routes use `auth.member.requireMember()` (and `requireRecentAuth()` for
   * M+); admin routes use `auth.admin.requireAdmin('<permission key>')`. Attach them per route:
   * sign-in routes on both surfaces stay open.
   */
  auth: { member: MemberGuards; admin: AdminGuards };
  /**
   * Store for `Idempotency-Key` replays. Attach `idempotent(deps.idempotency)` per write route,
   * after the auth guard: required on payments, badge submit, exports, every admin write and every
   * website form (TRX-012). Lists use `defineKeysetList()` (platform/pagination); versioned writes
   * use `requireIfMatch()` and `settleConditionalWrite()` (platform/concurrency).
   */
  idempotency: IdempotencyStore;
  /**
   * Realtime (MOD-00-API-07). `gateway.register()` adds a client-to-server WebSocket event;
   * `gateway.publishToUser()` / `gateway.publish(conversationChannel(id), ...)` announce a change
   * after its transaction commits (PostgreSQL first, then pub/sub, [TR §4.2]).
   * `adminStream.stream(c, currentAdmin(c))` serves `GET /admin/v1/stream` (MOD-01);
   * `adminStream.publishToAdmin()` / `publishToAll()` raise admin events.
   */
  realtime: { gateway: WebSocketGateway; adminStream: AdminStreamHub };
  /**
   * Vendor webhooks (MOD-00-API-08). The owning module calls `webhooks.register(vendor)` with its
   * route path, signature check, event parser and the event types it processes; the intake
   * verifies, stores once in `webhook_events`, acknowledges and enqueues [TR §12].
   */
  webhooks: WebhookIntake;
  /**
   * Notifications (MOD-11-API-01). A module sends only through
   * `notifications.outbox.enqueue(tx, { templateCode, recipient, params })`, with the transaction
   * that makes the change [TR §4.2]: one row per channel of the template, sent by the worker.
   * `notifications.email` and `notifications.sms` are the direct senders for one-time codes
   * (MOD-03) and nothing else.
   */
  notifications: Notifications;
  /**
   * MOD-02: `GET /v1/config`. Without it the route still exists (OpenAPI lists it) and answers
   * 503 `dependency_unavailable`.
   */
  configBootstrap?: ConfigBootstrapReader;
  /**
   * MOD-02 rule 12: read-only mode for every member write. Applied to the whole member surface
   * before any route, so a module's write routes are covered without doing anything. Without it
   * nothing is paused.
   */
  readOnlyGate?: ReadOnlyGate;
  /**
   * MOD-02-API-03: the website's config, `GET /public/v1/config`. A website form route attaches
   * `websiteFormGuard(deps.siteConfig, '<form>')` (platform-config) so it pauses with 503
   * `maintenance` during website maintenance, unless the form is exempt (rule 13, OD-32).
   */
  siteConfig?: SiteConfig;
  /**
   * MOD-14-API-05 (P-0554, TRX-339): what the public form pipeline needs besides `siteConfig`,
   * `rateLimits` and `idempotency`. A website form route attaches
   * `...publicFormPipeline({ ...deps.publicForms, siteConfig, rateLimits, idempotency }, '<form>', …)`.
   * Absent (tests of other surfaces, the document emitter): the token route answers 503.
   */
  publicForms?: Pick<PublicFormDeps, 'tokens' | 'timings' | 'allowedOrigins'>;
  /**
   * P-0560 (TRX-386): the member e-mail unsubscribe, `POST /public/v1/email/unsubscribe` and
   * `/status`. Absent (tests of other surfaces, the document emitter): both answer 503.
   */
  emailUnsubscribe?: EmailUnsubscribe;
  /** P-0612: `PUBLIC_SITE_URL`, where the unsubscribe link's GET sends a person. */
  publicSiteUrl?: string;
  /** MOD-14-API-06 (P-0562, TRX-347): website uploads. Absent: the route answers 503. */
  webUploads?: Omit<UploadRouteDeps, 'forms'>;
  /**
   * MOD-14-API-07 (P-0565, TRX-350): website contact submissions and safety reports. Absent: both
   * routes answer 503 after the pipeline.
   */
  contact?: ContactDeps;
  /** MOD-11-API-07 (P-0559, TRX-344): the website newsletter. Absent: its routes answer 503. */
  newsletter?: NewsletterStore;
  /** MOD-15-API-08 (P-0620, TRX-427): the website waitlist. Absent: its routes answer 503. */
  waitlist?: WaitlistStore;
  /** MOD-16-API-06 (P-0706, TRX-484): W03's consent receipts. Absent: the route answers 503. */
  consentReceipts?: ConsentReceiptStore;
  /** MOD-15-API-10 (P-0852, TRX-639): the edge's redirect counts. Absent or no secret: 503. */
  redirectEvents?: { secret: string; store: RedirectCountStore; logger?: Logger };
  /**
   * MOD-15-API-07 (P-0856, TRX-630): the build's content export (build token) and a preview
   * link's draft (signed token), through migration 0253's definers. Absent or no token: 503.
   */
  publicContent?: CmsPublicContentDeps;
  // Absent in tests of other surfaces and in the document emitter: the route answers 503.
  /** MOD-01: what the admin-access routes read (`GET /admin/v1/me`). */
  adminAccess: {
    readMe: AdminAccessRoutesDeps['readMe'];
    signIn?: AdminAccessRoutesDeps['signIn'];
    approvals?: AdminAccessRoutesDeps['approvals'];
    rbac?: AdminAccessRoutesDeps['rbac'];
    auditLog?: AdminAccessRoutesDeps['auditLog'];
    exports?: AdminAccessRoutesDeps['exports'];
    adminDirectory?: AdminAccessRoutesDeps['adminDirectory'];
    adminDevices?: AdminAccessRoutesDeps['adminDevices'];
    breakGlass?: AdminAccessRoutesDeps['breakGlass'];
  };
  /**
   * MOD-00 stage B: global search over the providers modules register (`GET /admin/v1/search`).
   * Left out, the route answers no groups.
   */
  adminSearch?: AdminSearch;
  /**
   * MOD-04-API-05: A13 media and prompt moderation. Left out, the routes exist and answer 503;
   * `scopesOf` reads an admin's scopes for a permission (`adminScopes`).
   */
  mediaModeration?: {
    moderation: Moderation;
    scopesOf: ModerationRoutesDeps['scopesOf'];
  };
  /**
   * MOD-09-API-06: A14 cases. Left out, the routes exist and answer 503; `scopesOf` reads an
   * admin's scopes for a permission (`adminScopes`).
   */
  safetyCases?: {
    cases: SafetyCases;
    scopesOf: ModerationRoutesDeps['scopesOf'];
    /** MOD-09-API-06b (P-0490): watch, QA and the age check. Left out, those routes answer 503. */
    caseExtras?: CaseExtras;
  };
  /** MOD-09-API-09: A17 abuse rules. Left out, the routes answer 503. */
  safetyRules?: SafetyRules;
  /** MOD-09-API-09c: A17 reason codes and A14 safety macros. Left out, the routes answer 503. */
  safetyCatalogue?: SafetyCatalogue;
  /**
   * MOD-09-API-09b (P-0499): the A17 risk views and device bans. Left out, the reads answer 503;
   * device ban and unban use `adminAccess.approvals`. `scopesOf` reads an admin's scopes.
   */
  safetyRisk?: {
    risk: SafetyRisk;
    scopesOf: ModerationRoutesDeps['scopesOf'];
  };
  /**
   * MOD-18-API-04b (P-0607): the A34 analytics tabs. Left out, the routes answer 503. `scopesOf`
   * reads an admin's scopes for `analytics.read`.
   */
  adminAnalytics?: {
    analytics: AdminAnalytics;
    scopesOf: ModerationRoutesDeps['scopesOf'];
  };
  /** MOD-18-API-03 (P-0970): the A33 overview. Left out, the route exists and answers 503. */
  adminOverview?: OverviewPorts;
  /**
   * MOD-09-API-07 (P-0491): A14 reports and their frozen evidence. Left out, the routes exist and
   * answer 503; `scopesOf` reads an admin's scopes for a permission (`adminScopes`).
   */
  safetyReports?: {
    reports: SafetyReports;
    scopesOf: ModerationRoutesDeps['scopesOf'];
  };
  /** MOD-17-API-05 (P-0656): the security incidents register. Left out, the routes answer 503. */
  networkIncidents?: Incidents;
  /** MOD-17-API-04 (P-0773): IP allow and deny rules. Left out, the routes answer 503. */
  networkIpRules?: IpRuleReads;
  /** MOD-17-API-04 (P-0781): detections and responses. Left out, the routes answer 503. */
  networkDetections?: DetectionStore;
  /** MOD-17-API-03a (P-0844): the network reads. Left out, the routes answer 503. */
  networkTraffic?: TrafficStore;
  /** MOD-17-API-06 (P-1120): the WAF page. Left out, the route answers 503. */
  networkWaf?: WafReads;
  /** GAP-MOD17-02 (P-1474): Cloudflare's edge traffic, read live. Left out, the route answers 503. */
  networkEdge?: NonNullable<EdgeTrafficRoutesDeps['edge']>;
  /** MOD-17-API-03b (P-0845): the Live stream. Left out, the route answers 503. */
  networkLive?: NetworkStream;
  /**
   * MOD-12-API-09: A18 Groups for staff. Left out, the routes exist and answer 503; `scopesOf`
   * reads an admin's scopes for a permission (`adminScopes`).
   */
  adminGroups?: {
    groups: GroupsAdmin;
    scopesOf: ModerationRoutesDeps['scopesOf'];
  };
  /**
   * MOD-13-API-09: A15, the safety desk. Left out, the routes exist and answer 503; `scopesOf`
   * reads an admin's scopes for a permission (`adminScopes`).
   */
  safetyDesk?: {
    escalations: Escalations;
    scopesOf: EscalationRoutesDeps['scopesOf'];
  };
  /**
   * MOD-13-API-10a (P-0849): A18 group events and venues. Left out, the routes exist and answer
   * 503.
   */
  adminEvents?: {
    events: AdminEvents;
    scopesOf: EscalationRoutesDeps['scopesOf'];
    /** P-1365: `meetup.updated` after an admin cancel. */
    cancelled?: (meetupId: string) => Promise<void>;
  };
  /** MOD-18-API-06 (P-0954): A35 research. Left out, the routes exist and answer 503. */
  research?: Research;
  /** MOD-18-API-05 (P-0955): A34 saved reports and schedules. Left out, they answer 503. */
  analyticsReports?: AnalyticsReports;
  /** P-0965: the admin's scopes for the A34 export (`adminScopes`). */
  analyticsScopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /**
   * MOD-06-API-07: A12, the Black Badge review. Left out, the routes exist and answer 503;
   * `adminChecks` (the admin pipeline's ports) decides whether "Also ban" may be asked.
   */
  badgeReview?: {
    review: BadgeReview;
    scopesOf: NonNullable<BadgeAdminRoutesDeps['scopesOf']>;
    adminChecks?: BadgeAdminRoutesDeps['adminChecks'];
  };
  /**
   * MOD-09-API-08: the sanctions ladder (read, and change under approval). Left out, the routes
   * answer 503.
   */
  safetyLadder?: { database: Database };
  /** MOD-09-API-08: A16 appeals. Left out, the routes answer 503. */
  safetyAppeals?: {
    appeals: SafetyAppeals;
    scopesOf: ModerationRoutesDeps['scopesOf'];
  };
  /**
   * MOD-00-ADM-03 (P-0893): A04's queue counts. Left out, the route exists and answers 503;
   * `scopesOf` reads an admin's scopes for a permission (`adminScopes`).
   */
  queueCounts?: {
    database: Database;
    scopesOf: ModerationRoutesDeps['scopesOf'];
    appealSlaHours: () => Promise<number>;
  };
  /**
   * MOD-00 stage B: the shell's notifications and saved views (GAP-MOD00-07). Left out, those
   * routes answer 503.
   */
  console?: { repository?: ConsoleRepository };
  /**
   * MOD-02-API-08: the A25 catalogue API (`/admin/v1/i18n`) and the published catalogue
   * (`GET /v1/i18n/{locale}`, `GET /public/v1/i18n/{locale}`). Left out, each answers 503.
   */
  translations?: Translations;
  /**
   * MOD-10-API-01 (P-0506): the plans read (`GET /v1/plans`, `GET /public/v1/plans`). Left out,
   * each answers 503.
   */
  plans?: Plans;
  /**
   * MOD-02-API-05: `/admin/v1/config/*` on the admin login. Absent, the routes are listed and
   * refuse with 503. `dropFlagCache` clears `cfg:flags` after a kill.
   */
  configAdmin?: { repository?: ConfigAdminRepository; dropFlagCache?: () => Promise<void> };
  /** MOD-16-API-01: A30 legal documents; absent, the routes answer 503. */
  legalDocuments?: LegalRepository;
  /** MOD-16-API-02: A36 Consents (`GET /admin/v1/privacy/consents`); absent, it answers 503. */
  privacyConsents?: AdminConsentReads;
  /**
   * MOD-16-API-04: A36 Deletions (`GET /admin/v1/privacy/deletions`); absent, it answers 503.
   * "Erase now" files its request with `adminAccess.approvals`.
   */
  privacyDeletions?: AdminDeletionReads;
  privacyLegalHolds?: AdminLegalHoldReads;
  privacyRequests?: AdminPrivacyRequestStore;
  /** `privacy.evidence_max` (P-1008). */
  privacyEvidenceMax?: () => Promise<number>;
  /** MOD-16-API-06 (P-0706): the consent receipts list; absent, it answers 503. */
  consentReceiptReads?: AdminConsentReceiptReads;
  /** P-0759: privacy request evidence; absent, its routes answer 503. */
  privacyEvidence?: PrivacyEvidenceService;
  privacyRetention?: AdminRetentionReads;
  /** MOD-16-API-03: A36 Exports (`/admin/v1/privacy/exports`, …); absent, they answer 503. */
  privacyExports?: AdminExportStore;
  /** MOD-11 admin templates; absent, the routes answer 503. */
  notificationTemplates?: {
    repository?: TemplateRepository;
    preview?: TemplatePreview;
    /** P-1423 (TRX-1198): the admin's own push and SMS test destinations. */
    testDestinations?: Omit<TestDestinationDeps, 'guards' | 'idempotency' | 'rateLimits'>;
  };
  /** MOD-11-API-06: the A26 logs and e-mail suppressions; absent, the routes answer 503. */
  notificationLogs?: DeliveryLogs;
  notificationBroadcasts?: {
    repository?: BroadcastRepository;
    /** `notifications.broadcast_estimate_max_age_minutes` (P-1008). */
    estimateMaxAgeMinutes?: () => Promise<number>;
  };
  notificationAnnouncements?: { repository?: AnnouncementRepository };
  /** MOD-02-API-06: rate limits, markets, vendors, webhook health and jobs. Absent, 503. */
  platformAdmin?: { repository?: PlatformAdminRepository };
  /**
   * MOD-02-API-07: the catalogues. `repository` on the admin login serves
   * `/admin/v1/catalogues/*`; `memberOptions` on the member login serves `GET /v1/options/{type}`.
   * Absent, the routes are listed and refuse with 503.
   */
  catalogues?: { repository?: CatalogueRepository; memberOptions?: MemberOptionsSource };
  /** MOD-10-API-08a: admin refunds. Absent, the reads answer 503 (the request needs approvals). */
  adminRefunds?: RefundReads;
  /** MOD-10-API-08b (P-0520): disputes. */
  adminDisputes?: DisputeStore;
  /**
   * MOD-07-API-08: Spotlight. `member` on the member login serves `GET /v1/spotlight` and
   * `PUT /v1/me/spotlight`; `admin` and `scopesOf` on the admin login serve `/admin/v1/spotlight*`.
   */
  spotlight?: {
    member?: SpotlightMemberService;
    admin?: SpotlightAdminStore;
    scopesOf?: (adminId: string) => Promise<Scope[]>;
  };
  /** MOD-15-API-02: the A28 pages, sections and blocks store. */
  cms?: {
    store?: CmsStore;
    settings?: CmsSettingsStore;
    media?: CmsMediaService;
    /** P-1187 (TRX-961): a story share's photos promoted into its story. */
    storyPhotos?: CmsStoryPhotoService;
    /** MOD-15-API-06a (P-0854): journal categories and authors, and rule 16's link check. */
    collections?: CmsCollectionsStore;
    linkChecker?: LinkChecker;
    /** MOD-15-API-07 (P-0856): preview links and the publish runs list. */
    publishing?: PublishingStore;
    /** CMS_PREVIEW_SECRET; empty or absent: creating a preview link answers 503. */
    previewSecret?: string;
    /** CMS_PREVIEW_ORIGIN (P-1442); empty or absent: a preview link has no `url`. */
    previewOrigin?: string;
    /**
     * P-1426 (TRX-1201): whether the worker's site deployer is the real one, read from its
     * heartbeat at each request; absent, the runs list says not configured.
     */
    deployerConfigured?: () => Promise<boolean>;
  };
  /**
   * MOD-15-API-09 part a (P-0859, TRX-633): the website's job application (member API login,
   * through 0260's definer) and the admin's applications (admin login). Absent: 503.
   */
  careers?: { apply?: ApplyStore; applications?: ApplicationsStore };
  /**
   * MOD-15-API-06 grants (P-0871, TRX-646): investor document grants (admin login) and the
   * recipient's open (member login, through 0291's definer). Absent: 503.
   */
  investorGrants?: { grants?: GrantsStore; open?: OpenStore };
  /** MOD-15-API-09 part b (P-0913, TRX-688): story shares and a partner's W08 link. */
  stories?: StoryStore;
  /** MOD-15-API-08b (P-0645): the waitlist in A29. Absent: its routes answer 503. */
  waitlistAdmin?: WaitlistAdminStore;
  /**
   * MOD-03: the member token service (`POST /v1/auth/refresh`), member sign-in (API-04, with
   * the bound `signInMember` that API-06a and API-07 call) and password reset (API-05); each
   * absent without its dependencies, and its routes answer 503. MOD-03-API-08: the member's own
   * account (sign-out also needs the token service).
   */
  memberIdentity?: TokenRoutesDeps & { signIn?: SignInModule } & ResetRoutesDeps &
    Omit<AccountRoutesDeps, 'guards'>;
  /** MOD-04-API-01: the member's own profile (`GET /v1/me` blocks, `PATCH /v1/me/profile`). */
  memberProfile?: ProfileService;
  /** MOD-04-API-02: answers, partner preferences and the pool count. */
  profilePreferences?: PreferencesService;
  /**
   * MOD-04-API-04: the member's media (`/v1/media/*`, `/v1/me/media/*`). Absent (no storage or
   * no database), the routes answer 503 after their guards.
   */
  memberMedia?: MediaService;
  /** MOD-10-API-04a: web checkout through Flutterwave (`/v1/billing/flutterwave/*`); absent, 503. */
  webCheckout?: WebCheckout;
  /** MOD-10-API-06: the Premium trial (BL7, B11). Absent, its routes answer 503. */
  trials?: Trials;
  /**
   * MOD-03-API-03a: email sign-up (`POST /v1/auth/email/start`, `/verify`). Absent, both answer
   * 503.
   */
  memberSignup?: EmailSignup;
  /** MOD-03-API-06a: Google and Apple sign-in and S2. Absent, the four routes answer 503. */
  memberOAuth?: OAuthSignIn;
  /** MOD-03-API-03b: `PATCH /v1/me/onboarding`, `POST /v1/me/onboarding/complete`. Absent, 503. */
  memberOnboarding?: Onboarding;
  memberSetup?: MemberSetup;
  /**
   * MOD-16-API-02: `GET /v1/me/consents` and `PUT /v1/me/privacy/sensitive`. Absent, both answer
   * 503 after their guard.
   */
  memberConsents?: MemberConsents;
  /** MOD-16-API-04: `POST` and `DELETE /v1/me/deletion`. Absent, both answer 503 after their guard. */
  memberDeletion?: MemberDeletion;
  /** MOD-16-API-03: `/v1/me/export` and its download link. Absent, they answer 503. */
  memberExports?: MemberExports;
  /** P-0802: `POST` and `GET /v1/me/privacy-requests`. Absent, both answer 503 after their guard. */
  memberPrivacyRequests?: MemberPrivacyRequests;
  /** MOD-08-API-05: the chat reads (list and search mounted). */
  memberChat?: ChatReads;
  /** MOD-12-API-02: the Groups list and read. */
  memberGroups?: GroupsReads;
  /** MOD-12-API-03: create a group. */
  memberGroupsCreate?: GroupsCreate;
  /** MOD-12-API-04: join, leave, mute, approve, decline, remove. */
  memberGroupsMembership?: GroupsMembership;
  /** MOD-12-API-05: invites, invite candidates and members. */
  memberGroupsInvites?: GroupsInvites;
  /** MOD-12-API-08: edit, delete, roles, transfer, pins and the pinned strip. */
  memberGroupsManage?: GroupsManage;
  /** MOD-12-API-06: group messages, read position and reactions. */
  memberGroupsMessages?: GroupsMessages;
  /** MOD-08-API-06: the chat send. */
  memberSend?: MessageSender;
  /** MOD-13-API-02: EV2's venue search. Absent, it answers 503 after its guard. */
  memberVenues?: VenuesSearch;
  /** MOD-13-API-03: meet-ups (create, read, answer, propose, cancel). Absent, 503 after the guard. */
  memberMeetups?: Meetups;
  /** MOD-13-API-05: LG4's trusted contacts. Absent, 503 after the guard. */
  memberTrustedContacts?: TrustedContacts;
  /** MOD-13-API-06: LG5, the trusted contact's page (public). Absent, 503. */
  publicSharePage?: SharePage;
  /** MOD-06-API-02: the badge overview and the member's vibes. Absent, the routes answer 503. */
  memberBadge?: BadgeStore;
  /** MOD-06-API-05: submit, status and fix. Absent, the three routes answer 503. */
  memberBadgeSubmission?: SubmissionStore;
  /** MOD-06-API-06: PM4; `verificationWithdrawn` runs after a withdrawal commits. */
  memberVerification?: VerificationStore;
  verificationWithdrawn?: (memberId: string) => Promise<void>;
  /** MOD-08-API-03: intro open and message. Absent, both routes answer 503. */
  memberIntros?: IntroService;
  /** MOD-08-API-07: read marking, settings, reactions and delete. */
  memberConversationActions?: ConversationActions;
  /** MOD-08-API-08: Direct Specs and DM requests. Absent, the four routes answer 503. */
  memberDirectSpecs?: DirectSpecs;
  /** MOD-08-API-09: unmatch and the close path. Absent, the unmatch route answers 503. */
  memberCloser?: ConversationCloser;
  /** MOD-09-API-03: blocks (H4, H5). Absent, the three routes answer 503. */
  memberBlocks?: BlockService;
  /** MOD-09-API-04: H3 reports and the caller's own list. Absent, both routes answer 503. */
  memberReports?: Reports;
  /** MOD-10-API-05a: BL1 and BL2. Absent, the three routes answer 503. */
  memberBilling?: MemberBillingStore;
  /** MOD-10-API-10a: the admin billing reads (A19, A21–A23). Absent, each answers 503. */
  adminBilling?: AdminBillingStore;
  /** MOD-10-API-10b: the A19 writes. Absent, each answers 503 after its guard. */
  adminBillingWrites?: AdminBillingWrites;
  /** P-0876 (TRX-651): A23 payouts, the CSV import and the list. Absent, each answers 503. */
  payouts?: Payouts;
  /** P-0980 (TRX-755): the A34 installs CSV import. Absent, it answers 503. */
  installsImport?: InstallsImport;
  /** The receipt PDFs' storage; absent, `GET /v1/me/invoices/{id}/pdf` answers 503. */
  invoiceStorage?: { storage: ObjectStorage; bucket: Bucket };
  /** MOD-07-API-07: D2 status. */
  memberStatus?: MemberStatusService;
  /** P-0882 (TRX-035): the tab badges' counts on `GET /v1/me`. Absent: every count 0. */
  memberUnread?: UnreadCounts;
  /** P-0437: the live presence follows a saved status at once. */
  statusSaved?: (memberId: string, presence: Presence) => Promise<void>;
  /** MOD-06-API-03: the badge phone step (B1, B2). Absent, both routes answer 503. */
  badgePhone?: PhoneStep;
  /** MOD-06-API-04: the face check (B5). Absent, both routes answer 503. */
  badgeLiveness?: LivenessStep;
  /** MOD-03-API-07: phone sign-in (P1). Absent, both routes answer 503. */
  memberPhone?: PhoneSignIn;
  /** MOD-03-API-06b: D17's sign-in methods. Absent, the three routes answer 503. */
  memberSignInMethods?: SignInMethods;
  /** PM8 prompts (MOD-04-API-03). */
  memberPrompts?: Prompts;
  /** MOD-14-API-01 (P-0540): the help centre. */
  memberHelp?: HelpStore;
  /** `help.page_size` (P-1007). */
  memberHelpPageSize?: () => number;
  /** MOD-14-API-02 (P-0544): member tickets, messages and feedback. */
  memberSupport?: SupportStore;
  /** MOD-14-API-03 (P-0546): the support inbox; its scopes come from `adminScopes`. */
  adminSupport?: Required<Pick<AdminSupportRoutesDeps, 'store' | 'scopesOf'>> &
    Pick<AdminSupportRoutesDeps, 'pageSize'>;
  /** MOD-14-API-04 (P-0572): help centre, support macros and feedback for staff. */
  adminHelp?: Required<Pick<HelpAdminRoutesDeps, 'help' | 'macros' | 'feedback' | 'scopesOf'>> &
    Pick<HelpAdminRoutesDeps, 'pageSize'>;
  /** MOD-09-API-02b: the client abuse-rule pack. Absent, the route answers 503. */
  memberRulePack?: RulePackSource;
  /** MOD-05-API-07: standing (H6, AS1) and appeals. Absent, the routes answer 503. */
  memberStanding?: { standing?: StandingService; appeals?: AppealService };
  /** MOD-09-API-05 (P-0502): the member sends their ID for an age check. Absent, it answers 503. */
  memberAgeCheck?: AgeCheckSubmitter;
  /** MOD-05-API-04: non-sanction member actions. Absent, the routes answer 503. */
  memberActions?: MemberActions;
  /** MOD-05-API-05: A11 restrict, suspend and lift. Absent, the routes answer 503. */
  memberSanctions?: Sanctions;
  /** P-0695 (GAP-MOD05-19): the A11 dialogs' options. Absent: that route answers 503. */
  memberSanctionOptions?: SanctionOptions;
  /** MOD-05-API-06: the member scope for ban, unban and duplicate requests; absent, they answer 503. */
  memberBans?: { scope: MemberScope };
  /** MOD-11-API-05c-b: the member's announcements. Absent, both routes answer 503. */
  memberAnnouncements?: MemberAnnouncements;
  memberPushTokens?: MemberPushTokens;
  /** P-1384 (GAP-STD18-04): a tap on a push. Absent, the route answers 503. */
  memberNotificationOpens?: MemberNotificationOpens;
  /**
   * MOD-11-API-03: NT1 preferences and the D16 inbox; `inboxChanged` refreshes the member's other
   * devices after read-all and never throws. Absent, the routes answer 503.
   */
  memberPreferences?: MemberPreferences;
  /** MOD-10-API-07: BL6 lapse choices, GD2 countries, GD3 briefing. Absent, they answer 503. */
  memberPlanChoices?: MemberPlanChoices;
  memberActivity?: MemberActivity;
  inboxChanged?: (memberId: string) => Promise<void>;
  /** MOD-18-API-02: `POST /v1/events`. Absent, it answers 503 after its guards. */
  analyticsEvents?: EventIngest;
  /**
   * MOD-08-API-11: the calls stub. The flag reader for `calls.enabled` and, from MOD-08-API-D1, the
   * call service. Absent, the flag reads as off and every calls route answers 404
   * `feature_disabled` after the member guard.
   */
  memberCalls?: Omit<CallRoutesDeps, 'guards'>;
  /** MOD-07-API-04: `POST /v1/reactions`, `/undo`, `/rewind`. Absent, each answers 503. */
  discoveryReactions?: Reactions;
  /**
   * MOD-05 member administration on the admin login. API-01: the PII reveal
   * (`POST /admin/v1/members/{id}/pii/reveal`). Absent, it answers 503 after its guard.
   */
  memberAdmin?: { reveals?: MemberReveals; directory?: MemberDirectory };
  /**
   * MOD-05-API-03a: Member 360 (`GET /admin/v1/members/{id}` and its 03a tabs) and the row-level
   * reveal on the reveal route. Absent, the reads answer 503 after their guard, and so does a
   * reveal naming a row.
   */
  member360?: { reads?: Member360Reads; rowReveals?: RowReveals };
  /** MOD-07-API-05: the hide list (H5). */
  discoveryHideList?: HideList;
  /** MOD-07-API-06: the likes summary and filter. */
  discoveryLikesSettings?: LikesSettings;
  /**
   * P-0618 (TRX-403), the deck's wiring follow-up: the spec profile (`GET /v1/specs/{userId}`,
   * MOD-07-API-05), the likes list (`GET /v1/likes`, MOD-07-API-06) and the match views
   * (`GET /v1/matches`, `/v1/matches/{id}`, MOD-08-API-02). Absent, each answers 503.
   */
  discoverySpecProfiles?: SpecProfiles;
  discoveryLikes?: Likes;
  discoveryMatchViews?: MatchViews;
  /** P-0621 (TRX-404): the deck (`GET /v1/discovery/deck`, MOD-07-API-02). Absent, it answers 503. */
  discoveryDeck?: Deck;
}

/** Without a flag reader, calls read as off (MOD-08-API-11). */
const CALLS_OFF: CallRoutesDeps['flags'] = { isOn: () => Promise.resolve(false) };

const builders: Record<SurfaceName, (router: Router, deps: SurfaceDeps) => Router> = {
  member: (router, deps) => {
    // The web app's CSRF and origin check comes before every member route (MOD-03-API-09).
    const web = deps.memberIdentity?.web;
    if (web) router.use('*', webSessionGuard(web));
    router.use('*', readOnlyGuard(deps.readOnlyGate ?? NEVER_READ_ONLY, READ_ONLY_EXEMPT_ROUTES));
    mountConfigRoute(router, deps.configBootstrap ?? unwiredConfigBootstrap);
    mountSpotlightMemberRoutes(router, {
      guards: deps.auth.member,
      ...(deps.spotlight?.member ? { service: deps.spotlight.member } : {}),
    });
    mountMemberOptionRoutes(router, {
      guards: deps.auth.member,
      ...(deps.catalogues?.memberOptions ? { source: deps.catalogues.memberOptions } : {}),
    });
    mountTokenRoutes(router, deps.memberIdentity ?? {});
    mountResetRoutes(router, { ...deps.memberIdentity, rateLimits: deps.rateLimits });
    mountAccountRoutes(router, {
      ...deps.memberIdentity,
      guards: deps.auth.member,
      ...(deps.memberProfile ? { profile: deps.memberProfile } : {}),
      ...(deps.memberStatus ? { status: deps.memberStatus } : {}),
      ...(deps.memberUnread ? { unread: deps.memberUnread } : {}),
    });
    mountProfileRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberProfile ? { profile: deps.memberProfile } : {}),
    });
    mountPreferencesRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.profilePreferences ? { preferences: deps.profilePreferences } : {}),
    });
    mountMemberPlanChoicesRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberPlanChoices ? { choices: deps.memberPlanChoices } : {}),
    });
    mountMediaRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberMedia ? { media: deps.memberMedia } : {}),
    });
    mountTrialRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.trials ? { trials: deps.trials } : {}),
    });
    mountWebBillingRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      ...(deps.webCheckout ? { checkout: deps.webCheckout } : {}),
    });
    mountSignInRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberIdentity?.signIn ? { signIn: deps.memberIdentity.signIn } : {}),
      ...(web ? { web } : {}),
    });
    mountSignupRoutes(router, {
      rateLimits: deps.rateLimits,
      ...(deps.memberSignup ? { signup: deps.memberSignup } : {}),
      ...(web ? { web } : {}),
    });
    mountOAuthRoutes(router, {
      rateLimits: deps.rateLimits,
      ...(deps.memberOAuth ? { oauth: deps.memberOAuth } : {}),
      ...(web ? { web } : {}),
    });
    mountOnboardingRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberOnboarding ? { onboarding: deps.memberOnboarding } : {}),
    });
    mountMemberSetupRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberSetup ? { setup: deps.memberSetup } : {}),
    });
    // MOD-16-API-02 (P-0592): the consent history and the sensitive-data switches.
    mountMemberConsentRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberConsents ? { consents: deps.memberConsents } : {}),
    });
    // MOD-16-API-04 (P-0624): account deletion and Keep.
    mountMemberDeletionRoutes(router, {
      guards: deps.auth.member,
      idempotency: deps.idempotency,
      ...(deps.memberDeletion ? { deletion: deps.memberDeletion } : {}),
    });
    // MOD-16-API-03 (P-0627): the member data export and its download link.
    mountMemberExportRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      ...(deps.memberExports ? { exports: deps.memberExports } : {}),
    });
    // P-0802 (GAP-MOD16-63): the member's own privacy requests.
    mountMemberPrivacyRequestRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      ...(deps.memberPrivacyRequests ? { requests: deps.memberPrivacyRequests } : {}),
    });
    mountReactionRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.discoveryReactions ? { reactions: deps.discoveryReactions } : {}),
    });
    // MOD-13-API-02: EV2's venue search.
    mountVenuesRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberVenues ? { venues: deps.memberVenues } : {}),
    });
    // MOD-13-API-03: EV3, EV4 and GC5's meet-ups.
    mountMeetupsRoutes(router, {
      guards: deps.auth.member,
      idempotency: deps.idempotency,
      rateLimits: deps.rateLimits,
      ...(deps.memberMeetups ? { meetups: deps.memberMeetups } : {}),
    });
    // MOD-13-API-05: LG4's trusted contacts.
    mountTrustedContactsRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberTrustedContacts ? { contacts: deps.memberTrustedContacts } : {}),
    });
    // MOD-08-API-05: the chat list and search.
    // MOD-12-API-05: invites and members; before the reads, for the fixed invite-candidates path.
    mountGroupsInvitesRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberGroupsInvites ? { invites: deps.memberGroupsInvites } : {}),
    });
    // MOD-12-API-02: the Groups list and read.
    mountGroupsReadRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberGroups ? { groups: deps.memberGroups } : {}),
    });
    // MOD-12-API-08: the owner and admin controls.
    mountGroupsManageRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberGroupsManage ? { manage: deps.memberGroupsManage } : {}),
    });
    // MOD-12-API-06: group messages, read position and reactions.
    mountGroupsMessagesRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberGroupsMessages ? { messages: deps.memberGroupsMessages } : {}),
    });
    // MOD-12-API-04: membership.
    mountGroupsMembershipRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberGroupsMembership ? { groups: deps.memberGroupsMembership } : {}),
    });
    // MOD-12-API-03: create (Idempotency-Key).
    mountGroupsCreateRoutes(router, {
      guards: deps.auth.member,
      idempotency: deps.idempotency,
      ...(deps.memberGroupsCreate ? { groups: deps.memberGroupsCreate } : {}),
    });
    mountChatListRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberChat ? { chat: deps.memberChat } : {}),
    });
    // MOD-08-API-05, mounted by P-0798: the thread and media. Attachment URLs are signed for the
    // viewer through chat_media_variants() (P-0809, migration 0230); null without storage.
    mountChatThreadRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberChat ? { chat: deps.memberChat } : {}),
    });
    // MOD-08-API-06: the chat send.
    mountSendRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberSend ? { sender: deps.memberSend } : {}),
    });
    // MOD-06-API-02: B0 and B7.
    mountLivenessRoutes(router, {
      guards: deps.auth.member,
      ...(deps.badgeLiveness ? { liveness: deps.badgeLiveness } : {}),
    });
    mountPhoneStepRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.badgePhone ? { phone: deps.badgePhone } : {}),
    });
    mountBadgeRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberBadge ? { badge: deps.memberBadge } : {}),
      ...(deps.memberBadgeSubmission ? { submission: deps.memberBadgeSubmission } : {}),
      idempotency: deps.idempotency,
    });
    // MOD-06-API-06: PM4 and biometric consent withdrawal.
    mountVerificationRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberVerification ? { verification: deps.memberVerification } : {}),
      ...(deps.verificationWithdrawn ? { afterWithdraw: deps.verificationWithdrawn } : {}),
    });
    // MOD-07-API-05: hide and unhide (rule 22).
    mountHideRoutes(router, {
      guards: deps.auth.member,
      ...(deps.discoveryHideList ? { hideList: deps.discoveryHideList } : {}),
    });
    // MOD-07-API-06: the likes summary and filter.
    mountLikesRoutes(router, {
      guards: deps.auth.member,
      ...(deps.discoveryLikesSettings ? { settings: deps.discoveryLikesSettings } : {}),
    });
    // P-0621: the deck.
    mountDeckRoute(router, {
      guards: deps.auth.member,
      ...(deps.discoveryDeck ? { deck: deps.discoveryDeck } : {}),
    });
    // P-0618: the spec profile, the likes list and the match views (the deck's wiring follow-up).
    mountSpecProfileRoute(router, {
      guards: deps.auth.member,
      ...(deps.discoverySpecProfiles ? { specs: deps.discoverySpecProfiles } : {}),
    });
    mountLikesListRoute(router, {
      guards: deps.auth.member,
      ...(deps.discoveryLikes ? { likes: deps.discoveryLikes } : {}),
    });
    mountMatchViewRoute(router, {
      guards: deps.auth.member,
      ...(deps.discoveryMatchViews ? { matches: deps.discoveryMatchViews } : {}),
    });
    // MOD-08-API-03: intro open and message.
    mountIntroRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      ...(deps.memberIntros ? { intros: deps.memberIntros } : {}),
    });
    // MOD-08-API-07: read marking, settings, reactions and delete.
    mountActionsRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberConversationActions ? { actions: deps.memberConversationActions } : {}),
    });
    // MOD-08-API-08: Direct Specs and DM requests.
    mountDirectSpecRoutes(router, {
      guards: deps.auth.member,
      idempotency: deps.idempotency,
      ...(deps.memberDirectSpecs ? { directSpecs: deps.memberDirectSpecs } : {}),
    });
    // MOD-08-API-09: unmatch.
    mountUnmatchRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberCloser ? { closer: deps.memberCloser } : {}),
    });
    // MOD-09-API-03: block, Undo and unblock, the blocked list.
    mountBlockRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberBlocks ? { blocks: deps.memberBlocks } : {}),
    });
    // MOD-09-API-02b: the client abuse-rule pack (GAP-MOD09-12).
    mountRulePackRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberRulePack ? { pack: deps.memberRulePack } : {}),
    });
    // MOD-09-API-04: H3 reports, under `reports.user` and Idempotency-Key.
    mountMemberReportRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      ...(deps.memberReports ? { reports: deps.memberReports } : {}),
    });
    // MOD-10-API-05a: BL1, BL2 and the receipt PDF.
    mountMemberBillingRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberBilling ? { billing: deps.memberBilling } : {}),
      ...(deps.invoiceStorage ? { invoices: deps.invoiceStorage } : {}),
    });
    // MOD-07-API-07: D2 status.
    mountStatusRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberStatus ? { status: deps.memberStatus } : {}),
      ...(deps.statusSaved ? { afterSave: deps.statusSaved } : {}),
    });
    // Not built yet: in the document only, 404 at runtime (docs-only.ts).
    registerDocsOnlyMemberRoutes(router);
    mountPhoneSignInRoutes(router, {
      rateLimits: deps.rateLimits,
      ...(deps.memberPhone ? { phone: deps.memberPhone } : {}),
      ...(web ? { web } : {}),
    });
    mountSignInMethodsRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberSignInMethods ? { methods: deps.memberSignInMethods } : {}),
    });
    mountPromptRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberPrompts ? { prompts: deps.memberPrompts } : {}),
    });
    mountHelpRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberHelp ? { store: deps.memberHelp } : {}),
      ...(deps.memberHelpPageSize ? { pageSize: deps.memberHelpPageSize } : {}),
    });
    mountSupportRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberSupport ? { store: deps.memberSupport } : {}),
    });
    mountStandingRoutes(router, {
      ...deps.memberStanding,
      guards: deps.auth.member,
      idempotency: deps.idempotency,
    });
    mountAgeCheckSubmitRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberAgeCheck ? { submitter: deps.memberAgeCheck } : {}),
    });
    mountAnnouncementMemberRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberAnnouncements ? { announcements: deps.memberAnnouncements } : {}),
    });
    mountPushTokenMemberRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberPushTokens ? { pushTokens: deps.memberPushTokens } : {}),
    });
    mountNotificationMemberRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberNotificationOpens ? { opens: deps.memberNotificationOpens } : {}),
    });
    mountPreferenceMemberRoutes(router, {
      guards: deps.auth.member,
      ...(deps.memberPreferences ? { preferences: deps.memberPreferences } : {}),
      ...(deps.memberActivity ? { activity: deps.memberActivity } : {}),
      ...(deps.inboxChanged ? { inboxChanged: deps.inboxChanged } : {}),
    });
    mountEventRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.analyticsEvents ? { ingest: deps.analyticsEvents } : {}),
    });
    mountCallRoutes(router, {
      guards: deps.auth.member,
      rateLimits: deps.rateLimits,
      ...(deps.memberCalls ?? { flags: CALLS_OFF }),
    });
    // MOD-10-API-01: the plans read (no sign-in).
    mountPlanRoutes(router, 'member', deps.plans ?? unwiredPlans);
    return mountCatalogueRoute(router, 'member', deps.translations ?? unwiredTranslations);
  },
  public: (router, deps) => {
    mountSiteConfigRoutes(router, { siteConfig: deps.siteConfig ?? unavailableSiteConfig });
    const forms: PublicFormDeps = {
      siteConfig: deps.siteConfig ?? unavailableSiteConfig,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      allowedOrigins: deps.publicForms?.allowedOrigins ?? [],
      tokens: deps.publicForms?.tokens ?? null,
      timings: deps.publicForms?.timings ?? unwiredFormTimings,
    };
    mountNewsletterRoutes(router, {
      forms,
      ...(deps.newsletter ? { store: deps.newsletter } : {}),
    });
    // MOD-15-API-08 (P-0620): W25's join and confirmation (double opt-in, W01 by the outbox).
    mountWaitlistRoutes(router, {
      forms,
      ...(deps.waitlist ? { store: deps.waitlist } : {}),
      // P-1178: the unsubscribe link's GET sends a person to the website's page.
      ...(deps.publicSiteUrl ? { siteUrl: deps.publicSiteUrl } : {}),
    });
    // MOD-16-API-06 (P-0706, TRX-484): W03's consent receipts, open during maintenance (0219).
    mountConsentReceiptRoutes(router, {
      forms,
      ...(deps.consentReceipts ? { store: deps.consentReceipts } : {}),
    });
    // MOD-15-API-10 (P-0852, TRX-639): the edge's signed /get and QR counts (no form pipeline).
    mountRedirectEventsRoutes(router, { ...(deps.redirectEvents ?? {}) });
    // MOD-15-API-07 (P-0856, TRX-630): the build's content export and preview links' drafts.
    mountCmsPublicContentRoutes(router, { ...(deps.publicContent ?? {}) });
    // MOD-16-API-01 (P-0575; GAP-MOD16-19, TRX-021): W35's version list.
    mountPublicLegalRoutes(router, { ...(deps.memberSetup ? { setup: deps.memberSetup } : {}) });
    mountUploadRoute(router, { forms, ...(deps.webUploads ?? { appEnv: 'local' }) });
    mountContactRoutes(router, { forms, ...(deps.contact ? { contact: deps.contact } : {}) });
    // MOD-15-API-09 part a (P-0859, TRX-633): a job application ([WEB W30]).
    mountCareerApplyRoutes(router, {
      forms,
      ...(deps.careers?.apply ? { store: deps.careers.apply } : {}),
    });
    // MOD-15-API-06 grants (P-0871, TRX-646): the W09 link opens a granted investor document.
    mountInvestorDocumentOpenRoute(router, {
      forms,
      ...(deps.investorGrants?.open ? { store: deps.investorGrants.open } : {}),
    });
    // MOD-15-API-09 part b (P-0913, TRX-688): a story share ([WEB W27]) and its partner's link.
    mountStoryRoutes(router, { forms, ...(deps.stories ? { store: deps.stories } : {}) });
    mountFormTokenRoute(router, {
      siteConfig: deps.siteConfig ?? unavailableSiteConfig,
      tokens: deps.publicForms?.tokens ?? null,
      timings: deps.publicForms?.timings ?? unwiredFormTimings,
    });
    mountEmailUnsubscribeRoutes(router, {
      rateLimits: deps.rateLimits,
      ...(deps.emailUnsubscribe ? { unsubscribe: deps.emailUnsubscribe } : {}),
      ...(deps.publicSiteUrl ? { siteUrl: deps.publicSiteUrl } : {}),
    });
    mountPlanRoutes(router, 'public', deps.plans ?? unwiredPlans);
    // MOD-13-API-06: LG5, the trusted contact's page.
    mountShareRoutes(router, {
      rateLimits: deps.rateLimits,
      ...(deps.publicSharePage ? { page: deps.publicSharePage } : {}),
    });
    // Not built yet: in the document only, 404 at runtime (docs-only.ts).
    registerDocsOnlyPublicRoutes(router);
    return mountCatalogueRoute(router, 'public', deps.translations ?? unwiredTranslations);
  },
  admin: (router, deps) => {
    mountAdminAccessRoutes(router, {
      guards: deps.auth.admin,
      readMe: deps.adminAccess.readMe,
      rateLimits: deps.rateLimits,
      idempotency: deps.idempotency,
      stream: (c, principal) => deps.realtime.adminStream.stream(c, principal),
      ...(deps.adminAccess.signIn ? { signIn: deps.adminAccess.signIn } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
      ...(deps.adminAccess.rbac ? { rbac: deps.adminAccess.rbac } : {}),
      ...(deps.adminAccess.auditLog ? { auditLog: deps.adminAccess.auditLog } : {}),
      ...(deps.adminAccess.exports ? { exports: deps.adminAccess.exports } : {}),
      ...(deps.adminAccess.adminDirectory
        ? { adminDirectory: deps.adminAccess.adminDirectory }
        : {}),
      ...(deps.adminAccess.adminDevices ? { adminDevices: deps.adminAccess.adminDevices } : {}),
      ...(deps.adminAccess.breakGlass ? { breakGlass: deps.adminAccess.breakGlass } : {}),
    });
    mountAdminSearchRoute(router, {
      guards: deps.auth.admin,
      rateLimits: deps.rateLimits,
      search: deps.adminSearch ?? emptyAdminSearch,
      refuseInUrl: isContactShaped,
    });
    mountConsoleRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.console?.repository ? { repository: deps.console.repository } : {}),
    });
    mountMemberActionRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.memberActions ? { actions: deps.memberActions } : {}),
    });
    mountSpotlightAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.spotlight?.admin ? { store: deps.spotlight.admin } : {}),
      ...(deps.spotlight?.scopesOf ? { scopesOf: deps.spotlight.scopesOf } : {}),
    });
    // MOD-15-API-02: A28 pages, sections and blocks.
    // MOD-10-API-10a: the admin billing reads.
    mountAdminBillingReadRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.adminBilling ? { billing: deps.adminBilling } : {}),
      ...(deps.invoiceStorage ? { invoices: deps.invoiceStorage } : {}),
      ...(deps.adminBillingWrites ? { writes: deps.adminBillingWrites } : {}),
      idempotency: deps.idempotency,
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // P-0876 (TRX-651): A23 payouts.
    mountPayoutsRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.payouts ? { payouts: deps.payouts } : {}),
      idempotency: deps.idempotency,
    });
    mountCmsAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.cms?.store ? { store: deps.cms.store } : {}),
      // P-1177: the campaign QR's short URL base.
      ...(deps.publicSiteUrl ? { siteUrl: deps.publicSiteUrl } : {}),
    });
    // MOD-15-API-06a (P-0854): A29's press link check, journal categories and authors.
    mountCmsCollectionAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.cms?.store ? { store: deps.cms.store } : {}),
      ...(deps.cms?.collections ? { collections: deps.cms.collections } : {}),
      ...(deps.cms?.linkChecker ? { linkChecker: deps.cms.linkChecker } : {}),
    });
    // MOD-15-API-07 (P-0856): preview links and the publish runs list (GAP-MOD15-07).
    mountCmsPublishingAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.cms?.publishing ? { store: deps.cms.publishing } : {}),
      ...(deps.cms?.previewSecret ? { previewSecret: deps.cms.previewSecret } : {}),
      ...(deps.cms?.previewOrigin ? { previewOrigin: deps.cms.previewOrigin } : {}),
      ...(deps.cms?.deployerConfigured ? { deployerConfigured: deps.cms.deployerConfigured } : {}),
    });
    // MOD-15-API-09 part a (P-0859, TRX-633): A29's applications and CV access.
    mountApplicationsAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.careers?.applications ? { store: deps.careers.applications } : {}),
    });
    // MOD-15-API-06 grants (P-0871, TRX-646): A29's investor document grants.
    mountInvestorGrantsAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.investorGrants?.grants ? { store: deps.investorGrants.grants } : {}),
    });
    // MOD-15-API-05 (P-0769): A28's media library (upload, complete, list with usage, edit).
    mountCmsMediaAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.cms?.media ? { media: deps.cms.media } : {}),
    });
    // P-1187 (TRX-961): A29's story photos, promoted from the story's share and removed again.
    mountCmsStoryPhotoAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.cms?.storyPhotos ? { photos: deps.cms.storyPhotos } : {}),
    });
    // MOD-15-API-04: A28 site settings (two keys through approval) and redirects.
    mountCmsSettingsAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.cms?.settings ? { store: deps.cms.settings } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-15-API-08b (P-0645): A29's waitlist, invites, export and launch message.
    mountWaitlistAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.waitlistAdmin ? { store: deps.waitlistAdmin } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountCatalogueAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.catalogues?.repository ? { repository: deps.catalogues.repository } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-14-API-03 (P-0546): the support inbox.
    mountAdminSupportRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.adminSupport
        ? {
            store: deps.adminSupport.store,
            scopesOf: deps.adminSupport.scopesOf,
            ...(deps.adminSupport.pageSize ? { pageSize: deps.adminSupport.pageSize } : {}),
          }
        : {}),
    });
    // MOD-14-API-04 (P-0572): help centre, support macros and feedback.
    mountHelpAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.adminHelp ?? {}),
    });
    // MOD-10-API-08a: refunds, approved by a second admin (rule 14); 08b: disputes.
    mountAdminBillingRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
      ...(deps.adminRefunds ? { reads: deps.adminRefunds } : {}),
      ...(deps.adminDisputes ? { disputes: deps.adminDisputes } : {}),
    });
    mountConfigAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      publishToAdmin: (adminId, event) => deps.realtime.adminStream.publishToAdmin(adminId, event),
      ...(deps.configAdmin?.repository ? { repository: deps.configAdmin.repository } : {}),
      ...(deps.configAdmin?.dropFlagCache ? { dropFlagCache: deps.configAdmin.dropFlagCache } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountTemplateAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.notificationTemplates?.repository
        ? { repository: deps.notificationTemplates.repository }
        : {}),
      ...(deps.notificationTemplates?.preview
        ? { preview: deps.notificationTemplates.preview }
        : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
      rateLimits: deps.rateLimits,
    });
    // P-1423 (TRX-1198; GAP-MOD11-02): the admin's own test destinations, under the same permission.
    mountTestDestinationRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      rateLimits: deps.rateLimits,
      ...(deps.notificationTemplates?.testDestinations ?? {}),
    });
    // MOD-16-API-01 (P-0575): A30 legal documents; publishing through the approval engine.
    mountLegalAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.legalDocuments ? { repository: deps.legalDocuments } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-16-API-02 (P-0592): A36 Consents, consent state only.
    mountAdminConsentRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.privacyConsents ? { reads: deps.privacyConsents } : {}),
    });
    // MOD-16-API-04 (P-0624): A36 Deletions, and "Erase now" through the approval engine.
    mountAdminDeletionRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.privacyDeletions ? { reads: deps.privacyDeletions } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-16-API-05a (P-0702): A36 legal holds; placing and releasing through the approval engine.
    mountAdminLegalHoldRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.privacyLegalHolds ? { reads: deps.privacyLegalHolds } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-16-API-05b (P-0703): the A36 privacy request register.
    mountAdminPrivacyRequestRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.privacyRequests ? { store: deps.privacyRequests } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
      ...(deps.privacyEvidenceMax ? { evidenceMax: deps.privacyEvidenceMax } : {}),
    });
    // MOD-16-API-06 (P-0706): the consent receipts list.
    mountAdminConsentReceiptRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.consentReceiptReads ? { reads: deps.consentReceiptReads } : {}),
    });
    // P-0759 (TRX-536): privacy request evidence.
    mountAdminPrivacyEvidenceRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.privacyEvidence ? { service: deps.privacyEvidence } : {}),
    });
    // MOD-16-API-05c (P-0704): A36 Retention and Biometrics.
    mountAdminRetentionRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.privacyRetention ? { reads: deps.privacyRetention } : {}),
    });
    // MOD-16-API-03 (P-0627): A36 Exports, the export of a privacy request and the retry.
    mountAdminExportRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.privacyExports ? { store: deps.privacyExports } : {}),
    });
    mountLogAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.notificationLogs ? { logs: deps.notificationLogs } : {}),
    });
    mountBanRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.memberBans && deps.adminAccess.approvals
        ? { approvals: deps.adminAccess.approvals, scope: deps.memberBans.scope }
        : {}),
    });
    mountSanctionRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.memberSanctions ? { sanctions: deps.memberSanctions } : {}),
      ...(deps.memberSanctionOptions ? { options: deps.memberSanctionOptions } : {}),
    });
    mountModerationRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.mediaModeration?.scopesOf ?? noScopes,
      ...(deps.mediaModeration ? { moderation: deps.mediaModeration.moderation } : {}),
    });
    mountSafetyCaseRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.safetyCases?.scopesOf ?? noScopes,
      ...(deps.safetyCases ? { cases: deps.safetyCases.cases } : {}),
      ...(deps.safetyCases?.caseExtras ? { caseExtras: deps.safetyCases.caseExtras } : {}),
    });
    mountCatalogueRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.safetyCatalogue ? { catalogue: deps.safetyCatalogue } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-09-API-09b (P-0499): A17 risk views and device bans, its own registrar.
    mountRiskRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.safetyRisk?.scopesOf ?? noScopes,
      ...(deps.safetyRisk ? { risk: deps.safetyRisk.risk } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-18-API-04b (P-0607): the A34 analytics tabs, read-only and scoped.
    mountAdminAnalyticsRoutes(router, {
      guards: deps.auth.admin,
      scopesOf: deps.adminAnalytics?.scopesOf ?? noScopes,
      ...(deps.adminAnalytics ? { analytics: deps.adminAnalytics.analytics } : {}),
    });
    // MOD-18-API-03 (P-0970): the A33 overview.
    mountOverviewRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.adminOverview ? { overview: deps.adminOverview } : {}),
    });
    // MOD-18-API-07 (P-0980): the A34 installs CSV import.
    mountInstallsRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.installsImport ? { installs: deps.installsImport } : {}),
      idempotency: deps.idempotency,
    });
    // MOD-09-API-07 (P-0491): A14 reports, its own registrar beside the case routes.
    mountReportRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.safetyReports?.scopesOf ?? noScopes,
      ...(deps.safetyReports ? { reports: deps.safetyReports.reports } : {}),
    });
    // MOD-17-API-05 (P-0656): the security incidents register.
    mountIncidentRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.networkIncidents ? { incidents: deps.networkIncidents } : {}),
    });
    // MOD-17-API-04 (P-0773): IP rules, each change an approval request under security.ip_lists.
    mountIpRuleRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.networkIpRules ? { reads: deps.networkIpRules } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    // MOD-17-API-03a (P-0844): the rollups, samples and top reads.
    mountTrafficRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.networkTraffic ? { traffic: deps.networkTraffic } : {}),
    });
    // MOD-17-API-06 (P-1120): the WAF page, read only (rules 16 and 18).
    mountWafRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.networkWaf ? { waf: deps.networkWaf } : {}),
    });
    // GAP-MOD17-02 (P-1474): the edge traffic, read live and read only (rule 16).
    mountEdgeTrafficRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.networkEdge ? { edge: deps.networkEdge } : {}),
    });
    // MOD-17-API-03b (P-0845): the Live stream of sampled requests.
    mountNetworkStreamRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.networkLive ? { live: deps.networkLive } : {}),
    });
    // MOD-17-API-04 (P-0781): detections, proposals, dismissal and responses.
    mountDetectionRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.networkDetections ? { detections: deps.networkDetections } : {}),
      ...(deps.networkIpRules ? { ipRules: deps.networkIpRules } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountGroupsAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.adminGroups
        ? { groups: deps.adminGroups.groups, scopesOf: deps.adminGroups.scopesOf }
        : {}),
    });
    // MOD-13-API-09: A15, the safety desk (queue, detail, acknowledge, a timeline step, assign).
    mountEscalationRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.safetyDesk?.scopesOf ?? noScopes,
      ...(deps.safetyDesk ? { escalations: deps.safetyDesk.escalations } : {}),
    });
    // MOD-13-API-10a (P-0849): A18 group events (list, cancel) and venues (list, read, add, edit).
    mountAdminEventsRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.adminEvents?.scopesOf ?? noScopes,
      ...(deps.adminEvents ? { events: deps.adminEvents.events } : {}),
      ...(deps.adminEvents?.cancelled ? { cancelled: deps.adminEvents.cancelled } : {}),
    });
    // MOD-18-API-06 (P-0954): A35 research (studies, tasks, participants, sessions, findings,
    // the scorecard).
    mountResearchRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.research ? { research: deps.research } : {}),
    });
    // MOD-18-API-05 (P-0955): A34 saved reports and scheduled exports.
    mountReportsRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.analyticsReports ? { reports: deps.analyticsReports } : {}),
      ...(deps.analyticsScopesOf ? { scopesOf: deps.analyticsScopesOf } : {}),
    });
    mountBadgeAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.badgeReview ? { scopesOf: deps.badgeReview.scopesOf } : {}),
      ...(deps.badgeReview?.adminChecks ? { adminChecks: deps.badgeReview.adminChecks } : {}),
      ...(deps.badgeReview ? { review: deps.badgeReview.review } : {}),
    });
    mountRuleRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      rateLimits: deps.rateLimits,
      ...(deps.safetyRules ? { rules: deps.safetyRules } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountLadderRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.safetyLadder ? { database: deps.safetyLadder.database } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountAppealRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      scopesOf: deps.safetyAppeals?.scopesOf ?? noScopes,
      ...(deps.safetyAppeals ? { appeals: deps.safetyAppeals.appeals } : {}),
    });
    mountQueueCountRoutes(router, {
      guards: deps.auth.admin,
      scopesOf: deps.queueCounts?.scopesOf ?? noScopes,
      appealSlaHours: deps.queueCounts?.appealSlaHours ?? (() => Promise.resolve(48)),
      ...(deps.queueCounts ? { database: deps.queueCounts.database } : {}),
    });
    mountBroadcastAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.notificationBroadcasts?.repository
        ? { repository: deps.notificationBroadcasts.repository }
        : {}),
      ...(deps.notificationBroadcasts?.estimateMaxAgeMinutes
        ? { estimateMaxAgeMinutes: deps.notificationBroadcasts.estimateMaxAgeMinutes }
        : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountBroadcastAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.notificationBroadcasts?.repository
        ? { repository: deps.notificationBroadcasts.repository }
        : {}),
      ...(deps.notificationBroadcasts?.estimateMaxAgeMinutes
        ? { estimateMaxAgeMinutes: deps.notificationBroadcasts.estimateMaxAgeMinutes }
        : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountAnnouncementAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.notificationAnnouncements?.repository
        ? { repository: deps.notificationAnnouncements.repository }
        : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountMemberAdminRoutes(router, {
      guards: deps.auth.admin,
      ...(deps.memberAdmin?.reveals ? { reveals: deps.memberAdmin.reveals } : {}),
      ...(deps.member360?.rowReveals ? { rowReveals: deps.member360.rowReveals } : {}),
    });
    mountMember360Routes(router, {
      guards: deps.auth.admin,
      ...(deps.member360?.reads ? { reads: deps.member360.reads } : {}),
    });
    mountMemberDirectoryRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.memberAdmin?.directory ? { directory: deps.memberAdmin.directory } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    mountPlatformAdminRoutes(router, {
      guards: deps.auth.admin,
      idempotency: deps.idempotency,
      ...(deps.platformAdmin?.repository ? { repository: deps.platformAdmin.repository } : {}),
      ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
    });
    return mountTranslationAdminRoutes(router, {
      guards: deps.auth.admin,
      translations: deps.translations ?? unwiredTranslations,
      idempotency: deps.idempotency,
    });
  },
};

/** Where a surface's routes serve, for the answers the platform adds to them (P-0630). */
export const surfaceContext = (name: SurfaceName): DeriveContext => ({
  surface: name,
  ...(name === 'member' ? { readOnlyExempt: READ_ONLY_EXEMPT_ROUTES } : {}),
});

export const createSurfaceRouter = (name: SurfaceName, deps: SurfaceDeps): Router =>
  builders[name](
    createRouter(surfaceContext(name)).basePath(SURFACES[name].basePath) as Router,
    deps,
  );

/** Vendor webhooks: signature verified, stored once, never part of a client SDK. */
export const createWebhooksRouter = (deps: SurfaceDeps): Router =>
  mountWebhookRoutes(
    createRouter().basePath(WEBHOOKS_BASE_PATH) as Router,
    deps.webhooks,
    deps.rateLimits,
  );

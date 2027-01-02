import { postgresDisputeStore, postgresRefundReads } from '../billing';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { postgresAdminSupportStore } from '../support';
import {
  postgresAdminHelpStore,
  postgresFeedbackStore,
  postgresSupportMacroStore,
} from '../help-admin';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { createAdminBillingStore } from '../billing';
import { insertFaceTemplateFixture, withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminApprovals,
  adminAuditLog,
  adminLoginAttempts,
  adminMfaFactors,
  adminNotifications,
  adminRecoveryCodes,
  adminRolePermissions,
  adminRoles,
  adminSecurityAlerts,
  adminSessions,
  adminTrustedDevices,
  adminUserRoles,
  adminUsers,
  vendorSettings,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { buildOpenApiDocument, createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { testAppDeps } from '../../platform/observability/test-support';
import { hashPassword } from '../../platform/passwords';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { createCatalogueRepository, registerCatalogueExecutors } from '../catalogues';
import { postgresSpotlightAdmin, SPOTLIGHT_PERMISSION } from '../spotlight';
import { createRecordingSenders } from '@1minitman/messaging';
import { createConsoleRepository } from '../console';
import {
  createAnnouncementRepository,
  createBroadcastRepository,
  createDeliveryLogs,
  createTemplatePreview,
  createTemplateRepository,
  createTestDestinationStore,
  redisPendingTestCodes,
  registerBroadcastExecutors,
  registerTemplateExecutors,
} from '../notifications';
import {
  createConfigAdminRepository,
  createPlatformAdminRepository,
  registerConfigExecutors,
  registerPlatformExecutors,
} from '../platform-config';
import {
  createMember360Store,
  createMemberDirectory,
  createMemberReveals,
  createRevealStore,
  createRowReveals,
  createMemberActions,
  createSanctions,
  noopBillingPort,
  postgresMemberActionStore,
  postgresMemberScope,
  postgresSanctionOptions,
  postgresSanctionStore,
  createRowRevealStore,
  registerMemberAdminExecutors,
} from '../member-administration';
import { argon2CodeHasher, createSessionTokens } from '../member-identity';
import postgres from 'postgres';
import {
  createDirectorySnapshotStore,
  createTranslationsModule,
  icuProblem,
} from '../translations';
import { createAdminBillingWrites, createPayouts } from '../billing';
import { createModerationModule } from '../media-moderation';
import { createQueueRegistry } from '../review-queue';
import { createSafetyCatalogueModule } from '../safety-catalogue';
import { createCaseExtras, createSafetyCasesModule } from '../safety-cases';
import { createSafetyRulesModule } from '../safety-rules';
import { postgresSafetyRisk, registerRiskExecutors } from '../safety-risk';
import { postgresAdminAnalytics, readOnlyReader } from '../analytics-admin';
import { postgresIncidents } from '../network-incidents';
import { createDetectionStore, createIpRuleReads } from '../network-rules';
import { createTrafficStore } from '../network-traffic';
import { createWafReads, createWafStore, placeholderWafReader } from '../network-waf';
import { createEdgeTrafficReads, placeholderEdgeTrafficReader } from '../network-edge';
import { postgresSafetyReports, reportQueueCounts } from '../safety-reports';
import {
  createCmsMediaService,
  postgresCmsCollectionsStore,
  postgresCmsSettingsStore,
  postgresCmsStore,
  postgresPublishingStore,
} from '../cms';
import { postgresApplicationsStore } from '../careers';
import { postgresGrantsStore } from '../investor-grants';
import { createWaitlistAdminStore } from '../waitlist';
import {
  createEscalations,
  escalationQueueCounts,
  postgresAdminEventsStore,
  postgresEscalationsStore,
} from '../meetups';
import { postgresResearch } from '../research';
import { postgresAnalyticsReports } from '../analytics-reports';
import { badgeQueueCounts, createBadgeReviewModule } from '../verification';
import { createSafetyAppealsModule } from '../safety-appeals';
import { createLegalRepository } from '../legal-documents';
import {
  createAdminConsentReads,
  createAdminConsentReceiptReads,
  createAdminDeletionReads,
  createAdminLegalHoldReads,
  createAdminExportStore,
  createAdminPrivacyRequestStore,
  createPrivacyEvidenceService,
  createAdminRetentionReads,
} from '../privacy';
import { newRecoveryCodes } from './domain/recovery-codes';
import { base32Decode, base32Encode, generateTotpSecret, totpCode, totpStep } from './domain/totp';
import {
  createAdminAccess,
  createMemorySignInState,
  createPasskeyVerifier,
  newInviteToken,
  TOTP_SECRET_COLUMN,
} from './index';
import { adminScopes } from './infrastructure/admin-reader';
import { createGroupsAdmin, postgresGroupsAdminStore } from '../groups';
import { softwareAuthenticator } from './software-authenticator.test-support';

// MOD-01 exit gate, item 8 (plan §10; MOD-01-QA-followup-no-secrets-in-responses, P-0219): no
// `/admin/v1` response carries a password hash, a TOTP secret, a recovery code or its digest, a
// session token or its hash, or an invite token or its hash. Two admins hold every kind of secret;
// one signs in for real and calls every operation of the admin document, reads with real ids and
// writes in a refused or harmless form, and the sign-in, step-up and invite steps are called both
// right and wrong. Every status, header and body is searched for every secret in every encoding
// the API could print it in. The only place a secret may travel is the session's own Set-Cookie
// on the steps that issue it, and there it must be HttpOnly.

const url = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
// MOD-05-API-03a clean-up only: the scan member's consent records are append-only, so they go
// with the owner login and the triggers off for the statement.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const PASSWORD = 'a long synthetic passphrase for the scan';
const ORIGIN = 'http://localhost:5173';
const breach = { isBreached: () => Promise.resolve(false) };

/** One HTTP answer as the scanner sees it. */
export interface Answer {
  route: string;
  status: number;
  headers: Headers;
  body: string;
  /** The steps that issue a session: their own Set-Cookie may carry the token. */
  issuesCookie?: boolean;
}

/** Every text form a stored byte value could be printed in. */
const byteForms = (bytes: Uint8Array): string[] => {
  const buffer = Buffer.from(bytes);
  const hex = buffer.toString('hex');
  return [
    hex,
    hex.toUpperCase(),
    `\\x${hex}`,
    buffer.toString('base64'),
    buffer.toString('base64url'),
    Array.from(bytes).join(','),
  ];
};

/**
 * What the scanner finds in one answer: `route: label` per secret seen, and a Set-Cookie that is
 * not HttpOnly on a step that issues one. Exported for the test that proves it finds a secret.
 */
export const leaksIn = (answer: Answer, needles: ReadonlyMap<string, string[]>): string[] => {
  const found: string[] = [];
  const headerText: string[] = [];
  answer.headers.forEach((value, name) => {
    if (name.toLowerCase() === 'set-cookie') return;
    headerText.push(`${name}: ${value}`);
  });
  for (const cookie of answer.headers.getSetCookie()) {
    const value = cookie.split(';')[0]?.split('=').slice(1).join('=') ?? '';
    if (answer.issuesCookie) {
      if (value && !/;\s*HttpOnly/i.test(cookie)) {
        found.push(`${answer.route}: a Set-Cookie without HttpOnly`);
      }
    } else {
      headerText.push(`set-cookie: ${cookie}`);
    }
  }
  const text = `${headerText.join('\n')}\n${answer.body}`;
  for (const [label, forms] of needles) {
    if (forms.some((form) => form.length >= 8 && text.includes(form))) {
      found.push(`${answer.route}: ${label}`);
    }
  }
  return found;
};

const CONFIG_WRITE =
  'a MOD-02 configuration write: its answer carries no admin, session, factor, approval or recovery data (P-0219 review ruling); it answers here with its validation or precondition problem';

const A13_WRITE =
  'a MOD-04 A13 decision: it needs a member’s media or prompt answer waiting in a review queue, which the scan does not create; its answer carries media, case and answer fields only, never admin, session or factor data (MOD-04’s own tests drive each to success); it answers here with 404';

const A18_WRITE =
  'a MOD-12 A18 group action: it needs a group within the admin’s scope, which the scan does not create; its answer carries group fields and counts only, never admin, session or factor data, nor a message body (MOD-12’s own tests drive each to success: groups-admin.integration.test.ts); it answers here with 404';

const A14_WRITE =
  'a MOD-09 A14 case write: it needs a report, escalation or rule-hit case in a queue, which the scan does not create; its answer carries case, member-reference and admin display-name fields only, never session, factor or credential data (MOD-09’s own tests drive each to success); it answers here with 404';
const A17_WRITE =
  'a MOD-09 A17 write: a related-account review needs an identity link, and a device ban or unban a device the reputation tables hold, neither of which the scan creates; its answer carries link, member-reference or approval fields only, never admin, session or factor data (MOD-09-API-09b’s own tests drive each to success); it answers here with 404';
const A14_REPORT_WRITE =
  'a MOD-09 A14 report write or evidence open: it needs a member’s report, which the scan does not create; its answer carries report, case and frozen-evidence fields only, never admin, session or factor data (MOD-09-API-07’s own tests drive each to success); it answers here with 404';

const A17_RULE_WRITE =
  'a MOD-09 A17 rule write: a change needs a valid rule, If-Match on its version and the approval engine (it answers 202 only to a well-formed request), and the test panel needs a stored rule (404 here); their answers carry rule, approval and count fields only, never session, factor or credential data (MOD-09’s own tests drive each to success)';
const CATALOGUE_WRITE =
  'a MOD-09 A17 reason-code or A14 macro write: it needs a valid body (catalogue copy keys, an active reason code), If-Match on the row and, for a reason code, the approval engine; its answer carries reason, macro and approval fields only, never session, factor or credential data (MOD-09’s own tests drive each to success)';
const A16_WRITE =
  'a MOD-09 A16 write: an appeal needs a member’s sanction and appeal, which the scan does not create (404), and a ladder change needs If-Match with the stored version (428); their answers carry appeal, ladder and approval fields only, never session, factor or credential data (MOD-09’s own tests drive each to success)';

const LEGAL_WRITE =
  'a MOD-16 legal write: a draft needs a valid body (kind, a two-part version, locale, title, Markdown body), a change needs If-Match on the row and a draft, a native review needs a pcm or fr draft, and publishing files an approval request for a draft that passes the publish checks; the scan sends none of these; their answers carry legal-document and approval fields only, never session, factor or credential data (MOD-16-API-01’s and MOD-16-API-01b’s own tests drive each to success)';
const HELP_ADMIN_WRITE =
  'a help, macro or workflow write needs a reason and its fields in the body, which the scan’s empty body does not carry (422), and an existing category, article or macro; the help-admin integration test proves the 2xx (MOD-14-API-04)';
const A28_WRITE =
  'a MOD-15 A28 page, section or block write: a create needs a full body and every other write an existing page or block with its ETag, which the scan does not build; its answer carries content and workflow fields only, never session, factor or credential data (MOD-15-API-02’s own tests drive each to success); it answers here with 422 or 428';
const A28_SETTINGS_WRITE =
  'a MOD-15 A28 settings or redirect write: it needs a value or redirect body and, to change a row, its ETag, which the scan does not build; its answer carries setting, redirect and approval fields only, never session, factor or credential data (MOD-15-API-04’s own tests drive each to success); it answers here with 422 or 428';
const A29_COLLECTION_WRITE =
  'a MOD-15 A29 collection write (P-0854): an FAQ, press item or journal article needs a full body to be created and an existing row with its ETag for every other write, a link check a coverage item with its URL, a category or author edit an existing row with its ETag, none of which the scan sends or creates; their answers carry content, workflow, link-check, category and author fields only, never session, factor or credential data (cms/collections.integration.test.ts drives each to success); it answers here with 422 or 428';
const A29_COLLECTION_WRITES = Object.fromEntries([
  ...(['faqs', 'press', 'journal/articles'] as const).flatMap((kind) => [
    [`POST /cms/${kind}`, A29_COLLECTION_WRITE],
    [`PATCH /cms/${kind}/{id}`, A29_COLLECTION_WRITE],
    ...[
      'submit',
      'approve',
      'return',
      'publish',
      'schedule',
      'unpublish',
      'archive',
      ...(kind === 'press' ? [] : ['native-review']),
    ].map((step) => [`POST /cms/${kind}/{id}/${step}`, A29_COLLECTION_WRITE]),
    [`POST /cms/${kind}/{id}/revisions/{rev}/restore`, A29_COLLECTION_WRITE],
  ]),
  ['POST /cms/press/{id}/link-check', A29_COLLECTION_WRITE],
  ['PATCH /cms/journal/categories/{id}', A29_COLLECTION_WRITE],
  ['POST /cms/authors', A29_COLLECTION_WRITE],
  ['PATCH /cms/authors/{id}', A29_COLLECTION_WRITE],
  [
    'POST /cms/preview-links',
    'a MOD-15 preview link (P-0856): it needs a reason, an item type, an id and a locale in the body, which the scan does not send, and an existing item; its answer carries the signed token, its path and expiry only, never session, factor or credential data (cms/publishing.integration.test.ts drives it to success); it answers here with 422',
  ],
]);
const A29_STORY_WRITE =
  'a MOD-15 A29 story, job or investor-document write (P-0855): a create needs a full body and every other write an existing row with its ETag, a withdrawal an existing story and a finance sign-off an investor document with figures, none of which the scan sends or creates; their answers carry content, workflow, consent-status and sign-off fields only, never session, factor, credential or partner email data (cms/stories-careers-investors.integration.test.ts drives each to success); it answers here with 403, 422 or 428';
const A29_STORY_PHOTO_WRITE =
  'a MOD-15 A29 story photo write (P-1187): a promotion needs a reason, the third-parties tick, a story with its ETag and clean story_photo uploads of its share, and a removal a photo promoted for an unpublished story, none of which the scan sends or creates; their answers carry story and media library fields only, never a stored key, a hash, a partner email or session, factor or credential data (cms/story-photos.integration.test.ts drives each to success); it answers here with 403, 422 or 428';
const A29_STORY_WRITES = Object.fromEntries([
  ...(['stories', 'careers', 'investors'] as const).flatMap((kind) => [
    [`POST /cms/${kind}`, A29_STORY_WRITE],
    [`PATCH /cms/${kind}/{id}`, A29_STORY_WRITE],
    ...[
      'submit',
      'approve',
      'return',
      'publish',
      'schedule',
      'unpublish',
      'archive',
      ...(kind === 'stories' ? ['native-review'] : []),
    ].map((step) => [`POST /cms/${kind}/{id}/${step}`, A29_STORY_WRITE]),
    [`POST /cms/${kind}/{id}/revisions/{rev}/restore`, A29_STORY_WRITE],
  ]),
  ['POST /cms/stories/{id}/withdraw', A29_STORY_WRITE],
  ['POST /cms/investors/{id}/finance-signoff', A29_STORY_WRITE],
  // P-1187: a promotion needs a reason, the tick, uploads and a story with its ETag; a removal a
  // promoted photo of an unpublished story. The scan creates none of them.
  ['POST /cms/stories/{id}/photos', A29_STORY_PHOTO_WRITE],
  ['DELETE /cms/stories/{id}/photos/{mediaId}', A29_STORY_PHOTO_WRITE],
]);
const A28_WRITES = Object.fromEntries(
  (['pages', 'blocks'] as const).flatMap((kind) => [
    [`POST /cms/${kind}`, A28_WRITE],
    [`PATCH /cms/${kind}/{id}`, A28_WRITE],
    ...[
      'submit',
      'approve',
      'return',
      'publish',
      'schedule',
      'unpublish',
      'archive',
      'native-review',
    ].map((step) => [`POST /cms/${kind}/{id}/${step}`, A28_WRITE]),
    [`POST /cms/${kind}/{id}/revisions/{rev}/restore`, A28_WRITE],
  ]),
);
const A28_MEDIA_WRITE =
  'a MOD-15 A28 media library write (P-0769): an upload URL needs a reason, the item’s rule 6 fields and the cms.media limits, a complete needs an uploading item with its file in storage, and an edit needs an existing item with its ETag, none of which the scan sends or creates; their answers carry media fields, usage and a presigned PUT only, never a stored key, a hash or session, factor or credential data (cms/media.integration.test.ts drives each to success); it answers here with 422, 428 or 503 (no storage)';
const A18_MEETUP_WRITE =
  'a MOD-13 A18 write (P-0849): an event cancel needs a group meet-up the scan does not create (404), a venue add needs a reason and a venue body the scan does not send (422), and a venue edit an If-Match and an existing venue (428 or 404); their answers carry event and venue fields only (a venue is a public place), never session, factor or credential data (meetups/admin-events.integration.test.ts drives each to success)';
const A35_WRITE =
  'a MOD-18 A35 research write (P-0954): each needs a reason and a body the scan does not send (422), or a study, participant, session or finding the scan does not create (404); their answers carry study, task, pseudonymous participant, session and finding fields only, never session, factor or credential data (research/research.integration.test.ts drives each to success)';
const A34_WRITE =
  'a MOD-18 A34 report or schedule write (P-0955): each needs a body the scan does not send (422), or a report or schedule the scan does not create (404); their answers carry report and schedule fields (a tab, its filters, admin ids, a calendar) only, never session, factor or credential data (analytics-reports/reports.integration.test.ts drives each to success)';
const A15_WRITE =
  'a MOD-13 A15 desk write: it needs a member’s open safety escalation, which the scan does not create; its answer is the queue row (no name, number, place, admin, session or factor data), and MOD-13’s own tests drive each to success (meetups/escalations.integration.test.ts); it answers here with 404';

const ERASE_NOW_WRITE =
  'a MOD-16 erase-now request: it needs a reason and a member with no legal hold, and files an approval request under users.erase; the scan sends neither; its answer carries approval fields only, never session, factor or credential data (MOD-16-API-04’s own tests drive it to success)';
const DETECTION_WRITE =
  'a MOD-17 detection write: proposing or dismissing needs a detection, which only the detection job creates and the scan does not; a proposal answers 202 with the approval id only, a dismissal the detection with its subject (a prefix or a hash, never an address)';
const IP_RULE_WRITE =
  'a MOD-17 IP rule write: each files an approval request under security.ip_lists (step-up, a second holder approves), and a change needs a rule the scan does not create; the request answers 202 with the approval id only, never the network';
const LEGAL_HOLD_WRITE =
  'a MOD-16 legal-hold write: placing needs a reason, a future review date and an existing subject, and releasing needs a live hold, none of which the scan sends or creates; each files an approval request under privacy.legal_holds and its answer carries approval fields only, never session, factor or credential data (MOD-16-API-05a’s own tests drive each to success)';
const PRIVACY_REQUEST_WRITE =
  'a MOD-16 privacy request write: logging one needs a kind, a source and a member or address, and the other writes need an open request, none of which the scan sends or creates; their answers carry the request row, its address always masked, never session, factor or credential data (MOD-16-API-05b’s own tests drive each to success); it answers here with 404 or 422';
const PRIVACY_EVIDENCE_WRITE =
  'a MOD-16 privacy evidence write (P-0759): an upload needs an open privacy request and the evidence upload limits, a complete needs an upload in quarantine, neither of which the scan creates; their answers carry the evidence id, type, size and state, a presigned PUT, never a stored key, a hash, a download link or session, factor or credential data (privacy/privacy-evidence.integration.test.ts drives each to success); it answers here with 404 or 503';
const A36_EXPORT_WRITE =
  'a MOD-16 A36 export write: creating one needs a privacy request of kind access or export naming a member, and a retry needs a failed export, neither of which the scan creates; their answers carry export and request-reference fields only, never the storage key or session, factor or credential data (MOD-16-API-03’s own tests drive each to success); it answers here with 404';

const A29_WRITE =
  'a MOD-15 A29 waitlist write: every one needs a reason in its body, the export and the launch message a format or a live city and a second admin, and an invite or a revoke a confirmed entry or a sent invite, none of which the scan sends or creates; their answers carry approval, invite and entry-reference fields only, never an address, an invite code or session, factor or credential data (MOD-15-API-08b’s own tests drive each to success: waitlist/waitlist-admin.integration.test.ts); it answers here with 422';

const TEST_DESTINATION_WRITE =
  "a MOD-11 test destination write (P-1423): each sets, confirms or removes the caller's own push token or SMS number and needs a token, a number or the one-time code sent to it, none of which the scan sends; their answers carry the caller's destinations masked, never a token or number in full, the code or session, factor or credential data (notifications/test-destinations.integration.test.ts drives each to success); it answers here with 422 or 410";

/**
 * The write operations the scan does not drive to a 2xx, each with the reason. The gate checks
 * that exactly these, and no other write, never answered 2xx: a new operation, or a write that
 * stops succeeding, fails the gate until it is driven to success or named here.
 */
export const NO_SUCCESS: Record<string, string> = {
  'PUT /me/test-destinations/push': TEST_DESTINATION_WRITE,
  'PUT /me/test-destinations/sms': TEST_DESTINATION_WRITE,
  'POST /me/test-destinations/sms/verify': TEST_DESTINATION_WRITE,
  'DELETE /me/test-destinations/{channel}': TEST_DESTINATION_WRITE,
  'POST /members/{id}/restrictions/{rid}/lift':
    'a MOD-05 lift: it needs the id of a sanction the scan creates in the same run, which the static list cannot name; its answer has the shape of the create, which the scan drives to success, and carries no admin, session or factor data; it answers here with 404',
  'POST /members/{id}/bans/{rid}/lift':
    'a MOD-05 unban: it needs an executed ban, which a second admin must approve; the scan asks for a ban and approves none; it answers here with 404',
  'POST /members/{id}/suspensions/{rid}/lift':
    'a MOD-05 lift: as the restriction lift; it answers here with 404',
  'POST /billing/webhooks/{id}/replay':
    'needs a failed, signed billing webhook event; the scan stores none (MOD-10-API-10b, proved in admin-billing.integration.test.ts)',
  'POST /billing/drift/{user_id}/resync':
    'needs a member id; the scan names no member, so it is 404 (MOD-10-API-10b, proved in admin-billing.integration.test.ts)',
  'POST /billing/reconciliation/items/{id}/explain':
    'needs an open reconciliation difference; the scan stores none (MOD-10-API-10b, proved in admin-billing.integration.test.ts)',
  ...Object.fromEntries(
    ['cancel', 'resume', 'pause', 'unpause', 'change'].map((action) => [
      `POST /billing/subscriptions/{id}/${action}`,
      'an A19 subscription action (P-0875): billing.subscriptions needs a recent re-authentication, which the scan does not perform, and a web subscription the scan does not create; its answer carries the subscription id, the action and the hand-off id only; proved in subscription-actions.integration.test.ts',
    ]),
  ),
  'POST /prices':
    'A21 change (MOD-10-API-10c): plans.manage needs a recent re-authentication, which the scan does not perform; proved in admin-billing.integration.test.ts',
  'POST /prices/{id}/close':
    'A21 change (MOD-10-API-10c): plans.manage needs a recent re-authentication, which the scan does not perform; proved in admin-billing.integration.test.ts',
  'PUT /entitlements/matrix':
    'A21 change (MOD-10-API-10c): plans.manage needs a recent re-authentication, which the scan does not perform; proved in admin-billing.integration.test.ts',
  'POST /billing/payouts/import':
    'A23 payouts import (P-0876): it needs a canonical payouts CSV of one provider and a reason, which the scan does not send; its answer is a provider and four counts, never admin, session or factor data; proved in admin-billing.integration.test.ts; it answers here with 422',
  'POST /members/{id}/reverification':
    'A11 "Ask to re-verify" (MOD-06 rule 23, P-0967): it needs a member verified on a Black Badge purchase, which the scan’s member is not; its answer is the request, case and application ids, the member id and the status, never admin, session or factor data; proved in reverification.integration.test.ts; it answers here with 409',
  'POST /billing/exports':
    'A19 export (MOD-10-API-10d): billing.export needs a recent re-authentication, which the scan does not perform; proved in admin-billing.integration.test.ts',
  'POST /offers/{id}/publish':
    'A22 is deferred (OD-01): publishing always answers 409 offers_disabled (MOD-10-API-10a)',
  'POST /support/tickets/{id}/messages':
    'needs a support ticket within scope, which the scan does not make; the support integration test proves the 2xx (MOD-14-API-03)',
  'POST /support/tickets/{id}/notes':
    'needs a support ticket within scope, which the scan does not make; the support integration test proves the 2xx (MOD-14-API-03)',
  'PATCH /support/tickets/{id}':
    'needs a support ticket within scope, which the scan does not make; the support integration test proves the 2xx (MOD-14-API-03)',
  'POST /support/tickets/{id}/merge':
    'needs a support ticket within scope, which the scan does not make; the support integration test proves the 2xx (MOD-14-API-03)',
  'POST /support/tickets/{id}/escalate':
    'needs a support ticket within scope, which the scan does not make; the support integration test proves the 2xx (MOD-14-API-03)',
  'POST /help/categories': HELP_ADMIN_WRITE,
  'PATCH /help/categories/{id}': HELP_ADMIN_WRITE,
  'POST /help/articles': HELP_ADMIN_WRITE,
  'PATCH /help/articles/{id}': HELP_ADMIN_WRITE,
  'POST /help/articles/{id}/submit': HELP_ADMIN_WRITE,
  'POST /help/articles/{id}/native-review': HELP_ADMIN_WRITE,
  'POST /help/articles/{id}/approve': HELP_ADMIN_WRITE,
  'POST /help/articles/{id}/publish': HELP_ADMIN_WRITE,
  'POST /help/articles/{id}/archive': HELP_ADMIN_WRITE,
  'POST /support/macros': HELP_ADMIN_WRITE,
  'PATCH /support/macros/{id}': HELP_ADMIN_WRITE,
  'DELETE /support/macros/{id}': HELP_ADMIN_WRITE,
  'POST /billing/refunds':
    'needs a paid transaction of a member the scan made, which it does not make; the refunds integration test proves the 202 (MOD-10-API-08a)',
  'POST /billing/refunds/{id}/retry':
    'needs a failed refund of a paid transaction, which only billing.sync records; the refunds integration test proves the 202 and the approval (P-0939)',
  'POST /billing/disputes/{id}/accept':
    'needs an open dispute, which only billing.disputes_sync writes from Flutterwave; the disputes integration test proves the 202 (MOD-10-API-08b)',
  'POST /billing/disputes/{id}/evidence-pack':
    'needs an open dispute, which only billing.disputes_sync writes from Flutterwave; the disputes integration test proves the 200 (MOD-10-API-08c)',
  'POST /billing/disputes/{id}/submit':
    'needs an open dispute, which only billing.disputes_sync writes from Flutterwave; the disputes integration test proves the 202 (MOD-10-API-08b)',
  'POST /break-glass/close':
    'needs an open break-glass grant on the single break-glass account of the shared database; opening one ends that account’s sessions and opens an incident',
  'POST /members/exports':
    'needs members in the shared database inside the scan admin’s scope, and answers only 202 for an approval request; its own test proves the request and the export (member-directory.integration.test.ts)',
  'POST /feedback/{id}/ticket':
    'needs a feedback row from a member in the scan admin’s scope, which the scan does not write; it answers only { ticket_id }, and its own test proves the open (help-admin.integration.test.ts, P-1323)',
  'POST /exports/{id}/download-link':
    'needs a finished export file, which the export worker builds in object storage; the scan runs no worker',
  'POST /catalogues/prompts': CONFIG_WRITE,
  'PATCH /catalogues/prompts/{id}': CONFIG_WRITE,
  'POST /catalogues/vibes': CONFIG_WRITE,
  'PATCH /catalogues/vibes/{id}': CONFIG_WRITE,
  'POST /catalogues/effects': CONFIG_WRITE,
  'PATCH /catalogues/effects/{id}': CONFIG_WRITE,
  'POST /catalogues/options': CONFIG_WRITE,
  'PATCH /catalogues/options/{id}': CONFIG_WRITE,
  'POST /catalogues/industries': CONFIG_WRITE,
  'PATCH /catalogues/industries/{id}': CONFIG_WRITE,
  'POST /catalogues/languages': CONFIG_WRITE,
  'PATCH /catalogues/languages/{id}': CONFIG_WRITE,
  'POST /catalogues/report-reasons': CONFIG_WRITE,
  'PATCH /catalogues/report-reasons/{id}': CONFIG_WRITE,
  'POST /config/flags': CONFIG_WRITE,
  'PATCH /config/flags/{key}': CONFIG_WRITE,
  'PUT /config/flags/{key}/overrides/{user_id}': CONFIG_WRITE,
  'DELETE /config/flags/{key}/overrides/{user_id}': CONFIG_WRITE,
  'PUT /config/remote/{key}': CONFIG_WRITE,
  'POST /config/app-versions': CONFIG_WRITE,
  'POST /config/maintenance': CONFIG_WRITE,
  'POST /config/maintenance/{id}/cancel': CONFIG_WRITE,
  'POST /templates': CONFIG_WRITE,
  'PATCH /templates/{code}': CONFIG_WRITE,
  'PATCH /security/rate-limits/{key}': CONFIG_WRITE,
  'POST /config/markets/countries': CONFIG_WRITE,
  'PATCH /config/markets/countries/{iso2}': CONFIG_WRITE,
  'POST /config/markets/cities': CONFIG_WRITE,
  'PATCH /config/markets/cities/{id}': CONFIG_WRITE,
  'PATCH /config/markets/languages/{code}': CONFIG_WRITE,
  'PATCH /config/vendors/{vendor}': CONFIG_WRITE,
  'POST /jobs/{name}/run': CONFIG_WRITE,
  'POST /jobs/runs/{id}/retry': CONFIG_WRITE,
  'PUT /i18n/{key}/{locale}': CONFIG_WRITE,
  'POST /i18n/{key}/{locale}/review': CONFIG_WRITE,
  'POST /i18n/publish': CONFIG_WRITE,
  'POST /media/{id}/claim': A13_WRITE,
  'POST /media/{id}/release': A13_WRITE,
  'POST /media/{id}/decide': A13_WRITE,
  'POST /media/bulk-decide': A13_WRITE,
  'POST /prompts/{id}/decide': A13_WRITE,
  'POST /groups/{id}/approve': A18_WRITE,
  'POST /groups/{id}/pause': A18_WRITE,
  'POST /groups/{id}/resume': A18_WRITE,
  'POST /groups/{id}/remove': A18_WRITE,
  'POST /groups/{id}/dismiss-reports': A18_WRITE,
  'POST /groups/{id}/transfer': A18_WRITE,
  'POST /groups/{id}/request-rename': A18_WRITE,
  'POST /groups/{id}/members/{userId}/remove': A18_WRITE,
  'POST /cases/claim-next': A14_WRITE,
  'POST /cases/{id}/claim': A14_WRITE,
  'POST /cases/{id}/release': A14_WRITE,
  'POST /cases/{id}/assign': A14_WRITE,
  'POST /cases/{id}/decide': A14_WRITE,
  'POST /abuse-rules': A17_RULE_WRITE,
  'PATCH /abuse-rules/{id}': A17_RULE_WRITE,
  'POST /abuse-rules/{id}/test': A17_RULE_WRITE,
  'POST /abuse-rules/test':
    'a MOD-09 A17 new-rule dry run (P-1205): it needs a sample, a surface and a whole draft rule in the body, which the scan’s empty body does not carry (422); its answer carries outcomes and live rule keys only, never the sample, session, factor or credential data (safety-rules.integration.test.ts drives it to success)',
  'POST /sanctions/reasons': CATALOGUE_WRITE,
  'PATCH /sanctions/reasons/{code}': CATALOGUE_WRITE,
  'POST /macros': CATALOGUE_WRITE,
  'PATCH /macros/{id}': CATALOGUE_WRITE,
  'DELETE /macros/{id}': CATALOGUE_WRITE,
  // MOD-09-API-06b (P-0490): watch, QA and the age check.
  'PUT /cases/{id}/watch': A14_WRITE,
  'DELETE /cases/{id}/watch': A14_WRITE,
  'POST /cases/{id}/qa': A14_WRITE,
  'POST /cases/{id}/age-check': A14_WRITE,
  'POST /age-checks/{id}/decide': A14_WRITE,
  'POST /age-checks/{id}/document': A14_WRITE,
  'PATCH /risk/identity-links/{id}': A17_WRITE,
  'POST /risk/devices/{hash}/ban': A17_WRITE,
  'POST /risk/devices/{hash}/unban': A17_WRITE,
  'PUT /sanctions/ladder': A16_WRITE,
  'POST /appeals/{id}/claim': A16_WRITE,
  'POST /appeals/{id}/decide': A16_WRITE,
  'POST /appeals/{id}/evidence': A16_WRITE,
  'PATCH /reports/{id}': A14_REPORT_WRITE,
  'POST /reports/{id}/resolve': A14_REPORT_WRITE,
  'POST /reports/{id}/duplicate': A14_REPORT_WRITE,
  'POST /reports/{id}/evidence': A14_REPORT_WRITE,
  // MOD-16-API-01 (P-0575): legal authoring and publication.
  'POST /legal': LEGAL_WRITE,
  'PATCH /legal/{id}': LEGAL_WRITE,
  'POST /legal/{id}/publish': LEGAL_WRITE,
  ...A28_WRITES,
  ...A29_COLLECTION_WRITES,
  ...A29_STORY_WRITES,
  'PUT /cms/pages/{id}/sections': A28_WRITE,
  'DELETE /cms/blocks/{id}': A28_WRITE,
  'PUT /cms/settings/{key}': A28_SETTINGS_WRITE,
  'POST /cms/redirects': A28_SETTINGS_WRITE,
  'POST /cms/media/upload-url': A28_MEDIA_WRITE,
  'POST /cms/media/{id}/complete': A28_MEDIA_WRITE,
  // P-0857: a reprocess needs a reason and a ready item not yet processed (422 here).
  'POST /cms/media/{id}/reprocess': A28_MEDIA_WRITE,
  // P-0859: an application edit needs a reason and If-Match on an existing application; a CV open
  // a reason and a clean CV; the scan creates neither (422, 428 or 404). Their answers carry
  // application fields (the email masked) or a signed download, never session or credential data.
  'PATCH /cms/applications/{id}':
    'a MOD-15 A29 application edit (P-0859): it needs a reason and If-Match on an existing application, which the scan does not create; its answer carries application fields with the email masked (careers.integration.test.ts drives it to success); it answers here with 422 or 428',
  'POST /cms/applications/{id}/cv':
    'a MOD-15 A29 CV open (P-0859): it needs a reason and an application with a clean CV, which the scan does not create; its answer is a signed download and its expiry (careers.integration.test.ts drives it to success); it answers here with 422 or 404',
  // P-0871: a grant needs a reason, a live gated document with a ready file and a field key; a
  // revocation a reason and an existing grant; the scan creates neither (422 or 404). Their answers
  // carry grant fields (no address, no link), never session or credential data.
  'POST /cms/investors/{id}/grants':
    'a MOD-15 A29 investor document grant (P-0871): it needs a reason and a live, gated document with a ready file, which the scan does not create; its answer carries grant fields and never the address or the link (investor-grants.integration.test.ts drives it to success); it answers here with 422 or 404',
  'POST /cms/investors/{id}/grants/{grantId}/revoke':
    'a MOD-15 A29 grant revocation (P-0871): it needs a reason and an existing grant, which the scan does not create; its answer carries grant fields (investor-grants.integration.test.ts drives it to success); it answers here with 422 or 404',
  'PATCH /cms/media/{id}': A28_MEDIA_WRITE,
  'PATCH /cms/redirects/{id}': A28_SETTINGS_WRITE,
  'DELETE /cms/redirects/{id}': A28_SETTINGS_WRITE,
  // MOD-16-API-01b (P-0583): the native review of a pcm or fr draft.
  'POST /legal/{id}/native-review': LEGAL_WRITE,
  // MOD-16-API-04 (P-0624): "Erase now" files an approval request.
  'POST /privacy/deletions/{user_id}/erase-now': ERASE_NOW_WRITE,
  // MOD-16-API-03 (P-0627): A36 Exports.
  'POST /privacy/requests/{id}/export': A36_EXPORT_WRITE,
  'POST /privacy/exports/{id}/retry': A36_EXPORT_WRITE,
  // MOD-16-API-05a (P-0702): legal holds, placed and released through approval requests.
  'POST /privacy/legal-holds': LEGAL_HOLD_WRITE,
  'POST /network/ip-rules': IP_RULE_WRITE,
  'PATCH /network/ip-rules/{id}': IP_RULE_WRITE,
  'POST /network/detections/{id}/propose': DETECTION_WRITE,
  'POST /network/detections/{id}/dismiss': DETECTION_WRITE,
  'PATCH /privacy/legal-holds/{id}': LEGAL_HOLD_WRITE,
  // P-1322 (GAP-MOD16-52): a live hold's new review date, sent for approval.
  'POST /privacy/legal-holds/{id}/review-date': LEGAL_HOLD_WRITE,
  // MOD-16-API-05b (P-0703): the A36 privacy request register.
  'POST /privacy/requests': PRIVACY_REQUEST_WRITE,
  'PATCH /privacy/requests/{id}': PRIVACY_REQUEST_WRITE,
  'POST /privacy/requests/{id}/complete': PRIVACY_REQUEST_WRITE,
  'POST /privacy/requests/{id}/reject': PRIVACY_REQUEST_WRITE,
  'POST /privacy/requests/{id}/withdraw': PRIVACY_REQUEST_WRITE,
  'POST /privacy/requests/{id}/rectify-birth-date': PRIVACY_REQUEST_WRITE,
  'POST /privacy/requests/{id}/evidence/upload-url': PRIVACY_EVIDENCE_WRITE,
  'POST /privacy/requests/{id}/evidence/{evidenceId}/complete': PRIVACY_EVIDENCE_WRITE,
  'POST /privacy/requests/{id}/evidence/{evidenceId}/view': PRIVACY_EVIDENCE_WRITE,
  // P-0713: the reveal needs a reason and a request the scan does not make; it answers 404 or 422,
  // and its own tests check the unmasked answer is no-store and audited.
  'POST /privacy/requests/{id}/reveal': PRIVACY_REQUEST_WRITE,
  'POST /events/{id}/cancel': A18_MEETUP_WRITE,
  'POST /venues': A18_MEETUP_WRITE,
  'PATCH /venues/{id}': A18_MEETUP_WRITE,
  // MOD-18-API-06 (P-0954): A35 research.
  'POST /research/studies': A35_WRITE,
  'PATCH /research/studies/{id}': A35_WRITE,
  'POST /research/studies/{id}/tasks': A35_WRITE,
  'PATCH /research/studies/{id}/tasks/{taskId}': A35_WRITE,
  'POST /research/participants': A35_WRITE,
  'PATCH /research/participants/{id}': A35_WRITE,
  'POST /research/sessions': A35_WRITE,
  'PATCH /research/sessions/{id}': A35_WRITE,
  'PUT /research/sessions/{id}/task-results': A35_WRITE,
  'POST /research/findings': A35_WRITE,
  'PATCH /research/findings/{id}': A35_WRITE,
  'POST /research/studies/{id}/export': A35_WRITE,
  // MOD-18-API-05 (P-0955): A34 saved reports and schedules.
  'POST /analytics/reports': A34_WRITE,
  'PATCH /analytics/reports/{id}': A34_WRITE,
  'DELETE /analytics/reports/{id}': A34_WRITE,
  'POST /analytics/schedules': A34_WRITE,
  'POST /analytics/exports': A34_WRITE,
  'POST /analytics/installs/import': A34_WRITE,
  'PATCH /analytics/schedules/{id}': A34_WRITE,
  'DELETE /analytics/schedules/{id}': A34_WRITE,
  'POST /escalations/{id}/acknowledge': A15_WRITE,
  'PATCH /escalations/{id}': A15_WRITE,
  'POST /escalations/{id}/assign': A15_WRITE,
  'POST /escalations/{id}/reveal': A15_WRITE,
  // MOD-15-API-08b (P-0645): A29 waitlist export, launch message, invite and revoke.
  'POST /cms/waitlist/export': A29_WRITE,
  'POST /cms/waitlist/notify-launch': A29_WRITE,
  'POST /cms/waitlist/{id}/invite': A29_WRITE,
  'POST /cms/beta-invites/{id}/revoke': A29_WRITE,
};

/** One argon2 hash of the test password for every fixture in this file: each hash costs
 * ~130 ms, and no test here tells two records apart by their hash. */
let passwordHashOnce: Promise<string> | undefined;
const sharedPasswordHash = () => (passwordHashOnce ??= hashPassword(PASSWORD));

describe('the secret scanner (P-0219)', () => {
  test('API gate: the scanner finds a secret in a body, a header and a plain Set-Cookie, and an HttpOnly issuing cookie passes', () => {
    const secret = new Uint8Array(randomBytes(20));
    const needles = new Map([['admin_mfa_factors.totp_secret_enc', byteForms(secret)]]);
    const base64 = Buffer.from(secret).toString('base64');
    const quiet = { route: 'GET /x', status: 200, headers: new Headers(), body: '{"ok":true}' };
    expect(leaksIn(quiet, needles)).toEqual([]);
    expect(leaksIn({ ...quiet, body: `{"factor":"${base64}"}` }, needles)).toEqual([
      'GET /x: admin_mfa_factors.totp_secret_enc',
    ]);
    const header = new Headers({ 'x-debug': Buffer.from(secret).toString('hex') });
    expect(leaksIn({ ...quiet, headers: header }, needles)).toHaveLength(1);
    const cookie = new Headers();
    cookie.append('set-cookie', `mm_admin=${base64}; Path=/; HttpOnly`);
    expect(leaksIn({ ...quiet, headers: cookie }, needles)).toHaveLength(1);
    expect(leaksIn({ ...quiet, headers: cookie, issuesCookie: true }, needles)).toEqual([]);
    const open = new Headers();
    open.append('set-cookie', `mm_admin=${base64}; Path=/`);
    expect(leaksIn({ ...quiet, headers: open, issuesCookie: true }, needles)).toEqual([
      'GET /x: a Set-Cookie without HttpOnly',
    ]);
  });
});

describe.skipIf(!url)('no secret in any /admin/v1 response (MOD-01 exit gate item 8)', () => {
  let database: Database;
  let memberDatabase: Database | null = null;
  let app: ReturnType<typeof createApp>;
  let operations: { method: string; template: string }[] = [];
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const admins: string[] = [];
  let roleId = '';
  /** The throwaway roles the writes act on (none is held by the admin who asks). */
  const roleIds: string[] = [];
  const answers: Answer[] = [];
  /**
   * Secret label → every text form of it, and the first answer it applies to. A secret is
   * searched for in every answer from `from` on: a secret the API shows once on purpose (a new
   * authenticator secret, new recovery codes) is searched for in every answer after that one.
   */
  const needles = new Map<string, { forms: string[]; from: number }>();
  /** The test sends of MOD-11-API-04b: recorded here, never delivered. */
  const testEmails = createRecordingSenders();
  const add = (label: string, forms: string[], from = 0) =>
    needles.set(label, { forms: [...(needles.get(label)?.forms ?? []), ...forms], from });

  interface Seeded {
    label: string;
    adminId: string;
    email: string;
    factorId: string;
    secret: Uint8Array;
    codes: string[];
  }
  let a: Seeded;
  let b: Seeded;
  let session = '';
  /** The member whose fields the MOD-05 reveal shows; removed in the scan's `finally`. */
  let memberId = '';
  /** MOD-05-API-03b: the scan member's counterpart in a conversation; removed with it. */
  let peerId = '';
  let ip = 0;
  /** A new documentation-range address per call (the sign-in limits count per address). */
  const from = () => {
    ip += 1;
    return `198.51.${100 + Math.floor(ip / 250)}.${(ip % 250) + 1}`;
  };

  const record = async (route: string, res: Response, issuesCookie = false) => {
    answers.push({
      route,
      status: res.status,
      headers: res.headers,
      body: await res.text(),
      issuesCookie,
    });
    return res;
  };

  /** Sends, records, and gives the status and the parsed body. */
  const call = async (
    route: string,
    method: string,
    path: string,
    cookie: string,
    body?: unknown,
    issuesCookie = false,
    extra: Record<string, string> = {},
  ) => {
    const res = await record(route, await send(method, path, cookie, body, extra), issuesCookie);
    const text = answers.at(-1)!.body;
    return {
      res,
      status: res.status,
      json: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    };
  };

  const send = (
    method: string,
    path: string,
    cookie: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        ...extra,
        'cf-connecting-ip': from(),
        ...(cookie ? { cookie } : {}),
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** The value of the admin session cookie a response sets, or ''. */
  const sessionTokenOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .find((c) => c.startsWith('mm_admin='))
      ?.slice('mm_admin='.length) ?? '';

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .filter((c) => !c.endsWith('='))
      .join('; ');

  const code = (secret: Uint8Array, offset = 0) => totpCode(secret, totpStep(new Date()) + offset);
  const wrongCode = (secret: Uint8Array) =>
    String((Number(code(secret)) + 500_000) % 1_000_000).padStart(6, '0');

  /** An active admin with a password, a confirmed TOTP factor and ten recovery codes. */
  const seed = async (label: string): Promise<Seeded> => {
    const email = `${label}.${run}@1minit.com`;
    const secret = generateTotpSecret();
    const factorId = crypto.randomUUID();
    const passwordHash = await sharedPasswordHash();
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email,
          fullName: 'Synthetic Scanned Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user!.id;
      await tx.insert(adminUserRoles).values({ adminId: id, roleId });
      await tx.insert(adminMfaFactors).values({
        id: factorId,
        adminId: id,
        kind: 'totp',
        label: 'Phone',
        totpSecretEnc: await cipher.encrypt(TOTP_SECRET_COLUMN, factorId, secret),
        confirmedAt: new Date(),
      });
      return id;
    });
    admins.push(adminId);
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    add(`${label}: admin_users.password_hash`, [passwordHash]);
    add(`${label}: the TOTP secret`, [base32Encode(secret), ...byteForms(secret)]);
    codes.forEach((plain, i) => add(`${label}: recovery code ${i + 1}`, [plain]));
    return { label, adminId, email, factorId, secret, codes };
  };

  /** Signs in for real: password, a wrong code, the right code. The session cookie. */
  const signIn = async (who: Seeded) => {
    const first = await record(
      'POST /auth/password',
      await send('POST', '/auth/password', '', { email: who.email, password: PASSWORD }),
      true,
    );
    expect(first.status).toBe(200);
    const pending = cookiesOf(first);
    await record(
      'POST /auth/mfa/totp (wrong code)',
      await send('POST', '/auth/mfa/totp', pending, {
        factor_id: who.factorId,
        code: wrongCode(who.secret),
      }),
    );
    const second = await record(
      'POST /auth/mfa/totp',
      await send('POST', '/auth/mfa/totp', pending, {
        factor_id: who.factorId,
        code: code(who.secret),
      }),
      true,
    );
    expect(second.status).toBe(204);
    const cookie = cookiesOf(second);
    add(`${who.label}: the session token`, [sessionTokenOf(second)]);
    return cookie;
  };

  /** Every stored secret of the scanned admins, read back from the columns that hold them. */
  const storedSecrets = async (ids: string[]) => {
    const users = await database.db
      .select({
        id: adminUsers.id,
        invite: adminUsers.inviteTokenHash,
        password: adminUsers.passwordHash,
      })
      .from(adminUsers)
      .where(inArray(adminUsers.id, ids));
    for (const u of users) {
      if (u.password) add(`${u.id}: admin_users.password_hash`, [u.password]);
      if (u.invite) add(`${u.id}: admin_users.invite_token_hash`, byteForms(u.invite));
    }
    const factors = await database.db
      .select({ id: adminMfaFactors.id, enc: adminMfaFactors.totpSecretEnc })
      .from(adminMfaFactors)
      .where(inArray(adminMfaFactors.adminId, ids));
    for (const f of factors) {
      if (f.enc) add(`${f.id}: admin_mfa_factors.totp_secret_enc`, byteForms(f.enc));
    }
    const recovery = await database.db
      .select({ hash: adminRecoveryCodes.codeHash, adminId: adminRecoveryCodes.adminId })
      .from(adminRecoveryCodes)
      .where(inArray(adminRecoveryCodes.adminId, ids));
    recovery.forEach((r, i) =>
      add(`${r.adminId}: admin_recovery_codes.code_hash ${i + 1}`, byteForms(r.hash)),
    );
    const sessions = await database.db
      .select({ id: adminSessions.id, hash: adminSessions.tokenHash })
      .from(adminSessions)
      .where(inArray(adminSessions.adminId, ids));
    for (const s of sessions) add(`${s.id}: admin_sessions.token_hash`, byteForms(s.hash));
    const attempts = await database.db
      .select({ hash: adminLoginAttempts.emailHash })
      .from(adminLoginAttempts)
      .where(inArray(adminLoginAttempts.adminId, ids))
      .limit(5);
    for (const t of attempts) add('admin_login_attempts.email_hash', byteForms(t.hash));
  };

  /**
   * A value for one path parameter: the scan's real row where it has one, else an unknown value
   * in the parameter's own format, so the answer is a 404 and never a 422.
   */
  const paramValue = (
    template: string,
    name: string,
    real: boolean,
    ids: Record<string, string>,
  ) => {
    // The audit row's `id` is a number; every other `{id}` names a row of another kind. Under
    // `/members/` it is the scan member (MOD-05-API-03a).
    if (real && name === 'id' && template.startsWith('/members/') && ids.member_id) {
      return ids.member_id;
    }
    const own = real && (name !== 'id' || template.startsWith('/audit/')) ? ids[name] : undefined;
    if (own) return own;
    if (name === 'created_at') return '2000-01-01T00:00:00.000Z';
    if (name === 'id') {
      if (template.startsWith('/audit/')) return '9223372036854775807';
      if (template.startsWith('/catalogues/effects')) return 'scan_unknown_effect';
      if (template.startsWith('/catalogues/')) return '32000';
      if (template.startsWith('/config/markets/cities')) return '2000000000';
      return crypto.randomUUID();
    }
    // A language code under `/config/markets/languages`; elsewhere `{code}` is a template's.
    if (name === 'code' && template.startsWith('/config/markets/languages'))
      return real ? 'en' : 'zzz';
    const formats: Record<string, string> = {
      code: 'W99',
      iso2: 'ZZ',
      vendor: 'termii',
      name: 'scan.unknown_job',
      locale: 'en',
      key: 'scan.unknown.key',
      token: crypto.randomUUID(),
      // A17: a device fingerprint hash, 64 lower-case hex characters.
      hash: '0'.repeat(64),
    };
    return formats[name] ?? crypto.randomUUID();
  };

  const fill = (template: string, real: boolean, ids: Record<string, string>) =>
    template.replace(/\{([^}]+)\}/g, (_, name: string) =>
      encodeURIComponent(paramValue(template, name, real, ids)),
    );

  /** Query parameters a read needs to answer at all. */
  const queryFor = (path: string, adminId: string) => {
    const now = new Date();
    const day = new Date(now.getTime() - 86_400_000);
    if (path === '/audit') {
      return `?from=${day.toISOString()}&to=${now.toISOString()}&admin_id=${adminId}`;
    }
    // The sign-in log with its filters (TRX-201): the admin's own steps, with display names.
    if (path === '/admin-login-attempts') {
      return `?from=${day.toISOString()}&to=${now.toISOString()}&admin_id=${adminId}`;
    }
    // Search needs a term of 2 to 100 characters; with no provider registered it answers
    // `{ groups: [] }`, which is still scanned.
    // A23 revenue (MOD-10-API-10a): a range of dates, at most 366 days.
    if (path === '/reports/revenue') {
      return `?from=${day.toISOString().slice(0, 10)}&to=${now.toISOString().slice(0, 10)}`;
    }
    // MOD-17-API-03a (P-0844): the network reads take a range (at most network.max_range_days).
    // GAP-MOD17-02 (P-1474): the edge traffic takes the same range.
    if (
      path === '/network/rollups' ||
      path === '/network/samples' ||
      path === '/network/edge-traffic'
    ) {
      return `?from=${day.toISOString()}&to=${now.toISOString()}`;
    }
    if (path === '/network/top') {
      return `?dimension=ip_prefix&from=${day.toISOString()}&to=${now.toISOString()}`;
    }
    if (path === '/search') return '?q=scan';
    // A35 research lists are read per study (P-0954); an unknown study answers 404.
    if (
      path === '/research/participants' ||
      path === '/research/sessions' ||
      path === '/research/findings'
    ) {
      return `?study_id=${crypto.randomUUID()}`;
    }
    if (path === '/saved-views') return '?module=A98';
    // A17 related accounts are read per member; an unknown member answers 404.
    if (path === '/risk/identity-links') return `?user_id=${crypto.randomUUID()}`;
    // MOD-16-API-02 (P-0592): A36 Consents of the scan member, whose consent record carries an
    // address and a user agent that are needles (masked in the answer).
    if (path === '/privacy/consents') return memberId ? `?user_id=${memberId}` : '';
    // MOD-16-API-03 (P-0627): A36 Exports, ready rows first among them the scan member's, whose
    // storage key is a needle.
    if (path === '/privacy/exports') return '?status=ready&limit=100';
    // A rotation week's Monday and a city id; with no turns there the list is empty or a 404.
    if (path === '/spotlight') return '?week=2026-12-14&city_id=1';
    // The A34 analytics tabs (MOD-18-API-04b, P-0607) read a range of UTC days (rule 15: at most 90).
    // The A33 overview (MOD-18-API-03, P-0970) reads the same kind of range.
    if (path.startsWith('/analytics/') || path === '/overview') {
      return `?from=${day.toISOString().slice(0, 10)}&to=${now.toISOString().slice(0, 10)}`;
    }
    if (path === '/config/app-versions/preview') {
      return '?platform=ios&min_supported=1.0.0&latest=1.0.0';
    }
    return '';
  };

  /** An admin row with no factor, for the writes that need a given status or lock. */
  const plainAdmin = async (label: string, values: Partial<typeof adminUsers.$inferInsert>) => {
    const invitedOnly = values.status === 'invited';
    const passwordHash = invitedOnly ? null : await sharedPasswordHash();
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Scanned Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
          ...(passwordHash ? { passwordHash, passwordSetAt: new Date() } : {}),
          ...values,
        })
        .returning({ id: adminUsers.id }),
    );
    admins.push(row!.id);
    return row!.id;
  };

  /** A custom role with one permission; `archived` makes it a retired role. */
  const throwawayRole = async (tag: string, archived = false) => {
    const id = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `scan_${tag}_${letters}`,
          name: `Scan ${tag} ${letters}`,
          description: 'A throwaway role for the no-secrets scan',
          ...(archived ? { archivedAt: new Date() } : {}),
        })
        .returning({ id: adminRoles.id });
      await tx
        .insert(adminRolePermissions)
        .values({ roleId: role!.id, permissionKey: 'users.read' });
      return role!.id;
    });
    roleIds.push(id);
    return id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    if (memberUrl) {
      memberDatabase = createDatabase({
        url: memberUrl,
        surface: 'member',
        appEnv: 'local',
        max: 2,
      });
    }
    const access = createAdminAccess({
      appEnv: 'local',
      database,
      signIn: {
        state: createMemorySignInState(),
        cipher,
        passkeys: createPasskeyVerifier(ORIGIN),
        breach,
        passwordFloorMs: 0,
      },
    });
    // The approval executors the API registers at start (main.ts), so every request is accepted.
    registerConfigExecutors(access.approvalRegistry);
    registerPlatformExecutors(access.approvalRegistry);
    registerCatalogueExecutors(access.approvalRegistry);
    // MOD-05-API-06: the scan asks for a ban and a duplicate resolution; nothing is approved.
    registerMemberAdminExecutors(access.approvalRegistry, {
      sessions: createSessionTokens({ database, redis: {} as never, access: {} as never }),
      deny: { deny: () => Promise.resolve() },
      signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
      billing: noopBillingPort,
      logger: { warn: () => undefined },
      appEnv: 'local',
    });
    registerTemplateExecutors(access.approvalRegistry);
    registerBroadcastExecutors(access.approvalRegistry);
    registerRiskExecutors(access.approvalRegistry);
    // Every permission, through a test role: no `super_admin` grant (its holders are counted).
    roleId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `scan_${letters}`,
          name: `Scan ${letters}`,
          description: 'Every permission, for the no-secrets scan',
        })
        .returning({ id: adminRoles.id });
      await tx.execute(
        sql`INSERT INTO admin_role_permissions (role_id, permission_key)
            SELECT ${role!.id}::uuid, key FROM admin_permissions`,
      );
      return role!.id;
    });
    a = await seed('scan-a');
    b = await seed('scan-b');
    const base = testAppDeps();
    // The sign-in steps refuse without `admin.login`; generous here, the scan is not a limit test.
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'admin.login',
          scope: 'account_ip',
          maxRequests: 1_000,
          windowSeconds: 900,
          lockoutSeconds: 1800,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const surfaces = {
      ...base.surfaces,
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      idempotency: createMemoryIdempotencyStore(),
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: {
        readMe: access.readMe,
        signIn: access.signIn!,
        approvals: access.approvals,
        rbac: access.rbac,
        auditLog: access.auditLog,
        exports: access.exports,
        adminDirectory: access.adminDirectory,
        adminDevices: access.adminDevices,
        breakGlass: access.breakGlass,
      },
      notificationTemplates: {
        repository: createTemplateRepository(database),
        // MOD-11-API-04b: preview and the e-mail test send, through a sender that records.
        preview: createTemplatePreview({
          database,
          email: testEmails.email,
          links: { site: undefined, console: undefined },
          icuCheck: (value) => {
            const problem = icuProblem(value);
            return problem?.code === 'icu_syntax'
              ? { message: problem.message, line: problem.line, column: problem.column }
              : null;
          },
        }),
        // P-1423: the caller's own test destinations, read through the scan like every answer.
        testDestinations: {
          store: createTestDestinationStore({ database, cipher }),
          pending: redisPendingTestCodes({
            set: () => Promise.resolve('OK'),
            get: () => Promise.resolve(null),
            del: () => Promise.resolve(0),
            incr: () => Promise.resolve(1),
            expire: () => Promise.resolve(1),
          }),
          sms: testEmails.sms,
          hasher: argon2CodeHasher,
          codeText: () => Promise.resolve(null),
        },
      },
      notificationLogs: createDeliveryLogs({ database }),
      memberAdmin: {
        reveals: createMemberReveals({ store: createRevealStore(database) }),
        directory: createMemberDirectory(database),
      },
      member360: {
        reads: createMember360Store(database),
        rowReveals: createRowReveals({ store: createRowRevealStore(database) }),
      },
      notificationBroadcasts: { repository: createBroadcastRepository(database) },
      notificationAnnouncements: { repository: createAnnouncementRepository(database) },
      configAdmin: {
        repository: createConfigAdminRepository(database),
        dropFlagCache: () => Promise.resolve(),
      },
      platformAdmin: { repository: createPlatformAdminRepository(database) },
      catalogues: { repository: createCatalogueRepository(database) },
      // MOD-14-API-03: the support inbox on the real store; the member is never told here.
      adminSupport: {
        store: postgresAdminSupportStore(database, {
          announcer: {
            inTransaction: () => Promise.resolve(),
            afterCommit: () => Promise.resolve(),
          },
        }),
        scopesOf: () => Promise.resolve([{ kind: 'global' as const, value: null }]),
      },
      // MOD-14-API-04: help centre, support macros and feedback on the real stores.
      adminHelp: {
        help: postgresAdminHelpStore(database),
        macros: postgresSupportMacroStore(database),
        feedback: postgresFeedbackStore(database),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      adminRefunds: postgresRefundReads(database),
      adminDisputes: postgresDisputeStore(database),
      spotlight: {
        admin: postgresSpotlightAdmin(database),
        scopesOf: (adminId: string) => adminScopes(database, adminId, SPOTLIGHT_PERMISSION),
      },
      console: { repository: createConsoleRepository(database) },
      // MOD-12-API-09: A18 Groups on the real store (no frames: nobody is connected).
      // MOD-10-API-10a: the admin billing reads, scanned like every other read.
      adminBilling: createAdminBillingStore(database),
      adminBillingWrites: createAdminBillingWrites(database),
      payouts: createPayouts(database),
      adminGroups: {
        groups: createGroupsAdmin({
          store: postgresGroupsAdminStore(database),
          publish: () => Promise.resolve(),
          logger: base.logger,
          flags: { isOn: () => Promise.resolve(true) },
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-05-API-04: the member actions, against the scan's synthetic member (revocation only
      // touches rows, so the token side needs no keys or Redis).
      memberBans: { scope: postgresMemberScope(database) },
      memberActions: createMemberActions({
        store: postgresMemberActionStore({
          database,
          sessions: createSessionTokens({ database, redis: {} as never, access: {} as never }),
        }),
        scope: postgresMemberScope(database),
        sessions: { deny: () => Promise.resolve() },
        signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
        billing: noopBillingPort,
        logger: { warn: () => undefined },
      }),
      // MOD-05-API-05: sanctions against the same synthetic member.
      memberSanctions: createSanctions({
        store: postgresSanctionStore({
          database,
          revoker: createSessionTokens({ database, redis: {} as never, access: {} as never }),
        }),
        scope: postgresMemberScope(database),
        durations: () => Promise.resolve({}),
        denyList: { deny: () => Promise.resolve() },
        billing: noopBillingPort,
        signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
      }),
      // MOD-04-API-05: A13 on the real store; config at its fallbacks, no stream, no storage.
      mediaModeration: {
        moderation: createModerationModule({
          database,
          config: {
            getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
          } as never,
          appEnv: 'local',
          logger: base.logger,
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-09-API-09: A17 rules on the real store.
      safetyRules: createSafetyRulesModule({ database, logger: base.logger }),
      // MOD-09-API-09c: A17 reason codes and A14 safety macros on the real store.
      safetyCatalogue: createSafetyCatalogueModule({ database }),
      // MOD-09-API-08: the ladder and A16 appeals on the real store; config at its fallbacks.
      safetyLadder: { database },
      safetyAppeals: {
        appeals: createSafetyAppealsModule({
          database,
          config: {
            getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
          } as never,
          registry: createQueueRegistry(),
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-00-ADM-03 (P-0893): A04's queue counts on the real stores.
      queueCounts: {
        database,
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
        appealSlaHours: () => Promise.resolve(48),
      },
      // MOD-09-API-06: A14 cases on the real store; config at its fallbacks, no stream.
      safetyCases: {
        cases: createSafetyCasesModule({
          database,
          config: {
            getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
          } as never,
          scopesOf: (adminId: string, permission: string) =>
            adminScopes(database, adminId, permission),
          registry: createQueueRegistry(),
          logger: base.logger,
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
        // MOD-09-API-06b (P-0490): watch, QA and the age check on the real store.
        caseExtras: createCaseExtras(database),
      },
      // MOD-09-API-09b: the A17 risk views on the real store; config at its fallbacks.
      safetyRisk: {
        risk: postgresSafetyRisk({
          database,
          config: {
            getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
          } as never,
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-15-API-02: A28 pages, sections and blocks on the real store.
      // P-0769: the A28 media library on the real store; no storage, config unset (reads only).
      cms: {
        store: postgresCmsStore(database),
        settings: postgresCmsSettingsStore(database),
        media: createCmsMediaService({
          database,
          config: { get: () => Promise.resolve(null) } as never,
          logger: base.logger,
        }),
        // P-0854: the A29 categories and authors on the real store; the link check never runs
        // (the scan sends no If-Match), so no checker.
        collections: postgresCmsCollectionsStore(database),
        // P-0856: the publish runs list on the real store (no preview secret: a link is 503).
        publishing: postgresPublishingStore(database),
      },
      // MOD-15-API-09a (P-0859): the A29 applications on the real store (no storage: a CV is 503).
      careers: { applications: postgresApplicationsStore(database, null) },
      // MOD-15-API-06 grants (P-0871): the A29 grants on the real store (no field key: a grant is 503).
      investorGrants: {
        grants: postgresGrantsStore({ database, cipher: null, appEnv: 'local' }),
      },
      // MOD-15-API-08b (P-0645): the A29 waitlist on the real store.
      waitlistAdmin: createWaitlistAdminStore(database),
      // MOD-18-API-04b (P-0607): the A34 analytics tabs on the real reads.
      adminAnalytics: {
        analytics: postgresAdminAnalytics(database),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-18-API-03 (P-0970): the A33 overview on the real reads and queue stores.
      adminOverview: {
        reader: readOnlyReader(database),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
        queues: {
          badges: (actor: Parameters<typeof badgeQueueCounts>[1]) =>
            badgeQueueCounts(database, actor),
          reports: (actor: Parameters<typeof reportQueueCounts>[1]) =>
            reportQueueCounts(database, actor),
          escalations: (actor: Parameters<typeof escalationQueueCounts>[1]) =>
            escalationQueueCounts(database, actor),
        },
        approvalsWaiting: (adminId: string) => access.approvals.count(adminId, 'waiting'),
      },
      // MOD-09-API-07: A14 reports on the real store; config at its fallbacks, no signer.
      safetyReports: {
        reports: postgresSafetyReports({
          database,
          config: {
            getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
          } as never,
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-16-API-01 (P-0575): legal authoring on the real store.
      legalDocuments: createLegalRepository(database),
      // MOD-13-API-09: A15 on the real store; events go nowhere.
      safetyDesk: {
        escalations: createEscalations({
          store: postgresEscalationsStore(database),
          events: { created: () => Promise.resolve(), updated: () => Promise.resolve() },
          logger: base.logger,
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-13-API-10a (P-0849): A18 group events and venues on the real store.
      research: postgresResearch(database),
      analyticsReports: postgresAnalyticsReports(database),
      adminEvents: {
        events: postgresAdminEventsStore(database),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
      // MOD-16-API-02 (P-0592): A36 Consents on the real store.
      privacyConsents: createAdminConsentReads(database),
      consentReceiptReads: createAdminConsentReceiptReads(database),
      // MOD-16-API-04 (P-0624): A36 Deletions on the real store.
      privacyDeletions: createAdminDeletionReads(database),
      privacyLegalHolds: createAdminLegalHoldReads(database),
      privacyRequests: createAdminPrivacyRequestStore(database),
      // P-0759: evidence on the real store; no storage, so its writes answer 503 after their checks.
      privacyEvidence: createPrivacyEvidenceService({
        database,
        config: { get: () => Promise.resolve(null) } as never,
        appEnv: 'local',
        logger: base.logger,
      }),
      privacyRetention: createAdminRetentionReads(database),
      // MOD-16-API-03 (P-0627): A36 Exports on the real store; the scan member's export below
      // carries a storage key that no answer may show.
      privacyExports: createAdminExportStore(database),
      // MOD-17-API-05 (P-0656): A32 incidents on the real store; one is opened and contained below.
      networkIncidents: postgresIncidents(database),
      // MOD-17-API-04 (P-0773): IP rules on the real store.
      networkIpRules: createIpRuleReads(database),
      networkDetections: createDetectionStore(database),
      networkTraffic: createTrafficStore(database),
      // MOD-17-API-06 (P-1120): the WAF page on the real store, the placeholder reader and no Redis.
      networkWaf: createWafReads({
        store: createWafStore(database),
        reader: placeholderWafReader('local'),
      }),
      // GAP-MOD17-02 (P-1474): the edge traffic on the placeholder reader (its sample is scanned).
      networkEdge: {
        reads: createEdgeTrafficReads({
          reader: placeholderEdgeTrafficReader('local'),
          routePaths: () => [],
        }),
        maxRangeDays: () => createTrafficStore(database).maxRangeDays(),
      },
      // P-0695 (GAP-MOD05-19): the A11 dialogs' options on the real store.
      memberSanctionOptions: postgresSanctionOptions({
        database,
        scope: postgresMemberScope(database),
        durations: () => Promise.resolve({}),
      }),
      // MOD-06-API-07: A12 on the real store.
      badgeReview: {
        review: createBadgeReviewModule({
          database,
          config: {
            getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
          } as never,
          // This file checks what answers carry, not who is told: no member signal (P-0960).
          signal: { entitlementsChanged: () => Promise.resolve() },
          logger: base.logger,
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
        adminChecks: access.ports,
      },
      ...(memberDatabase
        ? {
            translations: createTranslationsModule({
              adminDatabase: database,
              memberDatabase,
              snapshots: createDirectorySnapshotStore(`/tmp/no-secrets-${run}`),
            }),
          }
        : {}),
    };
    app = createApp({ ...base, surfaces });
    const doc = buildOpenApiDocument({ ...base, surfaces }, 'admin') as {
      paths?: Record<string, Record<string, unknown>>;
    };
    operations = Object.entries(doc.paths ?? {})
      .filter(([path]) => path.startsWith('/admin/v1'))
      .flatMap(([path, item]) =>
        Object.keys(item)
          .filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))
          .map((m) => ({ method: m.toUpperCase(), template: path.slice('/admin/v1'.length) })),
      );

    // `POST /break-glass/activate` needs the database's one `is_break_glass` account, sealed
    // (suspended, with a factor), and no seed makes it. Take the one there or make it, as
    // break-glass.test.ts does, so this test passes alone on a fresh database. A made one carries
    // this run's address, so afterAll strips it like the other admins; the account stays sealed
    // (`uq_one_break_glass` allows one, and break-glass.test.ts leaves it the same way). The
    // activation request is A's, so the scan cancels it with A's other pending requests.
    const [sealed] = await database.db
      .select({ id: adminUsers.id })
      .from(adminUsers)
      .where(eq(adminUsers.isBreakGlass, true));
    await withAdminTx(database, async (tx) => {
      const account =
        sealed?.id ??
        (
          await tx
            .insert(adminUsers)
            .values({
              email: `break-glass.${run}@1minit.com`,
              fullName: 'Synthetic Break Glass Account',
              displayName: 'Break glass',
              status: 'suspended',
              passwordHash: 'synthetic-not-a-real-hash',
              passwordSetAt: new Date(),
              isBreakGlass: true,
            })
            .returning({ id: adminUsers.id })
        )[0]!.id;
      const [factor] = await tx
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(and(eq(adminMfaFactors.adminId, account), isNull(adminMfaFactors.revokedAt)))
        .limit(1);
      if (!factor) {
        // A valid passkey row (the account holds no authenticator app, TRX-123 (8)).
        await tx.insert(adminMfaFactors).values({
          adminId: account,
          kind: 'webauthn',
          label: 'test key',
          webauthnCredentialId: new Uint8Array(randomBytes(16)),
          webauthnPublicKey: new Uint8Array(randomBytes(32)),
          webauthnSignCount: 0,
          confirmedAt: new Date(),
        });
      }
    });
  }, 60_000);

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const made = await tx
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(sql`${adminUsers.email} LIKE ${`%.${run}@1minit.com`}`);
      const ids = [...new Set([...admins, ...made.map((row) => row.id)])];
      if (ids.length > 0) {
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, ids));
        await tx.delete(adminTrustedDevices).where(inArray(adminTrustedDevices.adminId, ids));
        await tx.delete(adminSecurityAlerts).where(inArray(adminSecurityAlerts.adminId, ids));
        await tx.delete(adminNotifications).where(inArray(adminNotifications.adminId, ids));
        await tx.execute(
          sql`DELETE FROM job_run_requests WHERE job_name = 'audit.verify_chain'
               AND requested_by IN (${sql.join(
                 ids.map((id) => sql`${id}::uuid`),
                 sql`, `,
               )})`,
        );
        await tx.execute(
          sql`DELETE FROM admin_saved_views WHERE admin_id IN (${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`,
        );
        await tx
          .update(adminSessions)
          .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
          .where(and(inArray(adminSessions.adminId, ids), isNull(adminSessions.revokedAt)));
      }
      await tx.execute(sql`DELETE FROM users WHERE email = ${`scan.keep.${run}@example.test`}`);
      // MOD-05-API-04's synthetic member stays: its content clear wrote a `moderation_actions`
      // row, which is append-only (a deleted member would null its target). Tagged with the run.
      const roles = [roleId, ...roleIds].filter(Boolean);
      if (roles.length > 0) {
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roles));
        await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roles));
        await tx.delete(adminRoles).where(inArray(adminRoles.id, roles));
      }
    });
    await memberDatabase?.close();
    await database.close();
  });

  test(
    'API gate: no /admin/v1 response carries a password hash, TOTP secret, recovery code, session token or invite token (item 8)',
    () =>
      // It files a real range check and activates break-glass: under the shared lock the worker's
      // run-request and break-glass suites hold, with its pending request gone before letting go.
      withSharedTablesLock(async () => {
        try {
          const REASON = 'a synthetic reason for the scan';
          // One chain check waits at a time (TRX-181): a request left elsewhere would make it a 409.
          await database.db.execute(
            sql`DELETE FROM job_run_requests WHERE job_name = 'audit.verify_chain' AND status = 'pending'`,
          );
          // B signs in too, so lists that show other admins show one with live secrets; B decides.
          const bSession = await signIn(b);
          session = await signIn(a);
          const target = await seed('scan-target');

          // An invited admin: the accept step, right and wrong, and its token in the needles.
          const { token, tokenHash } = newInviteToken();
          const [invited] = await withAdminTx(database, (tx) =>
            tx
              .insert(adminUsers)
              .values({
                email: `scan-invited.${run}@1minit.com`,
                fullName: 'Synthetic Invited Admin',
                displayName: `scan invited ${letters}`.slice(0, 40),
                status: 'invited',
                inviteTokenHash: tokenHash,
                inviteExpiresAt: new Date(Date.now() + 72 * 3_600_000),
              })
              .returning({ id: adminUsers.id }),
          );
          admins.push(invited!.id);
          add('the invite token', [token]);
          add('admin_users.invite_token_hash (invited)', byteForms(tokenHash));
          const accepted = await record(
            'POST /invites/{token}/accept',
            await send('POST', `/invites/${token}/accept`, '', {}),
            true,
          );
          expect(accepted.status).toBe(204);
          add("the invited admin's session token", [sessionTokenOf(accepted)]);
          await record(
            'POST /invites/{token}/accept (used token)',
            await send('POST', `/invites/${token}/accept`, '', {}),
          );

          // Step-up: a wrong code, then a write after the step-up has expired, then a right code.
          await record(
            'POST /auth/step-up (wrong code)',
            await send('POST', '/auth/step-up', session, {
              factor_id: a.factorId,
              code: wrongCode(a.secret),
            }),
          );
          await withAdminTx(database, (tx) =>
            tx
              .update(adminSessions)
              .set({ reauthAt: new Date(Date.now() - 86_400_000) })
              .where(and(eq(adminSessions.adminId, a.adminId), isNull(adminSessions.revokedAt))),
          );
          const stale = await record(
            'POST /admin-sessions/revoke-all (step-up expired)',
            await send('POST', '/admin-sessions/revoke-all', session, {
              admin_id: b.adminId,
              reason: REASON,
            }),
          );
          expect(stale.status).toBe(403);
          const steppedUp = async (who: Seeded, cookie: string) => {
            const res = await call(
              'POST /auth/step-up',
              'POST',
              '/auth/step-up',
              cookie,
              { factor_id: who.factorId, code: code(who.secret, 1) },
              true,
            );
            expect(res.status).toBe(200);
          };
          await steppedUp(a, session);
          await steppedUp(b, bSession);

          // A signs in twice more: with a recovery code, and with a passkey it registers first.
          const passwordStep = async () => {
            const res = await call(
              'POST /auth/password',
              'POST',
              '/auth/password',
              '',
              { email: a.email, password: PASSWORD },
              true,
            );
            expect(res.status).toBe(200);
            return cookiesOf(res.res);
          };
          const byCode = await call(
            'POST /auth/recovery-code',
            'POST',
            '/auth/recovery-code',
            await passwordStep(),
            { code: a.codes[0] },
            true,
          );
          expect(byCode.status).toBe(204);
          add('scan-a: the recovery-code session token', [sessionTokenOf(byCode.res)]);
          const [byCodeSession] = await database.db
            .select({ id: adminSessions.id })
            .from(adminSessions)
            .where(and(eq(adminSessions.adminId, a.adminId), isNull(adminSessions.revokedAt)))
            .orderBy(desc(adminSessions.createdAt))
            .limit(1);
          await call(
            'DELETE /me/sessions/{session_id}',
            'DELETE',
            `/me/sessions/${byCodeSession?.id ?? ''}`,
            session,
          );
          const key = softwareAuthenticator(ORIGIN);
          const registration = await call(
            'POST /me/mfa/webauthn/register/options',
            'POST',
            '/me/mfa/webauthn/register/options',
            session,
            { label: 'Laptop' },
          );
          const registered = await call(
            'POST /me/mfa/webauthn/register/verify',
            'POST',
            '/me/mfa/webauthn/register/verify',
            session,
            key.register(registration.json as { challenge: string }),
          );
          expect(registered.status).toBe(201);
          const pendingPasskey = await passwordStep();
          const request = await call(
            'POST /auth/mfa/webauthn/options',
            'POST',
            '/auth/mfa/webauthn/options',
            pendingPasskey,
            {},
          );
          const byPasskey = await call(
            'POST /auth/mfa/webauthn/verify',
            'POST',
            '/auth/mfa/webauthn/verify',
            pendingPasskey,
            key.assert(request.json as { challenge: string }),
            true,
          );
          expect(byPasskey.status).toBe(204);
          add('scan-a: the passkey session token', [sessionTokenOf(byPasskey.res)]);

          // A second authenticator: its secret is shown once, by the start step, and never again.
          const started = await call(
            'POST /me/mfa/totp/start',
            'POST',
            '/me/mfa/totp/start',
            session,
            {
              label: 'Second phone',
            },
          );
          const newSecret = base32Decode(String(started.json.secret));
          add(
            'scan-a: the second TOTP secret',
            [String(started.json.secret), ...byteForms(newSecret)],
            answers.length,
          );
          const newFactor = String(started.json.factor_id);
          await call('POST /me/mfa/totp/confirm', 'POST', '/me/mfa/totp/confirm', session, {
            factor_id: newFactor,
            code: totpCode(newSecret, totpStep(new Date())),
          });
          await storedSecrets([a.adminId]);
          await call('DELETE /me/mfa/{factor_id}', 'DELETE', `/me/mfa/${newFactor}`, session);

          // New recovery codes: shown once, by the regenerate step, and never again.
          const regenerated = await call(
            'POST /me/recovery-codes/regenerate',
            'POST',
            '/me/recovery-codes/regenerate',
            session,
            {},
          );
          expect(regenerated.status).toBe(200);
          const freshCodes = regenerated.json.codes as string[];
          expect(freshCodes.length).toBeGreaterThan(0);
          const shown = answers.length;
          freshCodes.forEach((plain, i) =>
            add(`scan-a: regenerated recovery code ${i + 1}`, [plain], shown),
          );

          // A's own sessions: keep this one alive, end the others; then a new password.
          await call('POST /auth/keep-alive', 'POST', '/auth/keep-alive', session, {}, true);
          await call(
            'POST /me/sessions/revoke-others',
            'POST',
            '/me/sessions/revoke-others',
            session,
            {},
          );
          await call('POST /me/password', 'POST', '/me/password', session, {
            password: `another long synthetic passphrase ${run}`,
          });

          // The invited admin's sessions: one ended, then all.
          const [invitedSession] = await database.db
            .select({ id: adminSessions.id })
            .from(adminSessions)
            .where(and(eq(adminSessions.adminId, invited!.id), isNull(adminSessions.revokedAt)));
          await call(
            'DELETE /admin-sessions/{session_id}',
            'DELETE',
            `/admin-sessions/${invitedSession?.id ?? ''}`,
            session,
            { reason: REASON },
          );
          await call(
            'POST /admin-sessions/revoke-all',
            'POST',
            '/admin-sessions/revoke-all',
            session,
            {
              admin_id: invited!.id,
              reason: REASON,
            },
          );

          // Admin management, on throwaway admins in the status each write needs.
          const suspended = await plainAdmin('scan-suspended', { status: 'suspended' });
          const pendingInvite = await plainAdmin('scan-pending', {
            status: 'invited',
            inviteTokenHash: newInviteToken().tokenHash,
            inviteExpiresAt: new Date(Date.now() + 72 * 3_600_000),
          });
          const locked = await plainAdmin('scan-locked', {
            lockedUntil: new Date(Date.now() + 3_600_000),
            lockedAt: new Date(),
            failedLogins: 5,
            lockReason: 'failed_logins',
          });
          // MOD-05-API-04: one synthetic member with a profile for the member actions.
          const [scanMember] = await database.db.execute<{ id: string }>(sql`
            INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
            VALUES (${`scan.actions.${run}@example.test`}, 'Scanmember', 'Synthetic', 'active', 10, 'NG')
            RETURNING id::text AS id`);
          const member = scanMember!.id;
          await database.db.execute(sql`
            INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, bio)
            VALUES (${member}::uuid, 'ScanNick', DATE '1995-01-01', 'woman', 'men', 'long_term', 'Scan bio')`);
          // MOD-05-API-06: the account a duplicate request keeps.
          const [scanKeep] = await database.db.execute<{ id: string }>(sql`
            INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
            VALUES (${`scan.keep.${run}@example.test`}, 'Scankeep', 'Synthetic', 'active', 10, 'NG')
            RETURNING id::text AS id`);
          const keep = scanKeep!.id;
          const custom = await throwawayRole('custom');
          const retired = await throwawayRole('retired', true);
          const held = await throwawayRole('held');
          const writes: [string, string, string, string, object][] = [
            [
              'PATCH /admins/{admin_id}',
              'PATCH',
              `/admins/${target.adminId}`,
              session,
              { display_name: 'Scan Renamed' },
            ],
            [
              'POST /admins/{admin_id}/suspend',
              'POST',
              `/admins/${target.adminId}/suspend`,
              session,
              {},
            ],
            [
              'POST /admins/{admin_id}/reset-mfa',
              'POST',
              `/admins/${target.adminId}/reset-mfa`,
              session,
              {},
            ],
            [
              'POST /admins/{admin_id}/deactivate',
              'POST',
              `/admins/${target.adminId}/deactivate`,
              session,
              {},
            ],
            [
              'POST /admins/{admin_id}/reactivate',
              'POST',
              `/admins/${suspended}/reactivate`,
              session,
              {},
            ],
            [
              'POST /admins/{admin_id}/resend-invite',
              'POST',
              `/admins/${pendingInvite}/resend-invite`,
              session,
              {},
            ],
            ['POST /admins/{admin_id}/unlock', 'POST', `/admins/${locked}/unlock`, session, {}],
            [
              'POST /admins/invite',
              'POST',
              '/admins/invite',
              session,
              {
                email: `scan-new.${run}@1minit.com`,
                full_name: 'Synthetic Invited Admin',
                display_name: `scan new ${letters}`.slice(0, 40),
                roles: [{ role_id: custom, scope_kind: 'global' }],
              },
            ],
            [
              'POST /roles',
              'POST',
              '/roles',
              session,
              {
                key: `scan_made_${letters}`,
                name: `Scan made ${letters}`,
                description: 'A role asked for by the no-secrets scan',
                permissions: ['users.read'],
              },
            ],
            [
              'PATCH /roles/{role_id}',
              'PATCH',
              `/roles/${custom}`,
              session,
              { name: `Scan renamed ${letters}` },
            ],
            [
              'PUT /roles/{role_id}/permissions',
              'PUT',
              `/roles/${custom}/permissions`,
              session,
              { permissions: ['users.read', 'users.ban'] },
            ],
            [
              'POST /roles/{role_id}/clone',
              'POST',
              `/roles/${custom}/clone`,
              session,
              {
                key: `scan_copy_${letters}`,
                name: `Scan copy ${letters}`,
                description: 'A copy asked for by the no-secrets scan',
              },
            ],
            ['POST /roles/{role_id}/retire', 'POST', `/roles/${custom}/retire`, session, {}],
            ['POST /roles/{role_id}/restore', 'POST', `/roles/${retired}/restore`, session, {}],
            [
              'POST /grants',
              'POST',
              '/grants',
              session,
              { admin_id: target.adminId, role_id: custom, scope_kind: 'global' },
            ],
            [
              'POST /admin-devices',
              'POST',
              '/admin-devices',
              session,
              {
                mfa_factor_id: String(registered.json.id),
                label: 'Scan laptop',
                platform: 'macos',
              },
            ],
            ['POST /break-glass/activate', 'POST', '/break-glass/activate', session, {}],
            ['POST /matrix/exports', 'POST', '/matrix/exports', session, { format: 'csv' }],
            // P-0529: A23's export, daily totals only.
            [
              'POST /reports/revenue/exports',
              'POST',
              '/reports/revenue/exports',
              session,
              { from: '2026-01-01', to: '2026-01-31', include_sandbox: false, format: 'csv' },
            ],
            [
              'POST /audit/exports',
              'POST',
              '/audit/exports',
              session,
              {
                from: new Date(Date.now() - 86_400_000).toISOString(),
                to: new Date().toISOString(),
                format: 'csv',
              },
            ],
            [
              'POST /audit/chain-runs',
              'POST',
              '/audit/chain-runs',
              session,
              {
                from: new Date(Date.now() - 86_400_000).toISOString(),
                to: new Date(Date.now() - 60_000).toISOString(),
              },
            ],
            [
              'POST /config/vendors/{vendor}/rotate-secret',
              'POST',
              '/config/vendors/termii/rotate-secret',
              session,
              {},
            ],
            ['PATCH /members/{id}', 'PATCH', `/members/${member}`, session, { locale: 'fr' }],
            [
              'POST /members/{id}/nickname/reset',
              'POST',
              `/members/${member}/nickname/reset`,
              session,
              {},
            ],
            [
              'POST /members/{id}/content/clear',
              'POST',
              `/members/${member}/content/clear`,
              session,
              { fields: ['bio'], reason_code: 'harassment' },
            ],
            [
              'POST /members/{id}/profile/hide',
              'POST',
              `/members/${member}/profile/hide`,
              session,
              {},
            ],
            [
              'POST /members/{id}/sessions/revoke',
              'POST',
              `/members/${member}/sessions/revoke`,
              session,
              {},
            ],
            [
              'POST /members/sessions/revoke',
              'POST',
              '/members/sessions/revoke',
              session,
              { member_ids: [member] },
            ],
            [
              'POST /members/{id}/grants',
              'POST',
              `/members/${member}/grants`,
              session,
              { plan: 'premium', ends_at: new Date(Date.now() + 86_400_000).toISOString() },
            ],
            [
              'POST /members/{id}/credits',
              'POST',
              `/members/${member}/credits`,
              session,
              { days: 1, credit_reason: 'goodwill' },
            ],
            // MOD-06 rule 23 (P-0967): A11 "Ask to re-verify" (the scan's member was never
            // verified, so it answers 409; the scan reads the body either way).
            [
              'POST /members/{id}/reverification',
              'POST',
              `/members/${member}/reverification`,
              session,
              { reason_code: 'face_mismatch' },
            ],
            // MOD-05-API-06: asked only (202); the scan approves neither, and cancels them.
            [
              'POST /members/{id}/bans',
              'POST',
              `/members/${member}/bans`,
              session,
              { reason_code: 'harassment' },
            ],
            [
              'POST /members/duplicates/resolve',
              'POST',
              '/members/duplicates/resolve',
              session,
              { keep_id: keep, close_id: member, outcome: 'innocent' },
            ],
            // MOD-05-API-05, last: a suspension ends the member's sessions.
            [
              'POST /members/{id}/restrictions',
              'POST',
              `/members/${member}/restrictions`,
              session,
              { reason_code: 'harassment', duration_hours: 24, reason: 'no-secrets scan' },
            ],
            [
              'POST /members/{id}/suspensions',
              'POST',
              `/members/${member}/suspensions`,
              session,
              { reason_code: 'harassment', days: 7, reason: 'no-secrets scan' },
            ],
          ];
          const asked = new Map<string, string>();
          for (const [route, method, path, cookie, body] of writes) {
            const res = await call(route, method, path, cookie, { ...body, reason: REASON });
            if (typeof res.json.approval_id === 'string') asked.set(route, res.json.approval_id);
          }
          const [vendor] = await database.db
            .select({ ref: vendorSettings.secretRef })
            .from(vendorSettings)
            .where(eq(vendorSettings.vendor, 'termii'));
          if (vendor?.ref) add('vendor_settings.secret_ref (termii)', [vendor.ref]);

          // MOD-11-API-04b: a preview and an e-mail test send of the seeded N39 (e-mail only). The
          // test send goes to the caller's own address; its answer names it masked, never in full.
          // (The address is no needle: the admin reads answer with it on purpose.)
          const n39 = { code: '000000', minutes: 10 };
          expect(
            (
              await call(
                'POST /templates/{code}/preview',
                'POST',
                '/templates/N39/preview',
                session,
                {
                  params: n39,
                  locales: ['en'],
                },
              )
            ).status,
          ).toBe(200);
          const sent = await call(
            'POST /templates/{code}/test-send',
            'POST',
            '/templates/N39/test-send',
            session,
            { locale: 'en', params: n39, reason: REASON },
          );
          expect(sent.status).toBe(202);
          expect(answers.at(-1)!.body).not.toContain(a.email);
          expect(testEmails.emails.map((mail) => mail.to)).toEqual([a.email]);

          // A grant to extend and revoke, a device to revoke and an alert to answer.
          const [grant] = await withAdminTx(database, (tx) =>
            tx
              .insert(adminUserRoles)
              .values({
                adminId: target.adminId,
                roleId: held,
                expiresAt: new Date(Date.now() + 86_400_000),
              })
              .returning({ id: adminUserRoles.id }),
          );
          await call(
            'POST /grants/{grant_id}/extend',
            'POST',
            `/grants/${grant!.id}/extend`,
            session,
            {
              expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
              reason: REASON,
            },
          );
          await call(
            'POST /grants/{grant_id}/revoke',
            'POST',
            `/grants/${grant!.id}/revoke`,
            session,
            {
              reason: REASON,
            },
          );
          const [device] = await withAdminTx(database, (tx) =>
            tx
              .insert(adminTrustedDevices)
              .values({
                adminId: target.adminId,
                label: 'Scan device',
                platform: 'macos',
                mfaFactorId: target.factorId,
                approvedBy: b.adminId,
              })
              .returning({ id: adminTrustedDevices.id }),
          );
          await call(
            'POST /admin-devices/{device_id}/revoke',
            'POST',
            `/admin-devices/${device!.id}/revoke`,
            session,
            { reason: REASON },
          );
          const [alert] = await withAdminTx(database, (tx) =>
            tx
              .insert(adminSecurityAlerts)
              .values({ rule: 'new_network', adminId: a.adminId, ip: '198.51.100.250' })
              .returning({ id: adminSecurityAlerts.id }),
          );
          await call(
            'POST /security-alerts/{alert_id}/respond',
            'POST',
            `/security-alerts/${alert!.id}/respond`,
            session,
            { answer: 'expected', reason: REASON },
          );

          // The A26 suppressions (MOD-11-API-06): search and remove take the address in the body, and
          // neither answer carries it, an id or a hash (GAP-MOD11-23, GAP-MOD11-26).
          // The admin API adds no suppression (its login holds no INSERT since 0363, P-1359): the
          // row is seeded as the migration role.
          const suppressed = `scan.${run}@example.test`;
          {
            const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
            await owner`INSERT INTO email_suppressions (email, reason) VALUES (${suppressed}, 'hard_bounce')`;
            await owner.end();
          }
          const searched = await call(
            'POST /email-suppressions/search',
            'POST',
            '/email-suppressions/search',
            session,
            { email: suppressed },
          );
          expect(searched.status).toBe(200);
          expect(answers.at(-1)!.body).not.toContain(suppressed);
          const unsuppressed = await call(
            'POST /email-suppressions/remove',
            'POST',
            '/email-suppressions/remove',
            session,
            { email: suppressed, reason: REASON },
          );
          expect(unsuppressed.status).toBe(200);
          expect(answers.at(-1)!.body).not.toContain(suppressed);

          // MOD-05-API-01: a reveal of every field of a synthetic member. Its answer carries them
          // on purpose; from the next answer on (the audit log reads among them) none may.
          const pii = {
            email: `scan.member.${run}@example.test`,
            phone: `+234803${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`,
            birthDate: '1994-03-21',
            firstName: `Scanfirst${letters}`,
            lastName: `Scanlast${letters}`,
          };
          memberId = await withAdminTx(database, async (tx) => {
            const [row] = (await tx.execute(sql`
              INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
              VALUES (${pii.email}, ${pii.firstName}, ${pii.lastName}, 'active', 10, 'NG')
              RETURNING id`)) as unknown as { id: string }[];
            await tx.execute(sql`
              INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
              VALUES (${row!.id}::uuid, 'Synthetic', ${pii.birthDate}::date, 'woman', 'men',
                      'long_term')`);
            await tx.execute(sql`
              INSERT INTO phone_numbers (user_id, e164, country, verified_at)
              VALUES (${row!.id}::uuid, ${pii.phone}, 'NG', now())`);
            return row!.id;
          });
          const revealed = await call(
            'POST /members/{id}/pii/reveal',
            'POST',
            `/members/${memberId}/pii/reveal`,
            session,
            {
              fields: ['email', 'phone', 'birth_date', 'first_name', 'last_name'],
              reason: REASON,
            },
          );
          expect(revealed.status).toBe(200);
          expect(revealed.res.headers.get('cache-control')).toBe('no-store');
          add(
            'the revealed member fields',
            [pii.email, pii.phone, pii.birthDate, pii.firstName, pii.lastName],
            answers.length,
          );

          // P-0694 (GAP-MOD05-18): the identifier search takes the e-mail or phone in the body;
          // its answer (checked from here on with the reveal's values) carries neither.
          for (const q of [pii.email, pii.phone]) {
            const found = await call('POST /members/search', 'POST', '/members/search', session, {
              q,
            });
            expect(found.status).toBe(200);
            expect(found.res.headers.get('cache-control')).toBe('no-store');
            expect(answers.at(-1)!.body).toContain(memberId);
          }

          // P-1282 (TRX-1056): global search takes its term in the body; its answer is scanned.
          const globalSearch = await call('POST /search', 'POST', '/search', session, {
            q: 'scan',
          });
          expect(globalSearch.status).toBe(200);
          expect(globalSearch.res.headers.get('cache-control')).toBe('no-store');

          // MOD-05-API-03a: the scan member gets a device, a consent record, a password, a push
          // token, a face template, a liveness session and a precise location. Member 360 reads
          // them all in the loop below (the member's id fills `/members/{id}…`); none of these
          // values may appear in any answer but the row-level reveal of the device address.
          const scan = {
            deviceIp: '102.89.201.77',
            consentIp: '198.18.44.91',
            userAgent: `Mozilla/5.0 (Linux; Android 14) Chrome/120.0.0.0 Mobile scan-${run}`,
            passwordHash: `$argon2id$v=19$m=65536,t=3,p=4$scan${run}$scansynthetichash`,
            pushToken: `ExponentPushToken[scan-${run}-${letters}]`,
            livenessRef: `liveness-scan-${run}-${letters}`,
            templateRef: new Uint8Array(randomBytes(48)),
            fingerprint: new Uint8Array(randomBytes(32)),
            // MOD-16-API-03 (P-0627): the object key of a ready data export; A36 Exports lists the
            // row and must never show it.
            exportKey: `exports/scan-${run}-${letters}-archive.zip`,
          };
          const scanDevice = await withAdminTx(database, async (tx) => {
            const id = sql`${memberId}::uuid`;
            const [device] = (await tx.execute(sql`
              INSERT INTO devices (user_id, fingerprint_hash, platform, last_ip)
              VALUES (${id}, ${Buffer.from(randomBytes(32))}, 'android', ${scan.deviceIp}::inet)
              RETURNING id`)) as unknown as { id: string }[];
            await tx.execute(sql`
              INSERT INTO password_credentials (user_id, password_hash)
              VALUES (${id}, ${scan.passwordHash})`);
            await tx.execute(sql`
              INSERT INTO push_tokens (user_id, device_id, token, platform)
              VALUES (${id}, ${device!.id}::uuid, ${scan.pushToken}, 'android')`);
            await insertFaceTemplateFixture(tx, {
              userId: memberId,
              vendor: 'aws_rekognition',
              sealedRef: scan.templateRef,
              fingerprint: scan.fingerprint,
            });
            await tx.execute(sql`
              INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no)
              VALUES (${id}, 'aws_rekognition', ${scan.livenessRef}, 1)`);
            await tx.execute(sql`
              UPDATE profiles SET location = ST_SetSRID(ST_MakePoint(3.412345, 6.454321), 4326)::geography
               WHERE user_id = ${id}`);
            if (ownerUrl) {
              await tx.execute(sql`
                INSERT INTO consent_records (user_id, kind, action, version, screen_code, ip, user_agent)
                VALUES (${id}, 'terms', 'granted', '0.9', 'C5', ${scan.consentIp}::inet, ${scan.userAgent})`);
              // MOD-16-API-06 (P-0706): a consent receipt for GET /consent-receipts to read.
              await tx.execute(sql`
                INSERT INTO consent_receipts (choices, policy_version, gpc, locale)
                VALUES ('{"analytics": true, "marketing": false}'::jsonb, '1.0', true, 'en')`);
            }
            // Requested the day before: MOD-05-API-03b's tabs (below) file today's export for the same
            // member, and one member files at most one a day (UNIQUE (user_id, requested_on)).
            await tx.execute(sql`
              INSERT INTO data_export_requests (user_id, status, requested_on, ready_at, storage_key,
                                                bytes, link_expires_at)
              VALUES (${id}, 'ready', CURRENT_DATE - 1, now(), ${scan.exportKey}, 4096,
                      now() + interval '1 day')`);
            return device!.id;
          });
          add('MOD-05 member secrets: password hash, push token, liveness reference', [
            scan.passwordHash,
            scan.pushToken,
            scan.livenessRef,
          ]);
          add('MOD-05 member face template and fingerprint', [
            ...byteForms(scan.templateRef),
            ...byteForms(scan.fingerprint),
          ]);
          add('MOD-16 member data export storage key', [scan.exportKey]);
          add('MOD-05 member location and consent address', [
            '3.412345',
            '6.454321',
            scan.consentIp,
            scan.userAgent,
          ]);
          // The row-level reveal shows the device address on purpose; no later answer may.
          const rowRevealed = await call(
            'POST /members/{id}/pii/reveal (row)',
            'POST',
            `/members/${memberId}/pii/reveal`,
            session,
            { target: { device_id: scanDevice }, fields: ['last_ip'], reason: REASON },
          );
          expect(rowRevealed.status).toBe(200);
          add('MOD-05 member device address', [scan.deviceIp], answers.length);

          // MOD-05-API-03b: rows for the remaining tabs, each holding a value no answer may carry
          // (rule 5 and the tabs' own limits). The loop below reads every tab and the timeline.
          const tabs = {
            chat: `Scan chat text ${run} ${letters}`,
            preview: `Scan preview ${run} ${letters}`,
            dmNote: `Scan Direct Spec note ${run} ${letters}`,
            trustedName: `Scantrusted${letters}`,
            trustedPhone: `+2348097${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`,
            notificationParam: `Scanparam${letters}`,
            inboxParam: `Scaninbox${letters}`,
            exportKey: `exports/scan-${run}-${letters}.zip`,
            reportDetails: `Scan report details ${run} ${letters}`,
            escalationNotes: `Scan escalation notes ${run} ${letters}`,
            customerId: `cus_scan_${run}_${letters}`,
            trialHash: new Uint8Array(randomBytes(32)),
          };
          await withAdminTx(database, async (tx) => {
            const id = sql`${memberId}::uuid`;
            const [peer] = (await tx.execute(sql`
              INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
              VALUES (${`scan.peer.${run}@example.test`}, 'Scanpeer', 'Scanpeer', 'active', 10, 'NG')
              RETURNING id`)) as unknown as {
              id: string;
            }[];
            peerId = peer!.id;
            const [ua, ub] = [memberId, peerId].sort();
            const [conversation] = (await tx.execute(sql`
              INSERT INTO conversations (kind, user_a, user_b, state, last_message_preview)
              VALUES ('direct_spec', ${ua}::uuid, ${ub}::uuid, 'open', ${tabs.preview})
              RETURNING id`)) as unknown as { id: string }[];
            const conv = sql`${conversation!.id}::uuid`;
            await tx.execute(sql`
              INSERT INTO messages (conversation_id, sender_id, body) VALUES (${conv}, ${id}, ${tabs.chat})`);
            await tx.execute(sql`
              INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, expires_at)
              VALUES (${conv}, ${id}, ${peerId}::uuid, 'direct_spec', ${tabs.dmNote}, now() + interval '7 days')`);
            const [meetup] = (await tx.execute(sql`
              INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at)
              SELECT 'date', 'Scan meetup', ${id}, ${conv}, v.id, now() + interval '1 day',
                     now() + interval '1 day 1 hour'
                FROM venues v ORDER BY v.id LIMIT 1
              RETURNING id`)) as unknown as { id: string }[];
            await tx.execute(sql`
              INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by, last_coarse_location)
              VALUES (${meetup!.id}::uuid, ${id}, now() + interval '1 day', now() + interval '1 day 1 hour',
                      ST_SetSRID(ST_MakePoint(3.398765, 6.487654), 4326)::geography)`);
            await tx.execute(sql`
              INSERT INTO trusted_contacts (user_id, name, phone) VALUES (${id}, ${tabs.trustedName}, ${tabs.trustedPhone})`);
            await tx.execute(sql`
              INSERT INTO notifications (user_id, template_code, channel, locale, params)
              SELECT ${id}, t.code, 'push', 'en', ${JSON.stringify({ name: tabs.notificationParam })}::jsonb
                FROM notification_templates t ORDER BY t.code LIMIT 1`);
            await tx.execute(sql`
              INSERT INTO inbox_items (user_id, template_code, params, deep_link)
              SELECT ${id}, t.code, ${JSON.stringify({ name: tabs.inboxParam })}::jsonb, '/likes'
                FROM notification_templates t ORDER BY t.code LIMIT 1`);
            await tx.execute(sql`
              INSERT INTO data_export_requests (user_id, status, storage_key) VALUES (${id}, 'building', ${tabs.exportKey})`);
            await tx.execute(sql`
              INSERT INTO reports (reported_user_id, subject_type, context, reason_key, details, severity, sla_due_at)
              VALUES (${id}, 'user', 'spec_profile', 'fake', ${tabs.reportDetails}, 2, now() + interval '1 day')`);
            await tx.execute(sql`
              INSERT INTO safety_escalations (user_id, kind, notes) VALUES (${id}, 'need_help', ${tabs.escalationNotes})`);
            await tx.execute(sql`
              INSERT INTO support_tickets (user_id, contact_email, channel) VALUES (${id}, ${pii.email}, 'email')`);
            await tx.execute(sql`
              INSERT INTO privacy_requests (user_id, contact_email, kind, due_at, source)
              VALUES (${id}, ${pii.email}, 'access', now() + interval '30 days', 'admin')`);
            await tx.execute(sql`
              INSERT INTO billing_customers (user_id, provider, provider_customer_id)
              VALUES (${id}, 'flutterwave', ${tabs.customerId})`);
            await tx.execute(sql`
              INSERT INTO trials (user_id, identity_key_hash, plan_code, provider, ends_at)
              VALUES (${id}, ${Buffer.from(tabs.trialHash)}, 'premium', 'flutterwave', now() + interval '7 days')`);
          });
          // The member's address on the suppression list: the notifications tab reaches it
          // through `users` as a join key only; the address is a needle already. Seeded as the
          // migration role: the admin login holds no INSERT on the table since 0363 (P-1359).
          {
            const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
            await owner`INSERT INTO email_suppressions (email, reason) VALUES (${pii.email}, 'manual')`;
            await owner.end();
          }
          add('MOD-05 member conversations: chat text, preview, Direct Spec note', [
            tabs.chat,
            tabs.preview,
            tabs.dmNote,
          ]);
          add('MOD-05 member trusted contact and check-in location', [
            tabs.trustedName,
            tabs.trustedPhone,
            '3.398765',
            '6.487654',
          ]);
          add('MOD-05 member notification and inbox params', [
            tabs.notificationParam,
            tabs.inboxParam,
          ]);
          // A report's details are not scanned here: A14 (MOD-09-API-07, `GET /reports`) shows them
          // to staff with the reports permission by design. Member 360's tabs never carry them
          // (member-360-03b.integration.test.ts, `reports.details`).
          add('MOD-05 member free text and stored keys', [tabs.exportKey, tabs.escalationNotes]);
          add('MOD-05 member billing identifiers', [tabs.customerId, ...byteForms(tabs.trialHash)]);

          // MOD-11 broadcasts (MOD-11-API-05a): a draft is written, edited, estimated, sent for
          // approval and cancelled by its requester, which also withdraws the request. Its audience is a
          // user-assigned country code, so the estimate reaches no real member.
          const draft = await call('POST /broadcasts', 'POST', '/broadcasts', session, {
            name: 'Scan broadcast',
            category_key: 'news',
            channels: ['push'],
            audience: { countries: ['XZ'] },
            content: { push: { en: { title: 'Scan', body: 'A broadcast written by the scan' } } },
            reason: REASON,
          });
          expect(draft.status).toBe(201);
          const broadcast = draft.json.id as string;
          const tag = draft.res.headers.get('etag') ?? '';
          for (const [route, method, path, body, status] of [
            [
              'PATCH /broadcasts/{id}',
              'PATCH',
              '',
              { name: 'Scan broadcast edited', reason: REASON },
              200,
            ],
            ['POST /broadcasts/{id}/estimate', 'POST', '/estimate', undefined, 200],
            ['POST /broadcasts/{id}/schedule', 'POST', '/schedule', { reason: REASON }, 202],
            ['POST /broadcasts/{id}/cancel', 'POST', '/cancel', { reason: REASON }, 200],
          ] as const) {
            // PATCH names the version it read (If-Match with the ETag of the draft's last answer).
            const ifMatch: Record<string, string> = method === 'PATCH' ? { 'if-match': tag } : {};
            const answer = await call(
              route,
              method,
              `/broadcasts/${broadcast}${path}`,
              session,
              body,
              false,
              ifMatch,
            );
            expect({ route, status: answer.status }).toEqual({ route, status });
          }
          await withAdminTx(database, (tx) =>
            tx.execute(sql`DELETE FROM broadcast_campaigns WHERE id = ${broadcast}::uuid`),
          );

          // MOD-11 announcements (MOD-11-API-05c-a): a draft is written for a user-assigned country code
          // (no real member) and edited with the ETag of its answer; both answers are scanned.
          const drafted = await call('POST /announcements', 'POST', '/announcements', session, {
            title_key: 'scan.announcement.title',
            body_key: 'scan.announcement.body',
            placement: ['inbox'],
            audience: { countries: ['XZ'] },
            starts_at: '2026-12-01T08:00:00Z',
            reason: REASON,
          });
          expect(drafted.status).toBe(201);
          const announcement = drafted.json.id as string;
          const edited = await call(
            'PATCH /announcements/{id}',
            'PATCH',
            `/announcements/${announcement}`,
            session,
            { priority: 1, reason: REASON },
            false,
            { 'if-match': drafted.res.headers.get('etag') ?? '' },
          );
          expect(edited.status).toBe(200);
          await withAdminTx(database, (tx) =>
            tx.execute(sql`DELETE FROM in_app_announcements WHERE id = ${announcement}::uuid`),
          );

          // B decides: approves (and so executes) the rename, rejects the permission change. A cancels
          // every request still pending, so none is left open on the shared database.
          const executed = asked.get('PATCH /roles/{role_id}') ?? '';
          const approved = await call(
            'POST /approvals/{approval_id}/approve',
            'POST',
            `/approvals/${executed}/approve`,
            bSession,
            { note: 'approved by the scan' },
          );
          expect(approved.status).toBe(200);
          expect(approved.json.executed_at).toBeTruthy();
          await call(
            'POST /approvals/{approval_id}/reject',
            'POST',
            `/approvals/${asked.get('PUT /roles/{role_id}/permissions') ?? ''}/reject`,
            bSession,
            { note: 'rejected by the scan' },
          );
          const open = await database.db
            .select({ id: adminApprovals.id })
            .from(adminApprovals)
            .where(
              and(eq(adminApprovals.requestedBy, a.adminId), eq(adminApprovals.status, 'pending')),
            );
          for (const { id } of open) {
            await call(
              'POST /approvals/{approval_id}/cancel',
              'POST',
              `/approvals/${id}/cancel`,
              session,
              {},
            );
          }

          // The console's own rows (P-0223): a notice of A's marked read, then read-all; a saved view
          // made, changed and deleted, behind its ETag.
          const [notice] = await withAdminTx(database, (tx) =>
            tx
              .insert(adminNotifications)
              .values({ adminId: a.adminId, type: 'export.ready', title: 'Scan notice', link: '/' })
              .returning({ id: adminNotifications.id }),
          );
          const read = await call(
            'POST /notifications/{notification_id}/read',
            'POST',
            `/notifications/${notice!.id}/read`,
            session,
          );
          expect(read.status).toBe(200);
          await withAdminTx(database, (tx) =>
            tx.insert(adminNotifications).values({
              adminId: a.adminId,
              type: 'export.ready',
              title: 'Scan notice 2',
              link: '/',
            }),
          );
          expect(
            (await call('POST /notifications/read-all', 'POST', '/notifications/read-all', session))
              .status,
          ).toBe(200);
          const view = await call('POST /saved-views', 'POST', '/saved-views', session, {
            module: 'A98',
            name: `Scan view ${run}`,
            query: 'status=open',
          });
          expect(view.status).toBe(201);
          const withTag = (method: string, path: string, tag: string, body?: unknown) =>
            app.request(`/admin/v1${path}`, {
              method,
              headers: {
                'cf-connecting-ip': from(),
                cookie: session,
                'idempotency-key': crypto.randomUUID(),
                'if-match': tag,
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
          const viewPath = `/saved-views/${String(view.json.id)}`;
          const changed = await record(
            'PATCH /saved-views/{view_id}',
            await withTag('PATCH', viewPath, view.res.headers.get('etag') ?? '', {
              name: `Scan ${run}`,
            }),
          );
          expect(changed.status).toBe(200);
          const removed = await record(
            'DELETE /saved-views/{view_id}',
            await withTag('DELETE', viewPath, changed.headers.get('etag') ?? ''),
          );
          expect(removed.status).toBe(204);

          // A32 incidents (MOD-17-API-05, P-0656): one opened and moved to contained behind its
          // ETag, so the sweep reads both write answers for secrets.
          const incident = await call(
            'POST /network/incidents',
            'POST',
            '/network/incidents',
            session,
            {
              title: `Scan incident ${run}`,
              severity: 3,
              category: 'scraping',
              reason: 'The scan of every admin answer',
            },
          );
          expect(incident.status).toBe(201);
          const contained = await call(
            'PATCH /network/incidents/{id}',
            'PATCH',
            `/network/incidents/${String(incident.json.id)}`,
            session,
            { status: 'contained', reason: 'The scan of every admin answer' },
            false,
            { 'if-match': incident.res.headers.get('etag') ?? '' },
          );
          expect(contained.status).toBe(200);

          // A12 (MOD-06-API-07): a synthetic member's paid, submitted application with its case,
          // a liveness session and a check whose vendor references are needles (rule 19: never in
          // an answer), and a sampled auto-decision for the QA verdict. Every badge write is
          // driven to success: claim, release, claim next, decide, verdict.
          const badgeCase = async (options: { slaHours: number; sampled?: boolean }) => {
            const [user] = await database.db.execute<{ id: string }>(sql`
              INSERT INTO users (email, country)
              VALUES (${`scan-badge.${run}.${crypto.randomUUID()}@example.test`}, 'NG')
              RETURNING id::text AS id`);
            await database.db.execute(sql`
              INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
              VALUES (${user!.id}::uuid, 'ScanBadge', DATE '1995-01-01', 'woman', 'men', 'long_term')`);
            const [paid] = await database.db.execute<{ id: string }>(sql`
              INSERT INTO transactions (user_id, product_id, price_id, provider,
                                        provider_transaction_id, idempotency_key, kind, status,
                                        amount_usd_cents, payment_method, environment)
              SELECT ${user!.id}::uuid, p.id, pr.id, 'google_play',
                     ${`scan-${crypto.randomUUID()}`}, ${`scan-${crypto.randomUUID()}`}, 'purchase',
                     'succeeded', 100, 'store', 'sandbox'
                FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.provider = 'google_play'
               WHERE p.code = 'black_badge' LIMIT 1
              RETURNING id::text AS id`);
            const decided = options.sampled === true;
            const [application] = await database.db.execute<{ id: string }>(sql`
              INSERT INTO badge_applications (user_id, status, steps_done, current_step,
                                              payment_transaction_id, submitted_at, sla_due_at,
                                              auto_decided, decided_at)
              VALUES (${user!.id}::uuid, ${decided ? 'approved' : 'submitted'}::badge_status_t,
                      '{phone,consent,photo,face_check,about,vibe,media,pay}'::badge_step_t[], 'pay',
                      ${paid!.id}::uuid, now() - interval '1 hour',
                      now() + make_interval(hours => ${options.slaHours}), ${decided},
                      ${decided ? sql`now()` : sql`NULL`})
              RETURNING id::text AS id`);
            const [kase] = await database.db.execute<{ id: string }>(sql`
              INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                            sla_due_at, status, decided_at, decision, auto_decided,
                                            sampled_for_qa)
              VALUES ('badge_review', ${user!.id}::uuid, 'badge_applications',
                      ${application!.id}::uuid, 'NG',
                      now() + make_interval(hours => ${options.slaHours}),
                      ${decided ? 'decided' : 'queued'}::case_status_t,
                      ${decided ? sql`now()` : sql`NULL`},
                      ${decided ? sql`'approve_badge'::moderation_action_t` : sql`NULL`},
                      ${decided}, ${decided})
              RETURNING id::text AS id`);
            const sessionRef = `scan-liveness-session-${crypto.randomUUID()}`;
            const vendorRef = `scan-liveness-ref-${crypto.randomUUID()}`;
            add('liveness vendor session id (rule 19)', [sessionRef]);
            add('liveness vendor reference (rule 19)', [vendorRef]);
            await database.db.execute(sql`
              INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                             badge_application_id, completed_at)
              VALUES (${user!.id}::uuid, 'aws_rekognition', ${sessionRef}, 1, 'pass',
                      ${application!.id}::uuid, now())`);
            await database.db.execute(sql`
              INSERT INTO verification_records (user_id, kind, vendor, vendor_ref, result,
                                                badge_application_id)
              VALUES (${user!.id}::uuid, 'liveness', 'aws_rekognition', ${vendorRef}, 'pass',
                      ${application!.id}::uuid)`);
            return { applicationId: application!.id, caseId: kase!.id };
          };
          const reviewed = await badgeCase({ slaHours: 23 });
          // The oldest in the database's queue, so "Claim next" takes it whatever else waits.
          const next = await badgeCase({ slaHours: -50_000 });
          const sampled = await badgeCase({ slaHours: 23, sampled: true });
          expect(
            (await call('GET /badges/{id}', 'GET', `/badges/${reviewed.applicationId}`, session))
              .status,
          ).toBe(200);
          for (const [route, path] of [
            ['POST /badges/{id}/claim', `/badges/${reviewed.applicationId}/claim`],
            ['POST /badges/{id}/release', `/badges/${reviewed.applicationId}/release`],
            ['POST /badges/claim-next', '/badges/claim-next'],
          ] as const) {
            expect((await call(route, 'POST', path, session)).status).toBe(200);
          }
          expect(
            (
              await call(
                'POST /badges/{id}/decide',
                'POST',
                `/badges/${next.applicationId}/decide`,
                session,
                {
                  decision: 'approve',
                  reason: 'checked by the no-secrets scan',
                },
              )
            ).status,
          ).toBe(200);
          expect(
            (
              await call(
                'POST /badges/qa/{case_id}/verdict',
                'POST',
                `/badges/qa/${sampled.caseId}/verdict`,
                session,
                { verdict: 'agree' },
              )
            ).status,
          ).toBe(200);

          // MOD-07-API-08: Spotlight's skip and cancel, each on its own scheduled turn of a
          // synthetic member (no city: a global scope matches it); the member goes at the end.
          const [spotMember] = await database.db.execute<{ id: string }>(sql`
            INSERT INTO users (email, first_name, status, onboarding_step)
            VALUES (${`spot-scan-${run}@example.invalid`}, 'Scan', 'active', 10)
            RETURNING id::text AS id`);
          const turnIds: string[] = [];
          for (const turnNo of [1, 2]) {
            const [turn] = await database.db.execute<{ id: string }>(sql`
              INSERT INTO spotlight_rotations (user_id, week_start, turn_no, starts_at, ends_at)
              VALUES (${spotMember!.id}::uuid, DATE '2026-12-14', ${turnNo},
                      now() + interval '1 day', now() + interval '1 day 30 minutes')
              RETURNING id::text AS id`);
            turnIds.push(turn!.id);
          }
          try {
            for (const [verb, id] of [
              ['skip', turnIds[0]],
              ['cancel', turnIds[1]],
            ] as const) {
              const changed = await call(
                `POST /spotlight/{id}/${verb}`,
                'POST',
                `/spotlight/${id}/${verb}`,
                session,
                { reason: `Scan ${verb}` },
              );
              expect(changed.status).toBe(200);
            }
          } finally {
            await database.db.execute(sql`DELETE FROM users WHERE id = ${spotMember!.id}::uuid`);
          }

          await storedSecrets([
            a.adminId,
            b.adminId,
            target.adminId,
            invited!.id,
            suspended,
            pendingInvite,
            locked,
          ]);

          const [audit] = await database.db
            .select({ id: adminAuditLog.id, createdAt: adminAuditLog.createdAt })
            .from(adminAuditLog)
            .where(eq(adminAuditLog.adminId, a.adminId))
            .orderBy(desc(adminAuditLog.id))
            .limit(1);
          const [bSessionRow] = await database.db
            .select({ id: adminSessions.id })
            .from(adminSessions)
            .where(and(eq(adminSessions.adminId, b.adminId), isNull(adminSessions.revokedAt)));
          const ids: Record<string, string> = {
            admin_id: b.adminId,
            role_id: custom,
            grant_id: grant!.id,
            factor_id: b.factorId,
            session_id: bSessionRow?.id ?? '',
            approval_id: executed,
            device_id: device!.id,
            alert_id: alert!.id,
            member_id: memberId,
            created_at: audit?.createdAt.toISOString() ?? '',
            id: String(audit?.id ?? ''),
          };
          const succeeded = () =>
            new Set(answers.filter((x) => x.status >= 200 && x.status < 300).map((x) => x.route));

          // Every operation: reads with real ids (and with unknown well-formed ones, for the 404
          // bodies), the writes not yet driven to success with an empty body and unknown ids. The
          // sign-out runs last; the streams are open responses with no body to wait for (the Live
          // stream, P-0845, sends only sampled requests: prefixes, never a secret).
          const skipped = ['GET /stream', 'GET /network/stream'];
          /** The steps that may set the session cookie (issue, renew or clear it). */
          const ISSUING = [
            'POST /auth/password',
            'POST /auth/mfa/totp',
            'POST /auth/recovery-code',
            'POST /auth/mfa/webauthn/verify',
            'POST /invites/{token}/accept',
            'POST /auth/step-up',
            'POST /auth/keep-alive',
            'POST /auth/sign-out',
          ];
          const last = 'POST /auth/sign-out';
          const order = [...operations].sort(
            (x, y) =>
              Number(`${x.method} ${x.template}` === last) -
              Number(`${y.method} ${y.template}` === last),
          );
          for (const op of order) {
            const name = `${op.method} ${op.template}`;
            if (skipped.includes(name)) continue;
            if (op.method === 'GET') {
              const path = fill(op.template, true, ids);
              await record(
                name,
                await send('GET', `${path}${queryFor(op.template, b.adminId)}`, session),
              );
              if (op.template.includes('{')) {
                await record(
                  `${name} (unknown)`,
                  await send('GET', fill(op.template, false, ids), session),
                );
              }
            } else if (!succeeded().has(name)) {
              // A write the steps above drove to success is not sent again (a second regenerate would
              // show codes the needles do not hold); the others answer here with their problem.
              await record(
                name,
                await send(op.method, fill(op.template, false, ids), session, {}),
                ISSUING.includes(name),
              );
            }
          }

          // MOD-05-API-03a: Member 360 was read for the scan member itself, every part of it.
          const member360 = answers.filter(
            (x) => x.route.startsWith('GET /members/{id}') && !x.route.endsWith('(unknown)'),
          );
          // 8 parts of 03a and the 7 tabs of 03b (TRX-218), and the A11 sanction options (P-0695).
          expect(member360.length).toBe(16);
          expect(member360.filter((x) => x.status !== 200).map((x) => x.route)).toEqual([]);

          const scanned = new Set(answers.map((answer) => answer.route.replace(/ \(.*\)$/, '')));
          const notScanned = operations
            .map((op) => `${op.method} ${op.template}`)
            .filter((name) => !scanned.has(name) && !skipped.includes(name));
          expect(notScanned).toEqual([]);
          expect(operations.length).toBeGreaterThan(100);
          expect(needles.size).toBeGreaterThan(20);

          // Every write reached a 2xx except exactly those named, with their reason, in NO_SUCCESS.
          const ok = succeeded();
          const neverOk = operations
            .filter((op) => op.method !== 'GET')
            .map((op) => `${op.method} ${op.template}`)
            .filter((name) => !skipped.includes(name) && !ok.has(name))
            .sort();
          expect(neverOk).toEqual(Object.keys(NO_SUCCESS).sort());
          // Every read got well-formed values, and nothing failed on the server.
          expect(
            answers
              .filter((x) => x.route.startsWith('GET ') && x.status === 422)
              .map((x) => x.route),
          ).toEqual([]);
          expect(
            answers.filter((x) => x.status >= 500).map((x) => `${x.route}: ${x.status}`),
          ).toEqual([]);

          const leaks = answers.flatMap((answer, index) =>
            leaksIn(
              answer,
              new Map(
                [...needles]
                  .filter(([, needle]) => needle.from <= index)
                  .map(([label, needle]) => [label, needle.forms]),
              ),
            ),
          );
          expect(leaks).toEqual([]);
        } finally {
          await database.db.execute(
            sql`DELETE FROM job_run_requests WHERE job_name = 'audit.verify_chain' AND status = 'pending'`,
          );
          if (memberId) {
            if (ownerUrl) {
              const owner = postgres(ownerUrl, { max: 1, onnotice: () => {} });
              await owner.begin(async (tx) => {
                await tx`SET LOCAL session_replication_role = replica`;
                await tx`DELETE FROM consent_records WHERE user_id = ${memberId}::uuid`;
              });
              await owner.end();
            }
            // MOD-05-API-03b: billing rows restrict the member's delete; a user report and a
            // help vote need their member, so they go first.
            const scanMember = sql`${memberId}::uuid`;
            await database.db.execute(
              sql`DELETE FROM billing_customers WHERE user_id = ${scanMember}`,
            );
            await database.db.execute(
              sql`DELETE FROM email_suppressions WHERE email = (SELECT email FROM users WHERE id = ${scanMember})`,
            );
            await database.db.execute(sql`DELETE FROM trials WHERE user_id = ${scanMember}`);
            await database.db.execute(
              sql`DELETE FROM reports WHERE reported_user_id = ${scanMember}`,
            );
            await database.db.execute(
              sql`DELETE FROM support_tickets WHERE user_id = ${scanMember}`,
            );
            await database.db.execute(
              sql`DELETE FROM privacy_requests WHERE user_id = ${scanMember}`,
            );
            await database.db.execute(sql`DELETE FROM users WHERE id = ${memberId}::uuid`);
          }
          if (peerId) await database.db.execute(sql`DELETE FROM users WHERE id = ${peerId}::uuid`);
        }
      }, url),
    300_000,
  );
});

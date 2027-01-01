import { backupSettingsForRun } from '../backups/settings';
import { fieldCipherFromProcess } from '../waitlist/cipher';
import type { JobDefinition } from '../platform/job';
import { adminBreakGlassExpire } from './admin-break-glass-expire';
import { adminGrantsExpireAudit } from './admin-grants-expire-audit';
import { approvalsExpire } from './approvals-expire';
import {
  billingGrace,
  billingPeriodEnd,
  billingReconcile,
  billingRenewalWatch,
  billingTrialReminder,
  briefingRefresh,
  entitlementsReconcile,
  invoicesRender,
  lapsePurge,
  webhooksRetry,
} from './billing-jobs';
import { waitlistNotifyLaunch } from './waitlist-notify-launch';
import { webhooksScrub } from './webhooks-scrub';
import { billingDisputesSync } from './billing-disputes-sync';
import { billingSync } from './billing-sync';
import { badgeAutodecide } from './badge-autodecide';
import { exportsScheduled } from './exports-scheduled';
import { spotlightSchedule } from './spotlight-schedule';
import { spotlightStart } from './spotlight-start';
import { feedRefill } from './feed-refill';
import { reportsUrgentNotify } from './reports-urgent-notify';
import { safetyLocationPurge } from './safety-location-purge';
import { abuseAutoRestrict } from './abuse-auto-restrict';
import { statsRefresh } from './stats-refresh';
import { checkinDue, checkinEscalate } from './checkin-jobs';
import { safetyEscalationsUnacked } from './safety-escalations-unacked';
import { sloEvaluate } from './slo-evaluate';
import { opsChecks } from './ops-checks';
import { dmExpire } from './dm-expire';
import { introExpire } from './intro-expire';
import { auditVerifyChain } from './audit-verify-chain';
import { blocksFinalize } from './blocks-finalize';
import { badgeReminders } from './badge-reminders';
import { meetupReminders } from './meetup-reminders';
import { badgeRefundsFromProcess, createBadgeRefund } from './badge-refund';
import { casesReleaseStale } from './cases-release-stale';
import { createLivenessPurge } from './liveness-purge';
import { authDeviceChallengesExpire } from './auth-device-challenges-expire';
import { authOnboardingPurge } from './auth-onboarding-purge';
import { evidenceFreeze } from './evidence-freeze';
import { evidencePurge } from './evidence-purge';
import { createBackupsDump } from './backups-dump';
import { createExportsAdminBuild } from './exports-admin-build';
import { createExportsAdminPurge } from './exports-admin-purge';
import { createExportBuild } from './export-build';
import { deletionRemind } from './deletion-remind';
import { holdsReview } from './holds-review';
import { createErasureRun } from './erasure-run';
import { erasureLogFromProcess } from '../erasure/log';
import { sensitiveErase } from './sensitive-erase';
import { createExportsPurge } from './exports-purge';
import { createI18nPublishCheck, snapshotSourceForRun } from './i18n-publish';
import { messagesPurge } from './messages-purge';
import { createIntroAudioPurge } from './intro-audio-purge';
import { mediaStorageFromProcess as introPurgeStorageFromProcess } from '../media/storage';
import { exportStorageFromProcess } from '../exports/settings';
import { createFaceTemplateDelete } from './face-template-delete';
import { fieldCipherFromEnv } from '../verification/aws-face';
import { createFacesReconcile } from '../verification/face-reconcile';
import {
  faceMatcherForMediaRun,
  faceReconcileForRun,
  faceTemplateDeleteForRun,
  keptFacesForRun,
  livenessTemplateSettingsForRun,
  livenessVendorForRun,
  mediaProvidersForRun,
} from './face-vendor';
import { placeholderProvidersFromProcess } from '../media/placeholders';
import { mediaStorageFromProcess } from '../media/settings';
import { createLivenessTemplate } from './liveness-template';
import { createMediaProcess } from './media-process';
import { createMediaTranscribe } from './media-transcribe';
import { createRetentionPurge } from './retention-purge';
import { mediaRetentionPart } from '../media/purge';
import { deletedGroupsRetentionPart, groupInvitesRetentionPart } from '../retention/group-purges';
import {
  authRecordsRetentionPart,
  meetupSharesRetentionPart,
  notificationHistoryRetentionPart,
  supportRetentionPart,
  securityIncidentsRetentionPart,
  vendorHealthChecksRetentionPart,
} from '../retention/time-purges';
import type { RetentionPart } from '../retention/parts';
import { appealEvidenceRetentionPart } from '../retention/appeal-evidence';
import { ageCheckIdRetentionPart } from '../retention/age-check-ids';
import { cmsArchivedMediaPart } from '../retention/cms-media';
import { reportEvidenceRetentionPart } from '../retention/report-evidence';
import { privacyEvidenceRetentionPart } from '../retention/privacy-evidence';
import { createPrivacyEvidenceProcess } from './privacy-evidence-process';
import {
  unsubscribeTokensRetentionPart,
  waitlistUnsubscribeTokensRetentionPart,
} from '../notifications/unsubscribe-tokens-retention';
import { placeholderTranscriber } from '../media/transcriber';
import { deliverySettingsFromProcess } from '../notifications/settings';
import { createNotificationsDeliver } from './notifications-deliver';
import { partitionsEnsure } from './partitions-ensure';
import { ipRollupsPurge } from './ip-rollups-purge';
import { createIpRulesSync } from './ip-rules-sync';
import { ipAccessRulesFromProcess, securityEventsFromProcess } from '../edge/placeholders';
import { createEdgeImport } from './edge-import';
import { siteDeployerFromProcess } from '../site/placeholders';
import { partitionsRetain } from './partitions-retain';
import { securityDetect } from './security-detect';
import { restrictionsExpire } from './restrictions-expire';
import { createVendorHealth, probeRedisFromEnv } from './vendor-health';
import { cooldownsPurge } from './cooldowns-purge';
import { groupInvitesExpire } from './group-invites-expire';
import { waitlistPurge } from './waitlist-purge';
import { betaInvitesExpire } from './beta-invites-expire';
import { shareLinksExpire } from './share-links-expire';
import { contentSchedule } from './content-schedule';
import { sitePublish } from './site-publish';
import { siteRebuild } from './site-rebuild';
import { createCmsMediaProcess } from './cms-media-process';
import { mediaExpiry } from './media-expiry';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { createStoriesWithdraw } from './stories-withdraw';
import { careersClose } from './careers-close';
import { createApplicationsPurge } from './applications-purge';
import { newsletterPurge } from './newsletter-purge';
import { quotaReset } from './quota-reset';
import { createContactRetention } from './contact-retention';
import { contactRoute } from './contact-route';
import { helpStaleReview } from './help-stale-review';
import { createWebUploadsPurge } from './web-uploads-purge';
import { createWebUploadsScan } from './web-uploads-scan';
import { placeholderUploadScanner } from '../web-uploads/scanner';
import { webUploadStorageFromProcess } from '../web-uploads/storage';
import { memberEventsFromProcess } from '../realtime/member-events';

export { pendingJobs } from './pending';

/**
 * The parts of `retention.purge`, in order (MOD-04-WRK-02, TRX-207; MOD-16-WRK-03 adds the rest).
 * Report evidence runs after media: the screenshot assets it releases are the media part's to
 * delete, on a later run (P-0652, TRX-433).
 */
export const retentionParts: RetentionPart[] = [
  mediaRetentionPart({
    storage: mediaStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  unsubscribeTokensRetentionPart(),
  // P-1178 (TRX-952): waitlist unsubscribe links past their life.
  waitlistUnsubscribeTokensRetentionPart(),
  // P-1063: each row's frozen copy goes with it (the evidence token's originals).
  reportEvidenceRetentionPart({
    storage: mediaStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  appealEvidenceRetentionPart({
    storage: mediaStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // P-1053 (TRX-829): an age check's ID, retention.age_check_id_days (365) after the decision.
  ageCheckIdRetentionPart({
    storage: mediaStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // MOD-16-WRK-03 part B (P-0736): DB-06 §5's time-based rules, each its owner's.
  authRecordsRetentionPart(),
  notificationHistoryRetentionPart(),
  supportRetentionPart(),
  meetupSharesRetentionPart(),
  // P-1289 (TRX-1063; GAP-MOD02-38): vendor probe results after 30 days.
  vendorHealthChecksRetentionPart(),
  // P-1324 (TRX-1098; GAP-MOD17-14): security incidents 7 years after resolution, held ones kept.
  securityIncidentsRetentionPart(),
  // P-0759 (TRX-536): privacy request evidence, closed or unattached.
  privacyEvidenceRetentionPart({
    storage: mediaStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // MOD-12-WRK-01 (P-0765): deleted groups after 30 days, invites after 90 ([DD §7]).
  deletedGroupsRetentionPart(),
  groupInvitesRetentionPart(),
  // P-1070 (TRX-846): CMS media, a withdrawn story's photos after
  // retention.story_withdrawn_media_hours (24) and other archived items after
  // retention.cms_archived_media_days (unset until counsel sets it).
  // GAP-MOD15-34 (P-1128): and its copy on the website CDN, by prefix.
  cmsArchivedMediaPart({
    storage: mediaStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
    site: siteDeployerFromProcess,
  }),
];

/**
 * The job registry. To add a job: create a file next to this one with defineJob(), add it to
 * this list and remove its name from `./pending.ts`. The schedule and the on/off switch live in
 * `worker_jobs` (A31), not here. Nothing else changes (the runner is closed to modification).
 */
export const jobs: JobDefinition[] = [
  // MOD-04-WRK-01: PLACEHOLDER providers (GAP-MOD04-15) until the owner chooses them (GAP-MOD04-04).
  // P-1360: with the AWS face matcher once the face collection is set.
  createMediaProcess({
    storage: mediaStorageFromProcess,
    providers: mediaProvidersForRun,
    // P-1054 (TRX-830, M5): production requires a measured clip or recording length.
    appEnv: process.env.APP_ENV ?? 'local',
    notifier: postgresFailureNotifier,
  }) as JobDefinition,
  // P-0759 (TRX-536): privacy request evidence, cleaned as member evidence (PLACEHOLDER providers).
  createPrivacyEvidenceProcess({
    storage: mediaStorageFromProcess,
    providers: placeholderProvidersFromProcess,
  }) as JobDefinition,
  // P-0423: the face template after a passed check. P-1360: the AWS template and face matcher once
  // the face collection is set (GAP-MOD06-19); the placeholders until then.
  createLivenessTemplate({
    settings: livenessTemplateSettingsForRun,
    storage: mediaStorageFromProcess,
    faceMatcher: faceMatcherForMediaRun,
  }) as JobDefinition,
  // MOD-07-WRK-01 (P-0435; feed.refill P-0622, TRX-405).
  cooldownsPurge,
  feedRefill,
  groupInvitesExpire,
  // MOD-15-WRK-02a (P-0766, TRX-541): the waitlist's retention and the beta invites' expiry.
  waitlistPurge,
  betaInvitesExpire,
  shareLinksExpire,
  // MOD-15-WRK-01a (P-0853, TRX-627): the website publish pipeline. MOD-15-OPS-01 (P-1128): the
  // Cloudflare Pages deployer once its settings exist; until then the placeholder, which keeps
  // queued runs waiting outside local, dev and test (coordinator, 27 Dec 2026).
  contentSchedule,
  siteRebuild,
  sitePublish,
  // MOD-15-WRK-01b (P-0857, TRX-631): the CMS library's renditions through the PLACEHOLDER
  // transcoder (off in production until GAP-MOD04-04: there images stay unprocessed and do not
  // publish), and the daily licence and consent expiry.
  createCmsMediaProcess({
    storage: mediaStorageFromProcess,
    providers: placeholderProvidersFromProcess,
    notifier: postgresFailureNotifier,
  }) as JobDefinition,
  mediaExpiry,
  // MOD-15-WRK-02b (P-0858, TRX-632): withdrawn stories offline within 24 h, closed jobs archived.
  // P-1179 (TRX-953): with the photos a withdrawn or declined story share attached.
  createStoriesWithdraw({
    storage: webUploadStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  careersClose,
  // MOD-11-API-07 (P-0559): the website newsletter's 7- and 30-day deletions.
  newsletterPurge,
  quotaReset,
  partitionsEnsure,
  partitionsRetain,
  // MOD-17-WRK-02a (P-0846): detections from the configured rules (off until set).
  securityDetect,
  ipRollupsPurge,
  // MOD-17-WRK-01 (P-1120, TRX-894): deny rules of scope all to Cloudflare's IP Access Rules,
  // through the PLACEHOLDER port until MOD-17-OPS-01 (read when each run starts).
  createIpRulesSync({ edge: ipAccessRulesFromProcess }),
  // P-1121 (TRX-895): Cloudflare's security events into edge_security_events, every 15 minutes.
  createEdgeImport({ events: securityEventsFromProcess }),
  // Settings are read when the job runs, so a worker without them still starts.
  createBackupsDump({
    settings: backupSettingsForRun,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  auditVerifyChain,
  approvalsExpire,
  // MOD-10-API-03 (P-0508, TRX-296): RevenueCat events, polled every minute (0116).
  billingSync,
  // MOD-10-WRK-01 (P-0521, TRX-309): grace reminders and lapse, store trial reminders, and the
  // retry of failed billing webhook events.
  billingGrace,
  billingTrialReminder,
  webhooksRetry,
  // P-1285 (TRX-1059, GAP-MOD10-52): web cancels and downgrades end at the period end (0350).
  billingPeriodEnd,
  // P-1292 (TRX-1066, GAP-MOD10-124): the backstop for web renewals whose webhook never came (0351).
  billingRenewalWatch,
  // P-1037 (TRX-813): old and unverified webhook bodies emptied, daily (0305).
  webhooksScrub,
  // MOD-10-API-08b (P-0520): Flutterwave chargebacks, hourly, with the due alerts.
  billingDisputesSync,
  // MOD-10-WRK-02 (P-0526, TRX-313): reconciliation, role drift, the lapse purge, the GD3
  // refresh and invoices; settings and clients are read when each run starts.
  billingReconcile,
  entitlementsReconcile,
  lapsePurge,
  briefingRefresh,
  invoicesRender,
  // MOD-06-WRK-01 (P-0418, TRX-230): the Black Badge auto-decision sweep.
  badgeAutodecide,
  // MOD-09 rule 2 (P-0651, TRX-432): urgent reports ring the safety desk's bell.
  reportsUrgentNotify,
  // MOD-13-WRK-04 (P-0735, TRX-513): check-in locations deleted 30 days after the meet-up.
  safetyLocationPurge,
  // MOD-09 rules 8 and 30 (P-0680, TRX-460): an auto_restrict hit restricts, pending review.
  abuseAutoRestrict,
  // MOD-18-WRK-01 (P-0654, TRX-435): the analytics views, each at its cadence.
  statsRefresh,
  // MOD-18-WRK-02 (P-0956, TRX-731): saved reports sent on their schedules.
  exportsScheduled,
  // MOD-07-WRK-02 (P-0436, TRX-240): Spotlight planning and turns.
  spotlightSchedule,
  spotlightStart,
  // MOD-08-WRK-01 and -03 (P-0440, P-0441, TRX-242, TRX-245): intro and DM request expiry.
  introExpire,
  dmExpire,
  // MOD-13-WRK-02 (P-0564, TRX-349): the safety check-in at its time, and the missed check-in.
  checkinDue,
  checkinEscalate,
  // P-1086 (TRX-862): an escalation unacknowledged after safety.ack_alert_minutes alerts the desk.
  safetyEscalationsUnacked,
  // P-1089 (TRX-865): the availability burn and the 5xx spike; MFA gaps and DEFAULT partitions.
  sloEvaluate,
  opsChecks,
  // Member auth (MOD-03-WRK-01).
  authDeviceChallengesExpire,
  authOnboardingPurge,
  // Evidence uploads nothing uses, once media.evidence_unattached_days is set (P-0505, GAP-MOD04-28).
  evidencePurge,
  // P-1063 (TRX-839; GAP-MOD09-101): report and appeal evidence frozen into copies of their own.
  evidenceFreeze,
  // Console exports (MOD-01-WRK-02): settings read when each job runs.
  createExportsAdminBuild({ storage: exportStorageFromProcess, cipher: fieldCipherFromProcess }),
  createExportsAdminPurge({
    storage: exportStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // Deletion and erasure (MOD-16-WRK-02, P-0692): the day-7 reminder and the sensitive answers.
  deletionRemind,
  sensitiveErase,
  // MOD-16-WRK-03 (P-0705): legal holds due for review notify their requester and officers.
  holdsReview,
  // The erasure engine (MOD-16-WRK-02 part two, P-0697): refuses production until counsel signs.
  createErasureRun({
    media: mediaStorageFromProcess,
    exports: exportStorageFromProcess,
    // P-1060 (TRX-836): the erasure log in the backups bucket, read at run time.
    log: erasureLogFromProcess,
    // Read at run time, with no default: a missing APP_ENV must not read as `local` (fail closed).
    appEnv: () => process.env.APP_ENV,
    // P-1363 (GAP-MOD06-38): a FaceId still kept on a face check session is deleted at AWS first.
    faces: keptFacesForRun,
  }),
  // Member data exports (MOD-16-WRK-01, P-0691): the archive and its purge.
  createExportBuild({ storage: exportStorageFromProcess, media: mediaStorageFromProcess }),
  createExportsPurge({
    storage: exportStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // Break-glass closes when its grant ends (MOD-01-API-09 (c), TRX-123).
  adminBreakGlassExpire,
  // The waitlist's launch message (MOD-15-API-08b, P-0645), filed only by its approval.
  waitlistNotifyLaunch,
  // A time-limited role grant's end, in the audit log (TRX-198).
  adminGrantsExpireAudit,
  // Outbox e-mail (MOD-11-WRK-01a, TRX-149): settings read when each run starts.
  createNotificationsDeliver({
    settings: deliverySettingsFromProcess,
    events: memberEventsFromProcess,
  }),
  // MOD-02-WRK-01 (TRX-153): vendor probes and the OTP failover; the snapshot integrity check,
  // whose bucket or directory is read when each run starts. Redis (REDIS_URL, the API's) is
  // pinged on each run when it is set (P-1096).
  createVendorHealth({ fetcher: fetch, redis: probeRedisFromEnv }),
  createI18nPublishCheck({ source: snapshotSourceForRun }),
  // The shared stale-claim release of every review queue (MOD-04-API-05, TRX-206; R16, R29).
  casesReleaseStale,
  // Rule 21 at the vendor after a biometric consent withdrawal (MOD-06-API-06, TRX-225).
  createFaceTemplateDelete({ deps: faceTemplateDeleteForRun }),
  // Black Badge (MOD-06-WRK-02, TRX-231): the reminders, the refund of a refused application (the
  // only refund path) and the liveness video purge; each port is read when each run starts.
  badgeReminders,
  createBadgeRefund({ refunds: badgeRefundsFromProcess }),
  createLivenessPurge({ vendor: livenessVendorForRun, cipher: fieldCipherFromEnv }),
  // P-1368 (TRX-1143): daily at 05:10, faces in the AWS collection that no row records.
  createFacesReconcile({ deps: faceReconcileForRun, notifier: postgresFailureNotifier }),
  // MOD-13-WRK-01 (P-0623, TRX-406): group event reminders (N08), date invite expiry and meet-up
  // completion.
  meetupReminders,
  // MOD-08-WRK-04 (TRX-268): the message purge; held messages kept (migration 0093).
  messagesPurge,
  // MOD-08-WRK-02 (TRX-269): the intro purge; the media buckets are read when each run starts, so
  // without them only this job fails (GAP-MOD08-46).
  createIntroAudioPurge({
    storage: introPurgeStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // MOD-04-WRK-02 (TRX-207): voice-prompt transcripts behind the PLACEHOLDER transcriber
  // (GAP-MOD04-14), and retention.purge as a list of parts (MOD-16-WRK-03 adds the rest).
  createMediaTranscribe({
    storage: mediaStorageFromProcess,
    transcriber: placeholderTranscriber(process.env.APP_ENV ?? 'local'),
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  createRetentionPurge(retentionParts),
  // Deferred block effects after the undo window (MOD-09-WRK-02, TRX-286).
  blocksFinalize,
  // MOD-14-WRK-01 (P-0567, TRX-352): website uploads and submissions. The scan runs the
  // PLACEHOLDER scanner (GAP-MOD14-37) until the owner-reserved ClamAV PR (DEC-036); the quarantine
  // bucket is read when each run starts.
  createWebUploadsScan({
    storage: webUploadStorageFromProcess,
    scanner: placeholderUploadScanner(process.env.APP_ENV ?? 'local'),
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  createWebUploadsPurge({
    storage: webUploadStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  createContactRetention({
    storage: webUploadStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // MOD-15-WRK-02b (P-0858, TRX-632): job applications past retention, with their CVs.
  createApplicationsPurge({
    storage: webUploadStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }) as JobDefinition,
  helpStaleReview,
  // Ended restrictions and suspensions lifted (MOD-05-WRK-01, TRX-217).
  restrictionsExpire,
  // P-0640 (TRX-424, migration 0198): a website submission's ticket and safety case, every minute
  // (plan rule 17; GAP-MOD14-31).
  contactRoute,
];

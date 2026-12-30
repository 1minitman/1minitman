// The retention registry (MOD-16-API-05c, P-0704; TRX-482; MOD-16 plan §3.4 "a registry citing
// [TR §16.1]"; coordinator ruling of 20 Dec 2026: here, as data only, so the API's A36 Retention tab
// and the worker read the same list). One row per line of 1MM-DB-06 §5's retention schedule, in its
// order: what is kept, for how long, what then, and the `worker_jobs` that enforce it (none where
// DB-06 says no job is seeded). The periods are statutory or policy values fixed in [TR §16.1]
// (plan §3.4), so they are text here, never a setting. MOD-16-WRK-03 (P-0705) proves each row's job.

export interface RetentionRule {
  /** Stable id, for the console and the tests. */
  id: string;
  /** What is kept (DB-06 §5 "Table group"). */
  data: string;
  /** How long (DB-06 §5 "Kept for"). */
  keptFor: string;
  /** What happens then (DB-06 §5 "Then"). */
  then: string;
  /** The `worker_jobs.name`s that enforce it; empty where DB-06 says none is seeded. */
  jobs: readonly string[];
  /** The line of DB-06 §5 the row comes from. */
  source: string;
}

const row = (n: number, rule: Omit<RetentionRule, 'source'>): RetentionRule => ({
  ...rule,
  source: `1MM-DB-06 §5 row ${n}`,
});

export const RETENTION_REGISTRY: readonly RetentionRule[] = [
  row(1, {
    id: 'liveness_media',
    data: 'Liveness media (vendor) and liveness_sessions.video_deleted_at',
    keptFor: 'Until the decision, max 30 days',
    then: 'Deleted at the vendor and by us',
    jobs: ['liveness.purge'],
  }),
  row(2, {
    id: 'face_templates',
    data: 'face_templates',
    keptFor: 'While active and consent stands',
    then: 'Deleted on withdrawal or erasure; fingerprint kept only for banned accounts',
    jobs: ['face_template.delete', 'erasure.run'],
  }),
  row(3, {
    id: 'profile',
    data: 'Profile, photos, prompts, preferences',
    keptFor: 'Account',
    then: 'Erased 14 days after the request',
    jobs: ['erasure.run'],
  }),
  row(4, {
    id: 'sensitive_answers',
    data: 'Genotype and faith answers',
    keptFor: 'While consent stands',
    then: 'Erased within 30 days of withdrawal',
    jobs: ['sensitive.erase'],
  }),
  row(5, {
    id: 'media_soft_deleted',
    data: 'Soft-deleted media; media hidden after a lapse',
    keptFor: '30 days; 90 days',
    then: 'Deleted',
    jobs: ['retention.purge', 'lapse.purge'],
  }),
  row(6, {
    id: 'intro_voice_notes',
    data: 'intro_messages voice notes',
    keptFor: '30 days unless both kept talking',
    then: 'Deleted',
    jobs: ['intro.audio.purge'],
  }),
  row(7, {
    id: 'messages',
    data: 'messages and attachments',
    keptFor: 'While the conversation exists',
    then: 'Deleted on unmatch (after an evidence snapshot), block or erasure',
    jobs: ['messages.purge', 'erasure.run'],
  }),
  row(8, {
    id: 'evidence',
    data: 'report_evidence, appeal_evidence',
    keptFor: '12 months after resolution',
    then: 'Deleted unless on legal hold',
    jobs: ['retention.purge'],
  }),
  row(9, {
    id: 'checkin_location',
    data: 'safety_checkins location',
    keptFor: '30 days after the meet-up',
    then: 'Location deleted',
    jobs: ['safety.location.purge'],
  }),
  row(10, {
    id: 'meetup_shares',
    data: 'meetup_shares links',
    keptFor: '24 h after the meet-up',
    then: 'Expired; rows purged at 30 days',
    jobs: ['share_links.expire', 'retention.purge'],
  }),
  // Not 1MM-DB-06 §5 rows: MOD-12's groups and invites ([DD §7], TRX-058; P-0765; GAP-MOD12-12).
  {
    id: 'groups_deleted',
    data: 'groups (deleted), with their rules, members, invites, messages and meet-ups',
    keptFor: '30 days after deletion',
    then: 'Hard-deleted; kept while a check-in location, an open escalation or case, or a legal hold remains',
    jobs: ['retention.purge'],
    source: 'P-0765 ([DD §7], TRX-058; GAP-MOD12-12); not in 1MM-DB-06 §5',
  },
  {
    id: 'group_invites',
    data: 'group_invites',
    keptFor: '90 days after sending',
    then: 'Deleted; kept while a legal hold covers the inviter or the invitee',
    jobs: ['retention.purge'],
    source: 'P-0765 ([DD §7], TRX-058; GAP-MOD12-12); not in 1MM-DB-06 §5',
  },
  row(11, {
    id: 'pair_cooldowns',
    data: 'pair_cooldowns',
    keptFor: 'Until expiry',
    then: 'Deleted',
    jobs: ['cooldowns.purge'],
  }),
  row(12, {
    id: 'billing',
    data: 'Payments, invoices, subscriptions and the other billing tables',
    keptFor: '7 years (tax)',
    then: 'Kept, member pseudonymised',
    jobs: [],
  }),
  row(13, {
    id: 'consent_records',
    data: 'consent_records',
    keptFor: 'Account + 6 years',
    then: 'Accountability evidence',
    jobs: [],
  }),
  row(14, {
    id: 'moderation_ledger',
    data: 'moderation_actions, moderation_cases, account_restrictions, appeals, admin_audit_log',
    keptFor: '7 years',
    then: 'Cold storage',
    jobs: ['partitions.retain'],
  }),
  row(15, {
    id: 'auth_records',
    data: 'otp_challenges / login_attempts, account_lockouts / refresh_tokens',
    keptFor: '30 days / 90 days / 7 days after expiry',
    then: 'Deleted',
    jobs: ['retention.purge'],
  }),
  row(16, {
    id: 'feed_notifications',
    data: 'feed_impressions / notifications / inbox_items',
    keptFor: '90 / 90 / 180 days',
    then: 'Deleted',
    jobs: ['partitions.retain', 'retention.purge'],
  }),
  row(17, {
    id: 'analytics_events',
    data: 'analytics_events',
    keptFor: '13 months raw',
    then: 'Aggregated',
    jobs: ['partitions.retain'],
  }),
  row(18, {
    id: 'request_logs',
    data: 'api_request_samples / api_request_rollups / api_request_ip_rollups / edge_security_events',
    keptFor: '14 days / 13 months / 30 days / 90 days',
    then: 'Deleted',
    jobs: ['partitions.retain', 'ip_rollups.purge'],
  }),
  row(19, {
    id: 'support',
    data: 'support_tickets, support_messages, feedback',
    keptFor: '24 months after close',
    then: 'Deleted',
    jobs: ['retention.purge'],
  }),
  row(20, {
    id: 'member_exports',
    data: 'data_export_requests and the export file',
    keptFor: 'Link valid 7 days',
    then: 'File deleted at expiry, row at 30 days',
    jobs: ['exports.purge'],
  }),
  row(21, {
    id: 'admin_exports',
    data: 'admin_exports file',
    keptFor: '24 h (row 7 years)',
    then: 'File deleted',
    jobs: ['exports.admin.purge'],
  }),
  row(22, {
    id: 'privacy_requests',
    data: 'privacy_requests',
    keptFor: 'Register kept 6 years',
    then: '–',
    jobs: [],
  }),
  // Not a 1MM-DB-06 §5 row: the age-check ID of §4's special-category table ("12 months after the
  // decision", basis Counsel), enforced since P-1053 (TRX-829; migration 0310).
  {
    id: 'age_check_id',
    data: 'age_verification_requests.media_id (the ID document, media kind evidence)',
    keptFor: 'retention.age_check_id_days (365, set by counsel) after the decision',
    then: 'Files deleted, the asset released and media_id cleared; legal holds respected',
    jobs: ['retention.purge'],
    source: '1MM-DB-06 §4 (Age-check ID); P-1053 (TRX-829); not in 1MM-DB-06 §5',
  },
  // Not a 1MM-DB-06 §5 row: the website's media library (MOD-15), which DB-06 does not cover,
  // purged since P-1070 (TRX-846; migration 0319); both periods are the owner's and counsel's.
  // P-1180 (TRX-954; GAP-MOD15-33) adds abandoned uploads at 24 h, as the coordinator ruled.
  {
    id: 'cms_archived_media',
    data: 'media_library rows and their objects (quarantine original, variants renditions)',
    keptFor:
      "A withdrawn story's photos retention.story_withdrawn_media_hours (24, owner to confirm) after the withdrawal; other archived items retention.cms_archived_media_days (unset: kept) after archiving; uploads left uploading or rejected 24 hours after the upload began",
    then: 'Files and row deleted; kept while named live, behind an investor document or press item, or under a legal hold on a story partner; an abandoned upload kept while any content names it',
    jobs: ['retention.purge'],
    source:
      'P-1070 (TRX-846); P-1180 (TRX-954; GAP-MOD15-33: 24 h, coordinator 28 Dec 2026); DB-06 silent: periods set by counsel',
  },
  // Not a 1MM-DB-06 §5 row: privacy request evidence (P-0759; TRX-536; migration 0222), owned by
  // the request, its period proposed pending legal confirmation (GAP-MOD16-60).
  {
    id: 'privacy_evidence',
    data: 'privacy_evidence files',
    keptFor:
      'privacy.evidence_retention_days (90, proposed) after the request closes; unattached, media.evidence_unattached_days',
    then: 'File deleted, row kept as deleted; legal holds respected',
    jobs: ['retention.purge'],
    source: 'P-0759 (TRX-536; GAP-MOD16-58, GAP-MOD16-60); not in 1MM-DB-06 §5',
  },
  row(23, {
    id: 'legal_holds',
    data: 'legal_holds',
    keptFor: 'Release + 6 years',
    then: '–',
    jobs: ['holds.review'],
  }),
  row(24, {
    id: 'applications_contacts',
    data: 'job_applications / contact_submissions',
    keptFor: '12 / 24 months, by retention_until',
    then: 'Deleted, legal holds respected',
    jobs: ['applications.purge', 'contact.retention'],
  }),
  row(25, {
    id: 'web_uploads',
    data: 'web_uploads',
    keptFor: 'Unattached 24 h; attached with the parent',
    then: 'Deleted; infected files at once',
    jobs: ['web_uploads.purge'],
  }),
  row(26, {
    id: 'newsletter',
    data: 'newsletter_subscribers',
    keptFor: 'Unconfirmed 7 days; unsubscribed + 30 days',
    then: 'Deleted',
    jobs: ['newsletter.purge'],
  }),
  row(27, {
    id: 'waitlist',
    data: 'waitlist_entries',
    keptFor: 'Unconfirmed 7 days; 30 days after the launch message unless opted in',
    then: 'Deleted',
    jobs: ['waitlist.purge'],
  }),
  row(28, {
    id: 'offer_identifiers',
    data: 'offer_claims plain identifier',
    keptFor: '30 days after the offer ends',
    then: 'Identifier deleted, hash kept',
    jobs: ['offers.purge_identifiers'],
  }),
  row(29, {
    id: 'consent_receipts',
    data: 'consent_receipts',
    keptFor: 'retention_until; the period is set with the lawyer (GAP-MOD16-10)',
    then: 'Deleted',
    jobs: ['retention.purge'],
  }),
  row(30, {
    id: 'message_client_ids',
    data: 'message_client_ids',
    keptFor: '7 days',
    then: 'Deleted',
    // DB-06 names retention.purge; the message purge already clears them (0093 pass c,
    // `chat.client_ids_retention_days`), so its job is named (coordinator, 21 Dec 2026; P-0736).
    jobs: ['messages.purge'],
  }),
  // Not a 1MM-DB-06 §5 row: group post idempotency keys (0134, GAP-MOD12-03), kept as
  // message_client_ids are; `purge_messages()` deletes them on the same key since 0238 (P-0835).
  {
    id: 'group_message_client_ids',
    data: 'group_message_client_ids',
    keptFor: '7 days',
    then: 'Deleted',
    jobs: ['messages.purge'],
    source: 'P-0835 (0134 comment, TRX-083; GAP-MOD12-14); not in 1MM-DB-06 §5',
  },
  // Not a 1MM-DB-06 §5 row: MOD-02's vendor probe results (no personal data), "Retention 30 days"
  // in the table's comment (0001) and [DD §13]; purged since P-1289 (TRX-1063; GAP-MOD02-38).
  {
    id: 'vendor_health_checks',
    data: 'vendor_health_checks (vendor.health probe results)',
    keptFor: '30 days after the probe (checked_at)',
    then: 'Deleted',
    jobs: ['retention.purge'],
    source: '[DD §13]; 0001 table comment; P-1289 (TRX-1063; GAP-MOD02-38); not in 1MM-DB-06 §5',
  },
  // Not a 1MM-DB-06 §5 row: MOD-17's security incident register, kept 7 years (MOD-17 plan §3.1);
  // purged since P-1324 (TRX-1098; GAP-MOD17-14), a legal-held incident kept (scope 0356).
  {
    id: 'security_incidents',
    data: 'security_incidents (the security incident register)',
    keptFor: '7 years after resolution (resolved_at), unless a legal hold names the incident',
    then: 'Deleted',
    jobs: ['retention.purge'],
    source: 'MOD-17 plan §3.1; P-1324 (TRX-1098; GAP-MOD17-14); not in 1MM-DB-06 §5',
  },
  // Not a 1MM-DB-06 §5 row: help votes, which [TR §16.1] and TRX-058 keep 24 months with tickets
  // and feedback; purged since P-1321 (TRX-1095; GAP-MOD14-17).
  {
    id: 'help_article_votes',
    data: 'help_article_votes ("Was this helpful?" votes, members\' and visitors\')',
    keptFor: '24 months after the vote (created_at)',
    then: "Deleted; a member's vote is kept while a legal hold covers the member",
    jobs: ['retention.purge'],
    source: '[TR §16.1]; TRX-058; P-1321 (TRX-1095; GAP-MOD14-17); not in 1MM-DB-06 §5',
  },
];

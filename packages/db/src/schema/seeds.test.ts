import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, count, eq, inArray, isNull, like, not, or, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import {
  databaseReady,
  TEST_CATALOGUE_KEY_PREFIX,
  TEST_ADMIN_AREA_PREFIX,
  TEST_COUNTRY_CODES,
  TEST_JOB_PREFIX,
  TEST_KEY_PREFIX,
  TEST_LANGUAGE_CODE,
  TEST_SECRET_REF_PREFIX,
  TEST_STORE_URL_PREFIX,
  withSharedTablesLock,
} from '../test-env';
import {
  appVersions,
  cities,
  countries,
  featureFlags,
  i18nStrings,
  languages,
  maintenanceWindows,
  messageEffects,
  options,
  optionSets,
  prompts,
  rateLimitPolicies,
  remoteConfig,
  reportReasons,
  siteSettings,
  vendorSettings,
  workerJobs,
} from './index';

// MOD-02-DB-01: the platform seeds, read through the MOD-02 models (MOD-02 plan §3.1 "Seeds
// already in the baseline"), and MOD-02 rule 24, the launch seeds [ADM A31], [OD-01], [OD-09].
// The counts are the migrated database's: the baseline [SQL] plus the later migrations named
// beside each one. A migration that changes a seed changes its count here, with its reason.
// The API and worker suites share CI's database and run beside this one, so every read leaves out
// the rows they add, by the markers in `test-env.ts` (P-0182, P-0185); a seeded row they change
// for a moment (`pcm` as an app locale) is read under the shared-tables lock they hold for it.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-02 seeds on PostgreSQL', () => {
  let admin: Database;
  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
  });
  afterAll(() => admin.close());

  const keysOf = async (rows: Promise<{ key: string }[]>) =>
    (await rows).map((row) => row.key).sort();

  test('remote_config: 317 keys, 68 public, 23 not set', async () => {
    // 86 in the baseline, 11 added by 0007 (TRX change set), 13 by 0009 (admin access), 4 by
    // 0014 (admin sign-in alerts, none public); 0018 (MOD-03) removes 3 (one public,
    // login.lockout_minutes) and adds 2, neither public; 0025 (MOD-02-WRK-01) adds 3, none public;
    // 0030 (TRX-170) adds site.help_cache_limit, public; 0032 (TRX-173) adds
    // analytics.batch_max_events, not public and not set; 0033 (GAP-MOD11-08) adds
    // newsletter.confirm_resend_hours, not public; 0041 (GAP-MOD01-59) adds
    // admin.trusted_device_enforcement, not public; 0043 (P-0339) adds the four e-mail layout
    // keys, not public, set to an empty string (not null) until the owner fills them; 0049
    // (TRX-069, MOD-04-API-01) adds profile.strength_weights, not public; 0051 (TRX-203) adds
    // prompts.remove_undo_seconds, public; 0052 (TRX-204, MOD-04-API-04) adds 3 media upload
    // limits, two of them public; 0053 (TRX-206, MOD-04-API-05) adds media.bulk_decide_max, not
    // public; 0055 (GAP-MOD05-05) adds 4, one public (appeals.restricted_text_max); 0057
    // (GAP-MOD05-11) adds admin.member360_overview_items, not public; 0058 (TRX-219, P-0407) adds
    // media.variant_url_ttl_seconds, not public; 0062
    // (GAP-MOD07-05, TRX-227) adds the three Spotlight schedule keys, none public, two not set
    // (spotlight.peak_window, spotlight.turn_minutes); 0063 (TRX-230, MOD-06-WRK-01) adds
    // badge.autodecide_rules, not public and not set;
    // 0066 (GAP-MOD07-12, TRX-233) adds discovery.distance_bands_km, public; 0084 (P-0450,
    // GAP-MOD08-28) adds the three chat PLACEHOLDER keys, all set, two of them public (the
    // composer caps); 0092 (P-0472, TRX-267) adds realtime.socket_frames_per_minute, not public;
    // 0093 (P-0457, TRX-268) adds four chat retention keys, none public, all set (the two that
    // delete members' messages at the owner's 90 and 30 days); 0097 (TRX-273,
    // MOD-09-DB-01) adds evidence.viewer_idle_minutes and reports.evidence_message_count, neither
    // public; 0098 (TRX-275, P-0482) adds trust.signal_weights and
    // abuse_rules.max_active_regex_per_surface, neither public; 0102 (GAP-MOD09-46, P-0490) adds
    // cases.age_check_due_days, not public, set to 7 (owner, 14 Dec 2026); 0111 (TRX-292, P-0503) adds
    // appeals.evidence_max, public, set to 5 (owner, 14 Dec 2026); 0114 (TRX-294, P-0505) adds
    // media.evidence_unattached_days, not public, set to 7 (owner decision, 14 Dec 2026); 0152
    // (TRX-052, P-0553) adds cms.preview_link_days and cms.stat_max_age_days, neither public, both
    // set; 0153 (P-0554, TRX-339) adds forms.min_submit_seconds and forms.token_ttl_seconds, neither
    // public; 0160 (P-0562, TRX-347) adds the four web_uploads.* limits, none public; 0163 (P-0565,
    // TRX-350) adds contact.retention_months and the two attachment caps, none public; 0164
    // (P-0567, TRX-352) adds web_uploads.orphan_hours, not public; 0192 (P-0560, TRX-386) adds
    // notifications.unsubscribe_token_days, not public.
    // Public: 41 in the baseline, 4 of the added keys, and 2 SLA keys made public by 0007 (SC-11),
    // less the one 0018 removes, plus 0030's, 0051's, 0052's two, 0055's, 0066's, 0084's two and 0111's.
    // 0113 (TRX-293) adds the three store links of GAP-MOD10-08, all public and set. 0117 (TRX-297)
    // adds plans.cache_max_age_seconds, set and not public; 0149 (GAP-MOD12-35) adds
    // groups.invite_decline_cooldown_days, not public; 0158 (GAP-MOD12-36) adds groups.reaction_set,
    // public and not set until the owner's list (TRX-101).
    const [row] = await admin.db
      .select({
        all: count(),
        public: sql<number>`count(*) FILTER (WHERE ${remoteConfig.isPublic})::int`,
        notSet: sql<number>`count(*) FILTER (WHERE ${remoteConfig.value} = 'null'::jsonb)::int`,
      })
      .from(remoteConfig)
      .where(sql`NOT starts_with(${remoteConfig.key}, ${TEST_KEY_PREFIX})`);
    // 0175 (GAP-MOD12-45) adds groups.pinned_max, public, set to 3 (coordinator-decided). 0185
    // (TRX-309) adds the two webhooks.retry settings, set and neither public. 0204 (TRX-433,
    // P-0652) adds retention.report_evidence_months, not public, set to 12. 0214 (TRX-460, P-0680)
    // adds safety.auto_restrict_case_sla_minutes, not public, set to 1440 (proposed, GAP-MOD09-84).
    // 0222 (TRX-536, P-0759) adds privacy.evidence_retention_days, not public, set to 90. 0224
    // (TRX-552, P-0777) adds discovery.distance_steps_km, public, set (proposed, GAP-MOD07-06).
    // 0226 (TRX-557, P-0782) adds dm_request.filter_min_score, not public, set to 0.7. 0234
    // (TRX-580, P-0805) adds chat.reaction_set, public, not set (GAP-MOD08-09). 0237
    // (TRX-544, P-0769) adds cms.media.mime_types and cms.media.max_bytes, neither public, both set.
    // 0243 (TRX-618, P-0844) adds network.max_range_days, not public, set to 31. 0249 (TRX-628,
    // P-0854) adds cms.press.link_check_max_age_days, not public, set to 7. 0251 (TRX-645,
    // P-0870) adds billing.chargeback_case_sla_minutes, not public, set to 1440 (GAP-MOD10-102).
    // 0256 (TRX-661, P-0886) adds media.pending_upgrade_days, not public, set to 30 (GAP-MOD10-104).
    // 0257 (TRX-651, P-0876) adds billing.payouts_import_max_rows, not public, set to 5000.
    // 0258 (TRX-676, P-0901) adds billing.web_app_url, public, not set (the owner's, at deploy).
    // 0259 (TRX-632, P-0858) adds careers.application_retention_months and
    // careers.future_roles_retention_months, neither public, set to 12 and 24.
    // 0260 (TRX-633, P-0859) adds web_uploads.mime_types.cv, not public, set (PDF and DOCX).
    // 0261 (TRX-688, P-0913) adds stories.confirm_token_days, not public, set (7).
    // 0277 (TRX-753, P-0978) adds analytics.client, public, set (its key and host inside are null).
    // 0279 (TRX-755, P-0980) adds analytics.installs_import_max_rows, not public, set to 5000.
    // 0281 (TRX-768, P-0993) adds storage.download_url_seconds (300) and vendors.r2.timeout_ms
    // (5000), neither public, both set.
    // 0283 (TRX-777, P-1001) adds six, none public: analytics.min_cell_size,
    // analytics.mau_window_days, analytics.funnel_windows_days and stats.refresh_minutes, set;
    // help.min_votes_for_rate and waitlist.invite_valid_days, not set.
    // 0285 (TRX-778, P-1002) adds dm_request.spam_weights, not public, set to P-0782's numbers.
    // 0287 (TRX-779, P-1003) adds 14 limit keys (realtime, network, platform, admin), none public.
    // 0289 (TRX-783, P-1007) adds 14 list and page sizes, none public, all set.
    // 0290 (TRX-784, P-1008) adds 16 worker and placeholder keys, all set; reports.screenshots_max
    // is public.
    // 0291 (TRX-646, P-0871) adds investors.grant_link_days, not public, set (7).
    // 0293 (TRX-781, P-1005) adds eight vendor timeout keys (vendors.*.timeout_ms), none public,
    // all set. 0297 (TRX-782, P-1006) adds vendors.redis.command_timeout_ms (100) and
    // publish_timeout_ms (1000), neither public, both set.
    // 0305 (TRX-813, P-1037) adds webhooks.retention_days, not public, set (180).
    // 0307 (TRX-825, P-1049) adds sms.allowed_countries, not public, set (the launch markets).
    // 0308 (TRX-826, P-1050) adds login.wrong_password_delay_ms, not public, set (2000).
    // 0310 (TRX-829, P-1053) adds retention.age_check_id_days, not public, set to 365.
    // 0318 (TRX-830, P-1054) adds media.moderation_purge_days, media.face_no_match_purge_days,
    // media.process.max_attempts and media.process.retry_minutes, none public, all set.
    // 0319 (TRX-846, P-1070) adds retention.story_withdrawn_media_hours, set (24), and
    // retention.cms_archived_media_days, not set (counsel), neither public.
    // 0320 (TRX-862, P-1086) adds safety.ack_alert_minutes (5), erasure.alert_after_attempts (3),
    // jobs.stuck_item_hours (24) and reports.unbelled_alert_minutes (15), none public, all set.
    // 0323 (TRX-863, P-1087) adds vendor.down_threshold, not public, set (3).
    // 0328 (TRX-865, P-1089) adds 26: the alerts.slo.*, alerts.error_spike.* and
    // safety.escalate_stale_minutes keys, and P-1099's alerts.latency.*, alerts.badge_sla.*,
    // alerts.notification_failures.* and alerts.webhook_signatures.*, none public, all set.
    // 0343 (TRX-953, P-1179) adds web_uploads.mime_types.story_photo, not public, set (JPEG).
    // 0346 (TRX-819, P-1043) adds admin.export_link_ttl_minutes (60), not public, set.
    // 0348 (TRX-1040, P-1266) adds groups.icon_keys, public, not set (GAP-MOD12-26).
    // 0351 (TRX-1066, P-1292) adds billing.web_renewal_buffer_hours (24), not public, set.
    // 0352 (TRX-1050, P-1276) adds intro.extended_seconds, not public, set (120).
    // 0359 (TRX-1123, P-1348) adds admin.display_timezone and analytics.overview_ranges_days,
    // neither public, both set.
    // 0361 (TRX-1120, P-1345) adds verification.liveness_pass_confidence and
    // media.face_match_threshold, not public, not set (GAP-MOD06-35).
    // 0364 (TRX-1137, P-1362) adds vendors.aws.index_faces_timeout_ms (5000, private).
    // 0374 (TRX-1183, P-1408) adds preferences.pool_low_threshold and realtime.poll_seconds,
    // both public and set.
    // 0384 (TRX-1242, P-1467) adds verification.duplicate_face_threshold (80), not public, set.
    // 0385 (TRX-1252, P-1477) adds verification.duplicate_face_search_enabled (false), not public, set.
    expect(row).toEqual({ all: 317, public: 68, notSet: 23 });
    const [snooze] = await admin.db
      .select()
      .from(remoteConfig)
      .where(eq(remoteConfig.key, 'app.recommended_update_snooze_days'));
    expect(snooze).toMatchObject({ value: 3, isPublic: true });
  });

  // Seeded flags only: the API's tests add `test.` flags while this suite runs beside them.
  const seededFlags = () =>
    admin.db
      .select()
      .from(featureFlags)
      .where(sql`NOT starts_with(${featureFlags.key}, ${TEST_KEY_PREFIX})`);

  test('feature_flags: the 11 launch switches, every enabled one at 100%', async () => {
    const flags = await seededFlags();
    const state = Object.fromEntries(flags.map((flag) => [flag.key, flag.enabled]));
    expect(state).toEqual({
      'calls.enabled': false,
      'locale.fr': false,
      'locale.pcm': true,
      'groups.enabled': true,
      'spotlight.enabled': true,
      'discovery.international': true,
      'payments.flutterwave_web': true,
      'payments.flutterwave_link_out': false,
      'registration.open': true,
      'offers.enabled': false,
      'verification.carrier_check': false,
    });
    for (const flag of flags.filter((each) => each.enabled)) {
      expect(flag.rolloutPercent).toBe(100);
    }
  });

  // 15 in the baseline [TR §13.3], otp.send.email from 0021 (GAP-MOD03-15) and
  // otp.phone_start.ip from 0027 (GAP-MOD03-37), admin.search from 0028 (GAP-MOD00-81),
  // admin.abuse_rule_test from 0107 (GAP-MOD09-62) and the four billing policies from 0113
  // (GAP-MOD10-09, owner 14 Dec 2026), and group_messages.user from 0134 (GAP-MOD12-04, TRX-315).
  // share.read, trusted_contacts.add and safety.help from 0141 (GAP-MOD13-07).
  test('rate_limit_policies: the 57 policies', async () => {
    // Seeded policies only: the API's rate-limit tests add `test.` policies while this suite runs.
    // 0193 (P-0610, TRX-395) adds the two `public.unsubscribe.*` policies; 0233 (P-0802, TRX-577)
    // adds `privacy.request`; 0301 (P-1032, TRX-808) adds `member.location`; 0304 (P-1038, TRX-814)
    // adds `webhooks.inbound`; 0307 (P-1049, TRX-825) adds the phone step's, the paid sends'
    // and the reset start's six; 0308 (P-1050, TRX-826) the three counted without a row and the
    // per-address sign-in pause; 0311 (P-1055, TRX-831) `media.complete`; 0321 (P-1051, TRX-827) the
    // code checks per address, call starts, story partner mails and six per-form caps; 0379 (P-1423,
    // TRX-1198) `admin.test_send`; 0381 (P-1446, TRX-1221) `verify_phone.confirm.account` (57).
    const seeded = admin.db
      .select({ key: rateLimitPolicies.key })
      .from(rateLimitPolicies)
      .where(sql`NOT starts_with(${rateLimitPolicies.key}, ${TEST_KEY_PREFIX})`);
    expect(await keysOf(seeded)).toEqual([
      'admin.abuse_rule_test',
      'admin.login',
      'admin.search',
      'admin.test_send',
      'billing.checkout',
      'billing.reads',
      'billing.restore',
      'billing.trial',
      'calls.user',
      'chat.actions',
      'chat.typing',
      'discovery.count',
      'events.user',
      'export.user',
      'feedback.send',
      'group_messages.user',
      'login.account',
      'login.account_ip',
      'login.ip',
      'media.complete',
      'media.upload',
      'member.location',
      'messages.daily',
      'messages.user',
      'otp.phone_start.ip',
      'otp.send',
      'otp.send.email',
      'otp.verify.email',
      'otp.verify.ip',
      'otp.verify.sms',
      'privacy.request',
      'public.forms',
      'public.forms.careers_apply',
      'public.forms.contact',
      'public.forms.investor_contact',
      'public.forms.newsletter',
      'public.forms.story_submission',
      'public.forms.waitlist',
      'public.unsubscribe.ip',
      'public.unsubscribe.token',
      'reactions.user',
      'reports.user',
      'reset.start.global',
      'reset.start.ip',
      'safety.help',
      'share.read',
      'signup.device',
      'signup.ip',
      'sms.country',
      'sms.global',
      'stories.partner_mail',
      'support.messages',
      'trusted_contacts.add',
      'verify_phone.account',
      'verify_phone.confirm.account',
      'verify_phone.ip',
      'webhooks.inbound',
    ]);
  });

  test('rate_limit_policies: the paid sends fail closed; the sign-in pause is per address (0308)', async () => {
    const closed = admin.db
      .select({ key: rateLimitPolicies.key })
      .from(rateLimitPolicies)
      .where(sql`${rateLimitPolicies.failClosed}`);
    // 0321 (P-1051, TRX-827) adds call starts, story partner mails and the per-form caps of the
    // forms that mail the address typed in them; 0379 (P-1423) an admin's test sends; 0381 (P-1446)
    // B2's per-member cap.
    expect(await keysOf(closed)).toEqual([
      'admin.test_send',
      'calls.user',
      'otp.send',
      'otp.send.email',
      'public.forms.careers_apply',
      'public.forms.contact',
      'public.forms.investor_contact',
      'public.forms.newsletter',
      'public.forms.story_submission',
      'public.forms.waitlist',
      'reset.start.global',
      'reset.start.ip',
      'signup.ip',
      'sms.country',
      'sms.global',
      'stories.partner_mail',
      'verify_phone.account',
      'verify_phone.confirm.account',
      'verify_phone.ip',
    ]);
    const login = await admin.db
      .select({
        key: rateLimitPolicies.key,
        max: rateLimitPolicies.maxRequests,
        window: rateLimitPolicies.windowSeconds,
        lockout: rateLimitPolicies.lockoutSeconds,
      })
      .from(rateLimitPolicies)
      .where(sql`${rateLimitPolicies.key} IN ('login.account', 'login.account_ip')`)
      .orderBy(rateLimitPolicies.key);
    expect(login).toEqual([
      { key: 'login.account', max: 30, window: 900, lockout: null },
      { key: 'login.account_ip', max: 5, window: 900, lockout: 900 },
    ]);
  });

  test('vendor_settings: 13 vendors, no secret referenced, carrier off', async () => {
    const vendors = await admin.db.select().from(vendorSettings);
    expect(vendors.map((row) => row.vendor).sort()).toEqual([
      'carrier',
      'cloudflare',
      'daily',
      'expo_push',
      'flutterwave',
      'google_places',
      'liveness',
      'posthog',
      'resend',
      'revenuecat',
      'termii',
      'twilio',
      'whatsapp',
    ]);
    // The API's vendor tests set a marked reference on `daily` for their run.
    expect(
      vendors.filter(
        (row) => row.secretRef !== null && !row.secretRef.startsWith(TEST_SECRET_REF_PREFIX),
      ),
    ).toEqual([]);
    expect(vendors.find((row) => row.vendor === 'carrier')?.settings).toMatchObject({
      enabled: false,
    });
  });

  // The title names no count, so MOD-02's gate proof (rule 17) still matches when a migration adds a
  // job; the count is asserted below.
  test('worker_jobs: none both destructive and runnable now', async () => {
    // 66 in the baseline (54 + 12 in v3.4), 4 added by 0007, `i18n.publish` by 0015 (TRX-127),
    // `admin.break_glass.expire` by 0016 (TRX-123), 2 by 0018 (TRX-131),
    // `admin.grants.expire_audit` by 0047 (TRX-198), `face_template.delete` by 0060 (TRX-225),
    // `liveness.template` by 0061 (TRX-226), `blocks.finalize` by 0106 (TRX-286),
    // `invoices.render` by 0113 (TRX-293), `media.evidence_purge` by 0114 (TRX-294) and
    // `billing.disputes_sync` by 0125 (TRX-308),
    // `web_uploads.scan` by 0138 (P-0537, TRX-322; 0164, TRX-352, finds it there), and
    // `cms.media.process` and `site.rebuild` by 0152 (TRX-058), and
    // `contact.route_submissions` by 0198 (TRX-424), `reports.urgent_notify` by 0202 (TRX-432),
    // and `abuse.auto_restrict` by 0214 (TRX-460), and `privacy_evidence.process` by 0222
    // (TRX-536), `webhooks.scrub` by 0305 (TRX-813; destructive, so not runnable now),
    // `evidence.freeze` by 0316 (TRX-839), `safety.escalations_unacked` by 0320 (TRX-862), and
    // `slo.evaluate` and `ops.checks` by 0328 (TRX-865), and `billing.period_end` by 0350
    // (TRX-1059), and `billing.renewal_watch` by 0351 (TRX-1066), and `faces.reconcile` by 0368
    // (TRX-1143; destructive, so not runnable now).
    // Seeded jobs only: the API and worker tests add `test_wrk_` rows while this suite runs.
    const jobs = await admin.db
      .select()
      .from(workerJobs)
      .where(sql`NOT starts_with(${workerJobs.name}, ${TEST_JOB_PREFIX})`);
    expect(jobs).toHaveLength(96);
    expect(jobs.filter((job) => job.isDestructive && job.runNowAllowed)).toEqual([]);
  });

  test('languages: 34, of which en, pcm and fr are the app locales [DDR M21]', async () => {
    const rows = await withSharedTablesLock(
      () =>
        admin.db
          .select()
          .from(languages)
          .where(sql`NOT (${languages.code} ~ ${TEST_LANGUAGE_CODE.source})`),
      url,
    );
    expect(rows).toHaveLength(34);
    expect(
      rows
        .filter((row) => row.isAppLocale)
        .map((row) => row.code)
        .sort(),
    ).toEqual(['en', 'fr', 'pcm']);
  }, 120_000);

  test('catalogues: option sets, options, prompts, message effects, report reasons', async () => {
    const counted = async (table: PgTable) =>
      (await admin.db.select({ n: count() }).from(table))[0]?.n;
    // Test rows carry the db test marker in their key (P-0185; message effects since P-0613).
    const seededCount = async (table: typeof options | typeof prompts | typeof messageEffects) =>
      (
        await admin.db
          .select({ n: count() })
          .from(table)
          .where(sql`NOT starts_with(${table.key}, ${TEST_CATALOGUE_KEY_PREFIX})`)
      )[0]?.n;
    expect(await counted(optionSets)).toBe(18);
    expect(await seededCount(options)).toBe(101);
    expect(await seededCount(prompts)).toBe(8);
    expect(await seededCount(messageEffects)).toBe(4);
    expect(
      await keysOf(
        admin.db
          .select({ key: reportReasons.key })
          .from(reportReasons)
          .where(sql`NOT starts_with(${reportReasons.key}, ${TEST_CATALOGUE_KEY_PREFIX})`),
      ),
    ).toEqual(['fake', 'harass', 'minor', 'money', 'offline', 'other', 'photos']);
    // A message effect is never below CLASSIC (rule 18).
    const effects = await admin.db.select().from(messageEffects);
    expect(effects.filter((effect) => !['CLASSIC', 'SUPER'].includes(effect.minRole))).toEqual([]);
  });

  test('site_settings: 16 keys; the banner off, maintenance off and exempting safety reports', async () => {
    const rows = await admin.db.select().from(siteSettings);
    expect(rows).toHaveLength(16);
    const byKey = new Map(rows.map((row) => [row.key, row.value]));
    expect(byKey.get('banner')).toMatchObject({ enabled: false });
    expect(byKey.get('maintenance')).toMatchObject({
      enabled: false,
      exempt_forms: ['safety_report', 'consent_receipts'],
    });
  });

  test('no seed yet for app_versions and maintenance_windows', async () => {
    const [versions] = await admin.db
      .select({ n: count() })
      .from(appVersions)
      .where(sql`NOT starts_with(${appVersions.storeUrl}, ${TEST_STORE_URL_PREFIX})`);
    const [windows] = await admin.db
      .select({ n: count() })
      .from(maintenanceWindows)
      .where(sql`NOT starts_with(${maintenanceWindows.messageKey}, ${TEST_KEY_PREFIX})`);
    expect([versions?.n, windows?.n]).toEqual([0, 0]);
  });

  test('i18n_strings: only the 53 English names 0015 seeds, published (TRX-127 (3))', async () => {
    const testCountryKeys = TEST_COUNTRY_CODES.map((code) => `country.${code.toLowerCase()}`);
    const names = await admin.db
      .select({ locale: i18nStrings.locale, status: i18nStrings.status })
      .from(i18nStrings)
      .where(
        and(
          sql`(${i18nStrings.key} LIKE 'lang.%' OR ${i18nStrings.key} LIKE 'country.%')`,
          // A test country's name, if a suite running alongside gives it one (P-0308).
          not(inArray(i18nStrings.key, testCountryKeys)),
        ),
      );
    expect(names).toHaveLength(53);
    expect(names.every((row) => row.locale === 'en' && row.status === 'published')).toBe(true);
  });

  describe('rule 24: the launch seeds [ADM A31], [OD-01], [OD-09]', () => {
    test('offers off, international discovery on', async () => {
      const flags = await seededFlags();
      const state = Object.fromEntries(flags.map((flag) => [flag.key, flag.enabled]));
      expect(state['offers.enabled']).toBe(false);
      expect(state['discovery.international']).toBe(true);
    });

    test('only NG is a launch market, and only NG has an emergency number: 112', async () => {
      const rows = await admin.db
        .select()
        .from(countries)
        .where(not(inArray(countries.iso2, [...TEST_COUNTRY_CODES])));
      // 6 in the first baseline insert (NG, GH, KE, CI, GB, US) and the 13 M47 dial-code countries.
      expect(rows).toHaveLength(19);
      expect(rows.filter((row) => row.isLaunchMarket).map((row) => row.iso2)).toEqual(['NG']);
      expect(
        rows
          .filter((row) => row.emergencyNumber !== null)
          .map((row) => [row.iso2, row.emergencyNumber]),
      ).toEqual([['NG', '112']]);
    });

    test('Lagos live, other Nigerian cities beta, every other city waitlist', async () => {
      const rows = await admin.db
        .select({
          country: cities.country,
          name: cities.name,
          adminArea: cities.adminArea,
          marketStatus: cities.marketStatus,
        })
        .from(cities)
        .where(
          and(
            not(inArray(cities.country, [...TEST_COUNTRY_CODES])),
            // Cities API suites add in Nigeria (member setup, announcements) on the same database.
            or(isNull(cities.adminArea), not(like(cities.adminArea, `${TEST_ADMIN_AREA_PREFIX}%`))),
          ),
        );
      const shown = rows.filter((row) => row.marketStatus !== null);
      expect(shown.filter((row) => row.marketStatus === 'live')).toEqual([
        { country: 'NG', name: 'Lagos', adminArea: expect.anything(), marketStatus: 'live' },
      ]);
      const nigerian = shown.filter((row) => row.country === 'NG' && row.name !== 'Lagos');
      expect(nigerian.length).toBeGreaterThan(0);
      expect(nigerian.filter((row) => row.marketStatus !== 'beta')).toEqual([]);
      expect(
        shown.filter((row) => row.country !== 'NG' && row.marketStatus !== 'waitlist'),
      ).toEqual([]);
      // Lagos areas (Ikeja, Lekki, Victoria Island, Yaba) are rows with admin_area Lagos and no
      // market status: searchable, not on the website strip (v3.4 M23, `cities.admin_area`).
      const unshown = rows.filter((row) => row.marketStatus === null);
      expect(unshown.map((row) => row.name).sort()).toEqual([
        'Ikeja',
        'Lekki',
        'Victoria Island',
        'Yaba',
      ]);
      expect(unshown.every((row) => row.country === 'NG' && row.adminArea === 'Lagos')).toBe(true);
    });
  });

  // P-0971 (TRX-746): MOD-19 section 2 ("Deferred, verified as off") and the section 3.1 rows
  // the launch-state audit (`launch:audit`, MOD-19-QA-06) reads, as seeded. The last two are what
  // the audit must catch in production: they are set there by an admin, never by a seed.
  describe('MOD-19 sections 2 and 3.1: the launch state as seeded', () => {
    test('the deferred switches are off: calls, offers, the carrier check, French', async () => {
      const flags = await seededFlags();
      const state = Object.fromEntries(flags.map((flag) => [flag.key, flag.enabled]));
      for (const key of [
        'calls.enabled',
        'offers.enabled',
        'verification.carrier_check',
        'locale.fr',
      ]) {
        expect([key, state[key]]).toEqual([key, false]);
      }
    });

    test('beta cities need an invite, and no refund waits for approval (threshold 0)', async () => {
      const rows = await admin.db
        .select({ key: remoteConfig.key, value: remoteConfig.value })
        .from(remoteConfig)
        .where(
          inArray(remoteConfig.key, [
            'markets.beta_requires_invite',
            'billing.refund_approval_threshold_usd_cents',
          ]),
        );
      expect(Object.fromEntries(rows.map((row) => [row.key, row.value]))).toEqual({
        'markets.beta_requires_invite': true,
        'billing.refund_approval_threshold_usd_cents': 0,
      });
    });

    test("NG's 112 is seeded unverified: an admin verifies it before go-live", async () => {
      const [ng] = await admin.db
        .select({
          number: countries.emergencyNumber,
          by: countries.emergencyNumberVerifiedBy,
          at: countries.emergencyNumberVerifiedAt,
        })
        .from(countries)
        .where(eq(countries.iso2, 'NG'));
      expect(ng).toEqual({ number: '112', by: null, at: null });
    });

    test('seeded prices carry TBD: product ids until the store ids are set [OD-08], [OD-12]', async () => {
      const rows = (await admin.db.execute(sql`
        SELECT pr.provider_product_id AS id, p.code, pr.provider::text AS provider
          FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE starts_with(pr.provider_product_id, 'TBD:')`)) as unknown as {
        id: string;
        code: string;
        provider: string;
      }[];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.id).toBe(`TBD:${row.code}:${row.provider}`);
    });
  });
});

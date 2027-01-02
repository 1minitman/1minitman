import { formatCharged } from '@1minitman/i18n';
import {
  MEMBER_360_PAGE_SIZE,
  MEMBER_360_SECTIONS,
  type Member360,
  type Member360Tab,
  type Member360TabResponse,
  type Member360TimelineItem,
} from '@1minitman/contracts';
import { type Database, type KeysetIdKind, type KeysetKind, type Tx } from '@1minitman/db';
import { remoteConfig } from '@1minitman/db/schema';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList, type PlannedPage } from '../../../platform/pagination';
import { adminScopes, withAuditedAdminTx, type AuditFn } from '../../admin-access';
import type { SignedVariant, VariantSigner } from '../../member-profile';
import {
  isSafetyChannelSql,
  SAFETY_CHANNEL,
  SAFETY_TICKET_PERMISSION,
  safetyTicketVisible,
} from '../../support';
import type {
  AdminAuditContext,
  Member360Reads,
  Member360TabInput,
} from '../application/member-360-ports';
import {
  ageOn,
  maskedMember,
  maskEmailOf,
  maskIp,
  maskPhoneOf,
  maskUserAgent,
} from '../domain/masking';
import {
  AUDIT_TARGET_KEY_TABLES,
  AUDITED_TABS,
  headerBanners,
  MEMBER_ID_AUDIT_TARGETS,
  MEMBER_ROW_AUDIT_TARGETS,
  MEMBER_TAB_VIEW_ACTION,
  NARROW_VIEW,
  OVERVIEW_ITEMS_KEY,
  overviewItems,
  TIMELINE_SKIPPED_ACTIONS,
  VIEW_FLAGS,
  VIEW_PERMISSIONS,
  type Member360Part,
  type MemberRowAuditTarget,
  type TabView,
} from '../domain/member-360';
import { IDENTIFIER_SEARCH_ACTION } from './directory-store';
import { memberInScope } from './member-scope';
import { recordMemberView } from './member-view';

/*
 * Member 360 reads on the admin pool (MOD-05-API-03a and 03b; plan §3.2 A10, §4.3 rules 2, 3,
 * 5–7; TRX-218).
 *
 * Each tab is a set of sections, each one query over tables §3.2 lists for the tab (rule 6,
 * `TAB_SOURCES`; the contract test reads every FROM and JOIN below). Columns are named in the
 * SQL, so a value the tab must never return is never selected (rule 5): no `profiles.location`,
 * no sensitive option value, no liveness session reference, no face template, no password hash,
 * no whole push token. Personal fields (rule 3) are selected under a `_` name and masked here
 * before they leave; a `_` field never reaches an answer.
 *
 * Sections that can grow are keyset pages of 25, newest first, through the platform's keyset
 * helpers; sections that are one row or a short bounded set (slots, languages, answers by set,
 * settings, counts) are read whole and never have a next page.
 *
 * MOD-05-API-03b: what a section shows can also depend on permissions the admin holds beside
 * the tab's own (`TabView`): the members behind blocks and identity links (`cases.read`), the
 * whole data requests (`privacy.requests`), billing and admin-action timeline items
 * (`billing.read`, `audit.read`). Without the permission the value is not selected at all.
 */

type Row = Record<string, unknown>;

/** A timestamp as ISO 8601 UTC with microseconds, as the audit reads write it. */
const iso = (value: SQL) =>
  sql`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
/** `iso` named as the answer's field. */
const at = (value: SQL, name: string) => sql`${iso(value)} AS ${sql.identifier(name)}`;
/** A select list. */
const cols = (list: SQL[]) => sql.join(list, sql`, `);

/** A live restriction: begun, not lifted, not ended. */
const LIVE = sql`r.lifted_at IS NULL AND r.starts_at <= now() AND (r.ends_at IS NULL OR r.ends_at > now())`;

/** The keyset helpers take a column; a section names its sort as SQL over its own aliases. */
const column = (value: SQL) => value as unknown as AnyPgColumn;

export interface SectionSpec {
  /**
   * The tables the section reads; each one of `TAB_SOURCES[tab]` or of `REFERENCE_CATALOGUES`.
   */
  sources: readonly string[];
  /**
   * The select list naming every column the section returns: constant SQL, or built for the
   * member and the admin's `TabView` (a column the view does not allow is selected as NULL).
   */
  columns: SQL | ((view: TabView, memberId: string) => SQL);
  /** `FROM … WHERE …` for the member; a paged section's page condition is ANDed on. */
  from: (memberId: string, view: TabView) => SQL;
  /**
   * A paged section: the newest first by `key`, ties broken by `id`. `hideId`: the tie-breaker
   * is not a field of the answer (a composite key, or a column the item already names).
   */
  keyset?: { key: SQL; kind: KeysetKind; id: SQL; idKind?: KeysetIdKind; hideId?: true };
  /** A whole section: its order. */
  order?: SQL;
  /** Masks the `_` fields into the answer's fields. */
  item?: (row: Row, today: Date, view: TabView) => Row;
  /** Without this view flag the section is empty and nothing is read (blocks: `cases.read`). */
  requires?: keyof TabView;
  /**
   * GAP-MOD05-14 (P-0674, TRX-454): a processed rendition to sign for the console. `variants` is
   * the `_` column holding `media_assets.variants`; `mediaId` the field naming the asset (in
   * `voice`, inside the voice object). The answer gains `url` and `url_expires_at` there: P-0407's
   * signer, audience `admin` (at most 5 minutes), or null while nothing is processed or wired.
   */
  signs?: { variants: string; mediaId: string; in?: 'voice' };
  /**
   * P-1464 (TRX-1239): without this view flag the section is left out of the answer and nothing
   * is read (not an empty section: the console shows no such section at all).
   */
  hidden?: keyof TabView;
}

/** Every view flag on: the widest query of each section, as the rule 6 and 5 tests read them. */
export const FULL_VIEW: TabView = {
  casesRead: true,
  safetyTickets: true,
  privacyRequests: true,
  billingRead: true,
  auditRead: true,
  legalHolds: true,
};

/** A section's select list for a view. */
export const columnsOf = (spec: SectionSpec, view: TabView, memberId: string): SQL =>
  typeof spec.columns === 'function' ? spec.columns(view, memberId) : spec.columns;

/** The member's id as a uuid parameter. */
const uid = (memberId: string) => sql`${memberId}::uuid`;

/**
 * P-1042 (TRX-818): for each audit target kind that names one of the member's rows, the ids of
 * the member's rows of that kind, as `target_id` text. Each table is read as a key only
 * (`AUDIT_TARGET_KEY_TABLES`); the subquery's alias never reaches a select list. A report names
 * its reported member only, never its reporter (MOD-09 rule 1); an identity link names both of
 * its members; a legal hold only when it holds the member's account (`scope_kind = 'user'`).
 */
const MEMBER_ROW_IDS: Record<MemberRowAuditTarget, (id: SQL) => SQL> = {
  account_restriction: (id) =>
    sql`SELECT kar.id::text FROM account_restrictions kar WHERE kar.user_id = ${id}`,
  age_verification_request: (id) =>
    sql`SELECT kav.id::text FROM age_verification_requests kav WHERE kav.user_id = ${id}`,
  appeal: (id) => sql`SELECT kap.id::text FROM appeals kap WHERE kap.user_id = ${id}`,
  badge_application: (id) =>
    sql`SELECT kba.id::text FROM badge_applications kba WHERE kba.user_id = ${id}`,
  billing_credit: (id) =>
    sql`SELECT kbc.id::text FROM billing_credits kbc WHERE kbc.user_id = ${id}`,
  data_export_requests: (id) =>
    sql`SELECT kde.id::text FROM data_export_requests kde WHERE kde.user_id = ${id}`,
  disputes: (id) =>
    sql`SELECT kdp.id::text FROM disputes kdp JOIN transactions kdt ON kdt.id = kdp.transaction_id
         WHERE kdt.user_id = ${id}`,
  entitlement_grant: (id) =>
    sql`SELECT keg.id::text FROM entitlement_grants keg WHERE keg.user_id = ${id}`,
  feedback: (id) => sql`SELECT kfb.id::text FROM feedback kfb WHERE kfb.user_id = ${id}`,
  identity_link: (id) =>
    sql`SELECT kil.id::text FROM identity_links kil
         WHERE kil.user_id = ${id} OR kil.linked_user_id = ${id}`,
  legal_holds: (id) =>
    sql`SELECT klh.id::text FROM legal_holds klh
         WHERE klh.scope_kind = 'user' AND klh.scope_id = ${id}`,
  invoices: (id) => sql`SELECT kin.id::text FROM invoices kin WHERE kin.user_id = ${id}`,
  media_asset: (id) => sql`SELECT kma.id::text FROM media_assets kma WHERE kma.user_id = ${id}`,
  moderation_case: (id) =>
    sql`SELECT kmc.id::text FROM moderation_cases kmc WHERE kmc.subject_user_id = ${id}`,
  privacy_requests: (id) =>
    sql`SELECT kpr.id::text FROM privacy_requests kpr WHERE kpr.user_id = ${id}`,
  prompt_answer: (id) => sql`SELECT kpa.id::text FROM prompt_answers kpa WHERE kpa.user_id = ${id}`,
  report: (id) => sql`SELECT krp.id::text FROM reports krp WHERE krp.reported_user_id = ${id}`,
  reverification_request: (id) =>
    sql`SELECT krv.id::text FROM reverification_requests krv WHERE krv.user_id = ${id}`,
  safety_escalation: (id) =>
    sql`SELECT kse.id::text FROM safety_escalations kse WHERE kse.user_id = ${id}`,
  subscriptions: (id) => sql`SELECT ksb.id::text FROM subscriptions ksb WHERE ksb.user_id = ${id}`,
  support_tickets: (id) =>
    sql`SELECT kst.id::text FROM support_tickets kst WHERE kst.user_id = ${id}`,
  transactions: (id) => sql`SELECT ktx.id::text FROM transactions ktx WHERE ktx.user_id = ${id}`,
};

/**
 * P-1042 (TRX-818): the audit rows that name the member (alias `al`), every kind of
 * `MEMBER_AUDIT_TARGETS` by its own target id, and an identifier search that found the member
 * among several (`after.member_ids`; one match is its `target_id`).
 */
export const memberAuditMatch = (memberId: string): SQL => {
  const id = uid(memberId);
  const direct = sql.join(
    MEMBER_ID_AUDIT_TARGETS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const clauses: SQL[] = [
    sql`(al.target_type IN (${direct}) AND al.target_id = ${memberId}::text)`,
    ...MEMBER_ROW_AUDIT_TARGETS.map(
      (kind) => sql`(al.target_type = ${kind} AND al.target_id IN (${MEMBER_ROW_IDS[kind](id)}))`,
    ),
    sql`(al.action = ${IDENTIFIER_SEARCH_ACTION}
         AND al.after -> 'member_ids' @> jsonb_build_array(${memberId}::text))`,
  ];
  return sql`(${sql.join(clauses, sql` OR `)})`;
};

/** A provider id's last four characters, cut in the database: the id never leaves it. */
const last4 = (value: SQL, name: string) =>
  sql`CASE WHEN char_length(${value}) > 4 THEN right(${value}, 4) ELSE '' END AS ${sql.identifier(name)}`;

/** Every section of every tab. Exported for the rule 6 contract test. */
export const SECTION_SPECS: {
  [T in Member360Tab]: Record<(typeof MEMBER_360_SECTIONS)[T][number], SectionSpec>;
} = {
  profile: {
    profile: {
      sources: ['profiles', 'industries'],
      columns: cols([
        sql`p.nickname`,
        sql`p.nickname_is_default`,
        at(sql`p.nickname_changed_at`, 'nickname_changed_at'),
        sql`p.birth_date::text AS _birth_date`,
        sql`p.gender::text AS gender`,
        sql`p.interested_in::text AS interested_in`,
        sql`p.intention::text AS intention`,
        sql`p.bio`,
        sql`p.height_cm::int AS height_cm`,
        sql`p.relationship_history`,
        sql`p.job_title`,
        sql`p.employer`,
        sql`p.show_employer`,
        sql`i.slug AS industry_slug`,
        sql`i.label_key AS industry_label_key`,
        sql`p.city_id`,
        sql`p.city_name`,
        sql`p.country::text AS country`,
        sql`p.location_source`,
        at(sql`p.location_updated_at`, 'location_updated_at'),
        sql`p.timezone`,
        sql`p.presence_pref::text AS presence_pref`,
        sql`p.status_note`,
        at(sql`p.status_note_expires_at`, 'status_note_expires_at'),
        sql`p.is_hidden`,
        sql`p.hidden_reason`,
        sql`p.spotlight_opt_out`,
        sql`p.show_distance`,
        sql`p.incognito`,
        at(sql`p.paused_at`, 'paused_at'),
        sql`p.profile_strength::int AS profile_strength`,
        sql`p.premium_sections_done::text[] AS premium_sections_done`,
        at(sql`p.updated_at`, 'updated_at'),
      ]),
      from: (id) =>
        sql`FROM profiles p LEFT JOIN industries i ON i.id = p.industry_id WHERE p.user_id = ${id}::uuid`,
      order: sql`p.user_id`,
      item: ({ _birth_date, ...row }, today) => ({
        ...row,
        age: ageOn(_birth_date as string | null, today),
      }),
    },
    nickname_history: {
      sources: ['nickname_history'],
      columns: cols([
        sql`h.nickname`,
        at(sql`h.used_from`, 'used_from'),
        at(sql`h.used_to`, 'used_to'),
        at(sql`h.held_until`, 'held_until'),
      ]),
      from: (id) => sql`FROM nickname_history h WHERE h.user_id = ${id}::uuid`,
      keyset: { key: sql`h.used_to`, kind: 'timestamp', id: sql`h.id` },
    },
    languages: {
      sources: ['profile_languages'],
      columns: sql`l.language_code, l.position::int AS position`,
      from: (id) => sql`FROM profile_languages l WHERE l.user_id = ${id}::uuid`,
      order: sql`l.position, l.language_code`,
    },
    vibes: {
      sources: ['profile_vibes'],
      columns: cols([
        sql`v.vibe_tag_id::int AS vibe_tag_id`,
        sql`v.source`,
        sql`v.position::int AS position`,
        at(sql`v.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM profile_vibes v WHERE v.user_id = ${id}::uuid`,
      order: sql`v.position, v.vibe_tag_id`,
    },
    // Rule 5: a sensitive set's options are never selected; only that it is answered.
    answers: {
      sources: ['profile_answers', 'option_sets', 'options'],
      columns: cols([
        sql`s.key AS set_key`,
        sql`s.label_key`,
        sql`(s.pii_class = 'sensitive') AS sensitive`,
        sql`s.needs_consent::text AS needs_consent`,
        sql`true AS answered`,
        at(sql`max(a.created_at)`, 'answered_at'),
        sql`CASE WHEN s.pii_class = 'sensitive' THEN NULL ELSE json_agg(json_build_object('key', o.key, 'label_key', o.label_key) ORDER BY o.sort, o.key) END AS options`,
      ]),
      from: (id) => sql`FROM profile_answers a
        JOIN option_sets s ON s.key = a.set_key
        JOIN options o ON o.id = a.option_id
        WHERE a.user_id = ${id}::uuid GROUP BY s.key`,
      order: sql`s.sort, s.key`,
    },
    partner_preferences: {
      sources: ['partner_preferences'],
      columns: cols([
        sql`pp.show_me::text AS show_me`,
        sql`pp.age_min::int AS age_min`,
        sql`pp.age_max::int AS age_max`,
        sql`pp.max_distance_km::int AS max_distance_km`,
        sql`pp.intentions::text[] AS intentions`,
        sql`pp.verified_only`,
        sql`pp.active_this_week`,
        sql`pp.include_international`,
        sql`pp.open_to_long_distance`,
        sql`pp.open_to_relocating`,
        sql`pp.open_when_travelling`,
        sql`pp.likes_sort`,
        sql`pp.likes_kinds`,
        at(sql`pp.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM partner_preferences pp WHERE pp.user_id = ${id}::uuid`,
      order: sql`pp.user_id`,
    },
    preference_sections: {
      sources: ['partner_preference_sections'],
      columns: cols([
        sql`ps.set_key`,
        sql`ps.is_dealbreaker`,
        at(sql`ps.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM partner_preference_sections ps WHERE ps.user_id = ${id}::uuid`,
      order: sql`ps.set_key`,
    },
    // Rule 5 as for answers: a sensitive set gives its count only.
    preference_options: {
      sources: ['partner_preference_options', 'option_sets', 'options'],
      columns: cols([
        sql`s.key AS set_key`,
        sql`(s.pii_class = 'sensitive') AS sensitive`,
        sql`count(*)::int AS count`,
        sql`CASE WHEN s.pii_class = 'sensitive' THEN NULL ELSE json_agg(json_build_object('key', o.key, 'label_key', o.label_key) ORDER BY o.sort, o.key) END AS options`,
      ]),
      from: (id) => sql`FROM partner_preference_options po
        JOIN option_sets s ON s.key = po.set_key
        JOIN options o ON o.id = po.option_id
        WHERE po.user_id = ${id}::uuid GROUP BY s.key`,
      order: sql`s.sort, s.key`,
    },
    international_countries: {
      sources: ['international_countries'],
      columns: cols([
        sql`ic.country::text AS country`,
        sql`ic.position::int AS position`,
        at(sql`ic.added_at`, 'added_at'),
      ]),
      from: (id) => sql`FROM international_countries ic WHERE ic.user_id = ${id}::uuid`,
      order: sql`ic.position, ic.country`,
    },
    settings: {
      sources: ['user_settings'],
      columns: cols([
        sql`us.theme::text AS theme`,
        sql`us.data_saver`,
        sql`us.haptics_enabled`,
        sql`us.sounds_enabled`,
        sql`us.reduce_motion`,
        sql`us.show_active_status`,
        sql`us.discreet_mode`,
        sql`us.quiet_hours_enabled`,
        sql`us.quiet_hours_start::text AS quiet_hours_start`,
        sql`us.quiet_hours_end::text AS quiet_hours_end`,
        sql`us.show_plan_ring`,
        sql`us.send_read_receipts`,
        at(sql`us.coach_tips_done_at`, 'coach_tips_done_at'),
        at(sql`us.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM user_settings us WHERE us.user_id = ${id}::uuid`,
      order: sql`us.user_id`,
    },
  },

  media: {
    slots: {
      sources: ['profile_media', 'media_assets'],
      columns: cols([
        sql`m.media_id::text AS media_id`,
        sql`a.kind::text AS kind`,
        sql`a.status::text AS status`,
        sql`a.face_match::text AS face_match`,
        sql`a.face_match_score::float8 AS face_match_score`,
        sql`a.face_count::int AS face_count`,
        sql`a.moderation_status::text AS moderation_status`,
        sql`a.moderation_labels`,
        sql`a.colour_filter_detected`,
        sql`a.ai_generated_score::float8 AS ai_generated_score`,
        sql`a.duration_ms`,
        at(sql`a.created_at`, 'uploaded_at'),
        sql`m.position::int AS position`,
        sql`m.is_main`,
        sql`m.hidden_reason`,
        at(sql`m.hidden_until`, 'hidden_until'),
        sql`a.variants AS _variants`,
      ]),
      from: (id) => sql`FROM profile_media m JOIN media_assets a ON a.id = m.media_id
        WHERE m.user_id = ${id}::uuid`,
      order: sql`m.position, m.media_id`,
      signs: { variants: '_variants', mediaId: 'media_id' },
    },
    // Photos and clips out of every slot, until their purge.
    history: {
      sources: ['media_assets', 'profile_media'],
      columns: cols([
        sql`a.kind::text AS kind`,
        sql`a.status::text AS status`,
        sql`a.face_match::text AS face_match`,
        sql`a.face_match_score::float8 AS face_match_score`,
        sql`a.face_count::int AS face_count`,
        sql`a.moderation_status::text AS moderation_status`,
        sql`a.moderation_labels`,
        sql`a.colour_filter_detected`,
        sql`a.ai_generated_score::float8 AS ai_generated_score`,
        sql`a.duration_ms`,
        at(sql`a.created_at`, 'uploaded_at'),
        at(sql`a.deleted_at`, 'deleted_at'),
        at(sql`a.purge_after`, 'purge_after'),
        sql`a.variants AS _variants`,
      ]),
      from: (id) => sql`FROM media_assets a
        WHERE a.user_id = ${id}::uuid AND a.kind IN ('photo', 'clip')
          AND NOT EXISTS (SELECT 1 FROM profile_media m WHERE m.media_id = a.id)
          AND (a.purge_after IS NULL OR a.purge_after > now())`,
      keyset: { key: sql`a.created_at`, kind: 'timestamp', id: sql`a.id` },
      signs: { variants: '_variants', mediaId: 'id' },
    },
  },

  prompts: {
    answers: {
      sources: ['prompt_answers', 'prompts', 'media_assets'],
      columns: sql`pa.id::text AS id, ${promptColumns()}, ma.variants AS _voice_variants`,
      from: (id) => sql`FROM prompt_answers pa JOIN prompts p ON p.id = pa.prompt_id
        LEFT JOIN media_assets ma ON ma.id = pa.media_id AND ma.user_id = pa.user_id
        WHERE pa.user_id = ${id}::uuid AND pa.removed_at IS NULL`,
      order: sql`pa.position, pa.id`,
      signs: { variants: '_voice_variants', mediaId: 'media_id', in: 'voice' },
    },
    removed: {
      sources: ['prompt_answers', 'prompts', 'media_assets'],
      columns: cols([
        promptColumns(),
        at(sql`pa.removed_at`, 'removed_at'),
        sql`pa.removed_by_kind::text AS removed_by_kind`,
        sql`pa.removed_reason_code`,
        at(sql`pa.undo_until`, 'undo_until'),
        sql`ma.variants AS _voice_variants`,
      ]),
      from: (id) => sql`FROM prompt_answers pa JOIN prompts p ON p.id = pa.prompt_id
        LEFT JOIN media_assets ma ON ma.id = pa.media_id AND ma.user_id = pa.user_id
        WHERE pa.user_id = ${id}::uuid AND pa.removed_at IS NOT NULL`,
      keyset: { key: sql`pa.removed_at`, kind: 'timestamp', id: sql`pa.id` },
      signs: { variants: '_voice_variants', mediaId: 'media_id', in: 'voice' },
    },
  },

  verification: {
    applications: {
      sources: ['badge_applications'],
      columns: cols([
        sql`b.status::text AS status`,
        sql`b.steps_done::text[] AS steps_done`,
        sql`b.current_step::text AS current_step`,
        sql`b.trigger_surface`,
        sql`b.auto_decided`,
        sql`b.risk_score::float8 AS risk_score`,
        sql`b.fix_step::text AS fix_step`,
        sql`b.decision_reason_code`,
        sql`b.member_message_key`,
        sql`b.decision_note`,
        sql`b.is_fraud`,
        sql`b.reviewer_admin_id::text AS reviewer_admin_id`,
        sql`b.payment_transaction_id::text AS payment_transaction_id`,
        sql`b.refund_id::text AS refund_id`,
        at(sql`b.started_at`, 'started_at'),
        at(sql`b.submitted_at`, 'submitted_at'),
        at(sql`b.sla_due_at`, 'sla_due_at'),
        at(sql`b.decided_at`, 'decided_at'),
        at(sql`b.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM badge_applications b WHERE b.user_id = ${id}::uuid`,
      keyset: { key: sql`b.started_at`, kind: 'timestamp', id: sql`b.id` },
    },
    records: {
      sources: ['verification_records'],
      columns: cols([
        sql`vr.kind::text AS kind`,
        sql`vr.vendor`,
        sql`vr.attempt_no::int AS attempt_no`,
        sql`vr.result::text AS result`,
        sql`vr.score::float8 AS score`,
        sql`vr.reason_codes`,
        sql`vr.badge_application_id::text AS badge_application_id`,
        at(sql`vr.created_at`, 'created_at'),
        at(sql`vr.expires_at`, 'expires_at'),
      ]),
      from: (id) => sql`FROM verification_records vr WHERE vr.user_id = ${id}::uuid`,
      keyset: { key: sql`vr.created_at`, kind: 'timestamp', id: sql`vr.id` },
    },
    // Never `vendor_session_id`: it is the vendor's handle on the video (rule 5).
    liveness_sessions: {
      sources: ['liveness_sessions'],
      columns: cols([
        sql`ls.vendor`,
        sql`ls.attempt_no::int AS attempt_no`,
        sql`ls.status::text AS status`,
        sql`ls.sent_to_manual_review`,
        at(sql`ls.video_deleted_at`, 'video_deleted_at'),
        at(sql`ls.created_at`, 'created_at'),
        at(sql`ls.completed_at`, 'completed_at'),
      ]),
      from: (id) => sql`FROM liveness_sessions ls WHERE ls.user_id = ${id}::uuid`,
      keyset: { key: sql`ls.created_at`, kind: 'timestamp', id: sql`ls.id` },
    },
    // Metadata only: never the sealed template reference or the de-duplication fingerprint (rule 5).
    face_template: {
      sources: ['face_templates'],
      columns: cols([
        sql`ft.vendor`,
        sql`ft.consent_record_id::text AS consent_record_id`,
        at(sql`ft.created_at`, 'created_at'),
        at(sql`ft.rotated_at`, 'rotated_at'),
        at(sql`ft.deleted_at`, 'deleted_at'),
        sql`ft.retained_for_ban`,
      ]),
      from: (id) => sql`FROM face_templates ft WHERE ft.user_id = ${id}::uuid`,
      order: sql`ft.user_id`,
    },
    carrier_checks: {
      sources: ['carrier_checks'],
      columns: cols([
        sql`cc.phone_number_id::text AS phone_number_id`,
        sql`cc.vendor`,
        sql`cc.trigger`,
        at(sql`cc.sim_swap_at`, 'sim_swap_at'),
        sql`cc.line_age_days`,
        sql`cc.number_type::text AS number_type`,
        sql`cc.is_roaming`,
        sql`cc.result::text AS result`,
        at(sql`cc.hold_until`, 'hold_until'),
        at(sql`cc.next_check_due_at`, 'next_check_due_at'),
        at(sql`cc.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM carrier_checks cc WHERE cc.user_id = ${id}::uuid`,
      keyset: { key: sql`cc.created_at`, kind: 'timestamp', id: sql`cc.id` },
    },
    // The number is masked here (rule 3) after its dial code, the longest `countries.dial_code`
    // it starts with (a reference catalogue, MOD-05-API-03b): `+234 *** *** 0123`.
    phones: {
      sources: ['phone_numbers', 'countries'],
      columns: cols([
        sql`n.e164::text AS _e164`,
        sql`(SELECT c.dial_code FROM countries c WHERE n.e164::text LIKE c.dial_code || '%' ORDER BY char_length(c.dial_code) DESC LIMIT 1) AS _dial_code`,
        sql`n.country::text AS country`,
        sql`n.number_type::text AS number_type`,
        sql`n.carrier_name`,
        at(sql`n.verified_at`, 'verified_at'),
        sql`n.verified_channel::text AS verified_channel`,
        sql`n.sign_in_enabled`,
        at(sql`n.sim_swap_detected_at`, 'sim_swap_detected_at'),
        at(sql`n.released_at`, 'released_at'),
        at(sql`n.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM phone_numbers n WHERE n.user_id = ${id}::uuid`,
      keyset: { key: sql`n.created_at`, kind: 'timestamp', id: sql`n.id` },
      item: ({ _e164, _dial_code, ...row }) => ({
        ...row,
        phone: typeof _e164 === 'string' ? maskPhoneOf(_e164, _dial_code as string | null) : null,
      }),
    },
    briefing_acks: {
      sources: ['safety_briefing_acks'],
      columns: cols([
        sql`sb.briefing_version`,
        sql`sb.cards_viewed::int[] AS cards_viewed`,
        at(sql`sb.acknowledged_at`, 'acknowledged_at'),
        at(sql`sb.expires_at`, 'expires_at'),
      ]),
      from: (id) => sql`FROM safety_briefing_acks sb WHERE sb.user_id = ${id}::uuid`,
      keyset: { key: sql`sb.acknowledged_at`, kind: 'timestamp', id: sql`sb.id` },
    },
    upgrade_progress: {
      sources: ['upgrade_progress'],
      columns: cols([
        sql`up.flow::text AS flow`,
        sql`up.step`,
        at(sql`up.completed_at`, 'completed_at'),
      ]),
      from: (id) => sql`FROM upgrade_progress up WHERE up.user_id = ${id}::uuid`,
      order: sql`up.completed_at DESC, up.flow, up.step`,
    },
    pending_actions: {
      sources: ['pending_actions'],
      columns: cols([
        sql`pa.kind`,
        sql`pa.target_user_id::text AS target_user_id`,
        sql`pa.target_ref::text AS target_ref`,
        sql`pa.gate`,
        at(sql`pa.created_at`, 'created_at'),
        at(sql`pa.completed_at`, 'completed_at'),
        at(sql`pa.expires_at`, 'expires_at'),
      ]),
      from: (id) => sql`FROM pending_actions pa WHERE pa.user_id = ${id}::uuid`,
      keyset: { key: sql`pa.created_at`, kind: 'timestamp', id: sql`pa.id` },
    },
  },

  devices: {
    devices: {
      sources: ['devices'],
      columns: cols([
        sql`d.platform::text AS platform`,
        sql`d.model`,
        sql`d.os_version`,
        sql`d.app_version`,
        sql`d.integrity_verdict`,
        at(sql`d.integrity_checked_at`, 'integrity_checked_at'),
        at(sql`d.trusted_at`, 'trusted_at'),
        at(sql`d.first_seen_at`, 'first_seen_at'),
        at(sql`d.last_seen_at`, 'last_seen_at'),
        sql`host(d.last_ip) AS _last_ip`,
        sql`d.last_city`,
        at(sql`d.revoked_at`, 'revoked_at'),
      ]),
      from: (id) => sql`FROM devices d WHERE d.user_id = ${id}::uuid`,
      keyset: { key: sql`d.last_seen_at`, kind: 'timestamp', id: sql`d.id` },
      item: ({ _last_ip, ...row }) => ({ ...row, last_ip: maskIp(_last_ip as string | null) }),
    },
    sessions: {
      sources: ['sessions'],
      columns: cols([
        sql`s.device_id::text AS device_id`,
        // P-1210 (GAP-MOD03-110): beside the device, the client that started the session.
        sql`s.client_kind`,
        sql`s.auth_method`,
        at(sql`s.created_at`, 'created_at'),
        at(sql`s.last_used_at`, 'last_used_at'),
        at(sql`s.absolute_expires_at`, 'absolute_expires_at'),
        sql`host(s.ip) AS _ip`,
        sql`s.city`,
        at(sql`s.revoked_at`, 'revoked_at'),
        sql`s.revoke_reason`,
      ]),
      from: (id) => sql`FROM sessions s WHERE s.user_id = ${id}::uuid`,
      keyset: { key: sql`s.created_at`, kind: 'timestamp', id: sql`s.id` },
      item: ({ _ip, ...row }) => ({ ...row, ip: maskIp(_ip as string | null) }),
    },
    login_attempts: {
      sources: ['login_attempts'],
      columns: cols([
        sql`la.method`,
        sql`la.success`,
        sql`la.failure_reason`,
        sql`host(la.ip) AS _ip`,
        at(sql`la.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM login_attempts la WHERE la.user_id = ${id}::uuid`,
      keyset: { key: sql`la.created_at`, kind: 'timestamp', id: sql`la.id`, idKind: 'bigint' },
      item: ({ _ip, ...row }) => ({ ...row, ip: maskIp(_ip as string | null) }),
    },
    new_device_challenges: {
      sources: ['new_device_challenges'],
      columns: cols([
        sql`nd.device_id::text AS device_id`,
        at(sql`nd.confirmed_at`, 'confirmed_at'),
        at(sql`nd.alert_email_sent_at`, 'alert_email_sent_at'),
        sql`nd.answer::text AS answer`,
        at(sql`nd.answered_at`, 'answered_at'),
        sql`nd.fraud_review_case_id::text AS fraud_review_case_id`,
        at(sql`nd.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM new_device_challenges nd WHERE nd.user_id = ${id}::uuid`,
      keyset: { key: sql`nd.created_at`, kind: 'timestamp', id: sql`nd.id` },
    },
    lockouts: {
      sources: ['account_lockouts'],
      columns: cols([
        sql`lo.subject_kind::text AS subject_kind`,
        sql`lo.reason`,
        at(sql`lo.locked_at`, 'locked_at'),
        at(sql`lo.locked_until`, 'locked_until'),
        at(sql`lo.cleared_at`, 'cleared_at'),
      ]),
      from: (id) => sql`FROM account_lockouts lo WHERE lo.user_id = ${id}::uuid`,
      keyset: { key: sql`lo.locked_at`, kind: 'timestamp', id: sql`lo.id` },
    },
    password_resets: {
      sources: ['password_resets'],
      columns: cols([
        sql`host(pr.requested_ip) AS _requested_ip`,
        at(sql`pr.requested_at`, 'requested_at'),
        at(sql`pr.completed_at`, 'completed_at'),
        sql`pr.signed_out_others`,
        sql`pr.source`,
      ]),
      from: (id) => sql`FROM password_resets pr WHERE pr.user_id = ${id}::uuid`,
      keyset: { key: sql`pr.requested_at`, kind: 'timestamp', id: sql`pr.id` },
      item: ({ _requested_ip, ...row }) => ({
        ...row,
        requested_ip: maskIp(_requested_ip as string | null),
      }),
    },
    // Never `provider_sub`; the provider's address is masked like the member's own.
    oauth_identities: {
      sources: ['oauth_identities'],
      columns: cols([
        sql`oi.provider::text AS provider`,
        sql`oi.provider_email::text AS _provider_email`,
        sql`oi.email_verified`,
        sql`oi.is_private_relay`,
        sql`oi.name_shared`,
        sql`oi.linked_via`,
        at(sql`oi.linked_at`, 'linked_at'),
        at(sql`oi.last_used_at`, 'last_used_at'),
        at(sql`oi.unlinked_at`, 'unlinked_at'),
      ]),
      from: (id) => sql`FROM oauth_identities oi WHERE oi.user_id = ${id}::uuid`,
      keyset: { key: sql`oi.linked_at`, kind: 'timestamp', id: sql`oi.id` },
      item: ({ _provider_email, ...row }) => ({
        ...row,
        provider_email: typeof _provider_email === 'string' ? maskEmailOf(_provider_email) : null,
      }),
    },
    // `set_at`, `breach_checked_at` and `must_change` only: the hash is never selected (rule 5).
    password: {
      sources: ['password_credentials'],
      columns: cols([
        at(sql`pc.set_at`, 'set_at'),
        at(sql`pc.breach_checked_at`, 'breach_checked_at'),
        sql`pc.must_change`,
      ]),
      from: (id) => sql`FROM password_credentials pc WHERE pc.user_id = ${id}::uuid`,
      order: sql`pc.user_id`,
    },
    // The token's last four characters, the generated column 0080 keeps (M6, TRX-253): the admin
    // API has no grant on the token itself, so it never leaves the database.
    push_tokens: {
      sources: ['push_tokens'],
      columns: cols([
        sql`pt.device_id::text AS device_id`,
        sql`pt.provider`,
        sql`pt.token_last4`,
        sql`pt.platform::text AS platform`,
        sql`pt.os_permission`,
        sql`pt.is_active`,
        at(sql`pt.last_success_at`, 'last_success_at'),
        at(sql`pt.invalidated_at`, 'invalidated_at'),
        at(sql`pt.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM push_tokens pt WHERE pt.user_id = ${id}::uuid`,
      keyset: { key: sql`pt.created_at`, kind: 'timestamp', id: sql`pt.id` },
    },
  },

  consents: {
    current: {
      sources: ['v_current_consents', 'legal_documents'],
      columns: cols([
        sql`c.kind::text AS kind`,
        sql`c.action::text AS action`,
        sql`c.version`,
        sql`CASE WHEN ld.id IS NULL THEN NULL ELSE json_build_object('kind', ld.kind, 'version', ld.version, 'locale', ld.locale) END AS document`,
        at(sql`c.created_at`, 'created_at'),
      ]),
      from: (
        id,
      ) => sql`FROM v_current_consents c LEFT JOIN legal_documents ld ON ld.id = c.document_id
        WHERE c.user_id = ${id}::uuid`,
      order: sql`c.kind`,
    },
    history: {
      sources: ['consent_records', 'legal_documents'],
      columns: cols([
        sql`cr.kind::text AS kind`,
        sql`cr.action::text AS action`,
        sql`cr.version`,
        sql`CASE WHEN ld.id IS NULL THEN NULL ELSE json_build_object('kind', ld.kind, 'version', ld.version, 'locale', ld.locale) END AS document`,
        sql`cr.screen_code`,
        sql`host(cr.ip) AS _ip`,
        sql`cr.user_agent AS _user_agent`,
        at(sql`cr.created_at`, 'created_at'),
      ]),
      from: (
        id,
      ) => sql`FROM consent_records cr LEFT JOIN legal_documents ld ON ld.id = cr.document_id
        WHERE cr.user_id = ${id}::uuid`,
      keyset: { key: sql`cr.created_at`, kind: 'timestamp', id: sql`cr.id` },
      item: ({ _ip, _user_agent, ...row }) => ({
        ...row,
        ip: maskIp(_ip as string | null),
        user_agent: maskUserAgent(_user_agent as string | null),
      }),
    },
  },

  audit: {
    // `before` and `after` are masked by the writer; the acting admin's address and user agent
    // are masked here as every address in Member 360 is.
    // P-1042 (TRX-818): every audit row that names the member (`memberAuditMatch`), not only
    // `target_type = 'users'`: the actions on the member are written under their own kinds.
    entries: {
      sources: ['admin_audit_log', ...AUDIT_TARGET_KEY_TABLES],
      columns: cols([
        at(sql`al.created_at`, 'created_at'),
        sql`al.actor_kind::text AS actor_kind`,
        sql`al.admin_id::text AS admin_id`,
        sql`al.session_id::text AS session_id`,
        sql`al.permission_key`,
        sql`al.action`,
        sql`al.reason`,
        sql`al.approval_id::text AS approval_id`,
        sql`al.before`,
        sql`al.after`,
        sql`host(al.ip) AS _ip`,
        sql`al.user_agent AS _user_agent`,
        sql`al.request_id`,
      ]),
      from: (id) => sql`FROM admin_audit_log al WHERE ${memberAuditMatch(id)}`,
      keyset: { key: sql`al.created_at`, kind: 'timestamp', id: sql`al.id`, idKind: 'bigint' },
      item: ({ _ip, _user_agent, ...row }) => ({
        ...row,
        ip: maskIp(_ip as string | null),
        user_agent: maskUserAgent(_user_agent as string | null),
      }),
    },
  },

  // ---- MOD-05-API-03b (TRX-218) ----------------------------------------------------------

  // `billing.read`. No card data (`card_brand`, `card_last4`), no stored document key, no
  // provider payload or idempotency key; provider customer ids show their last four characters.
  billing: {
    subscriptions: {
      sources: ['subscriptions'],
      columns: cols([
        sql`s.plan_code::text AS plan_code`,
        sql`s.provider::text AS provider`,
        sql`s.environment`,
        sql`s.status::text AS status`,
        at(sql`s.current_period_start`, 'current_period_start'),
        at(sql`s.current_period_end`, 'current_period_end'),
        at(sql`s.trial_start`, 'trial_start'),
        at(sql`s.trial_end`, 'trial_end'),
        sql`s.cancel_at_period_end`,
        at(sql`s.cancelled_at`, 'cancelled_at'),
        sql`s.cancel_reason`,
        sql`s.cancel_reasons::text[] AS cancel_reasons`,
        at(sql`s.grace_ends_at`, 'grace_ends_at'),
        sql`s.scheduled_plan_code::text AS scheduled_plan_code`,
        at(sql`s.scheduled_change_at`, 'scheduled_change_at'),
        at(sql`s.paused_at`, 'paused_at'),
        sql`s.paused_reason`,
        at(sql`s.lapsed_at`, 'lapsed_at'),
        at(sql`s.latest_event_at`, 'latest_event_at'),
        at(sql`s.created_at`, 'created_at'),
        at(sql`s.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM subscriptions s WHERE s.user_id = ${uid(id)}`,
      keyset: { key: sql`s.created_at`, kind: 'timestamp', id: sql`s.id` },
    },
    subscription_events: {
      sources: ['subscription_events', 'subscriptions'],
      columns: cols([
        sql`se.subscription_id::text AS subscription_id`,
        sql`se.event::text AS event`,
        sql`se.from_plan::text AS from_plan`,
        sql`se.to_plan::text AS to_plan`,
        at(sql`se.occurred_at`, 'occurred_at'),
        at(sql`se.created_at`, 'created_at'),
      ]),
      from: (
        id,
      ) => sql`FROM subscription_events se JOIN subscriptions s ON s.id = se.subscription_id
        WHERE s.user_id = ${uid(id)}`,
      keyset: { key: sql`se.occurred_at`, kind: 'timestamp', id: sql`se.id`, idKind: 'bigint' },
    },
    transactions: {
      sources: ['transactions'],
      columns: cols([
        sql`tr.subscription_id::text AS subscription_id`,
        sql`tr.product_id::int AS product_id`,
        sql`tr.provider::text AS provider`,
        sql`tr.environment`,
        sql`tr.kind::text AS kind`,
        sql`tr.status::text AS status`,
        sql`tr.amount_usd_cents::float8 AS amount_usd_cents`,
        sql`tr.proration_credit_usd_cents::float8 AS proration_credit_usd_cents`,
        sql`tr.tax_usd_cents::float8 AS tax_usd_cents`,
        sql`tr.fee_usd_cents::float8 AS fee_usd_cents`,
        sql`tr.charged_amount_minor::float8 AS charged_amount_minor`,
        sql`tr.charged_currency`,
        sql`tr.settlement_asset`,
        sql`tr.crypto_network`,
        sql`tr.payment_method::text AS payment_method`,
        sql`tr.three_ds_required`,
        sql`tr.three_ds_result`,
        sql`tr.failure_code`,
        sql`tr.ip_country::text AS ip_country`,
        at(sql`tr.occurred_at`, 'occurred_at'),
        at(sql`tr.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM transactions tr WHERE tr.user_id = ${uid(id)}`,
      keyset: { key: sql`tr.occurred_at`, kind: 'timestamp', id: sql`tr.id` },
      // P-1331 (TRX-030, GAP-STD15-02): the charged amount pre-formatted beside its columns.
      item: (row) => ({
        ...row,
        charged_display: formatCharged(
          row.charged_amount_minor === null ? null : Number(row.charged_amount_minor),
          (row.charged_currency ?? null) as string | null,
        ),
      }),
    },
    invoices: {
      sources: ['invoices'],
      columns: cols([
        sql`iv.transaction_id::text AS transaction_id`,
        sql`iv.number`,
        sql`iv.line_description`,
        sql`iv.subtotal_usd_cents::float8 AS subtotal_usd_cents`,
        sql`iv.credit_usd_cents::float8 AS credit_usd_cents`,
        sql`iv.total_usd_cents::float8 AS total_usd_cents`,
        sql`iv.billed_via::text AS billed_via`,
        at(sql`iv.issued_at`, 'issued_at'),
      ]),
      from: (id) => sql`FROM invoices iv WHERE iv.user_id = ${uid(id)}`,
      keyset: { key: sql`iv.issued_at`, kind: 'timestamp', id: sql`iv.id` },
    },
    refunds: {
      sources: ['refunds', 'transactions'],
      columns: cols([
        sql`rf.transaction_id::text AS transaction_id`,
        sql`rf.public_ref`,
        sql`rf.amount_usd_cents::float8 AS amount_usd_cents`,
        sql`rf.reason::text AS reason`,
        sql`rf.status`,
        sql`rf.initiated_by::text AS initiated_by`,
        sql`rf.admin_id::text AS admin_id`,
        sql`rf.approval_id::text AS approval_id`,
        sql`rf.failure_message`,
        sql`rf.attempts::int AS attempts`,
        sql`rf.access_action`,
        at(sql`rf.created_at`, 'created_at'),
        at(sql`rf.completed_at`, 'completed_at'),
      ]),
      from: (id) => sql`FROM refunds rf JOIN transactions tr ON tr.id = rf.transaction_id
        WHERE tr.user_id = ${uid(id)}`,
      keyset: { key: sql`rf.created_at`, kind: 'timestamp', id: sql`rf.id` },
    },
    disputes: {
      sources: ['disputes', 'transactions'],
      columns: cols([
        sql`dp.transaction_id::text AS transaction_id`,
        sql`dp.reason`,
        sql`dp.amount_usd_cents::float8 AS amount_usd_cents`,
        sql`dp.fee_usd_cents::float8 AS fee_usd_cents`,
        sql`dp.status::text AS status`,
        at(sql`dp.evidence_due_by`, 'evidence_due_by'),
        at(sql`dp.evidence_submitted_at`, 'evidence_submitted_at'),
        sql`dp.decision`,
        sql`dp.decided_by::text AS decided_by`,
        at(sql`dp.decided_at`, 'decided_at'),
        at(sql`dp.closed_at`, 'closed_at'),
        at(sql`dp.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM disputes dp JOIN transactions tr ON tr.id = dp.transaction_id
        WHERE tr.user_id = ${uid(id)}`,
      keyset: { key: sql`dp.created_at`, kind: 'timestamp', id: sql`dp.id` },
    },
    grants: {
      sources: ['entitlement_grants'],
      columns: cols([
        sql`eg.source::text AS source`,
        sql`eg.source_id::text AS source_id`,
        sql`eg.plan_code::text AS plan_code`,
        sql`eg.grants_verified`,
        at(sql`eg.starts_at`, 'starts_at'),
        at(sql`eg.ends_at`, 'ends_at'),
        at(sql`eg.revoked_at`, 'revoked_at'),
        sql`eg.revoke_reason`,
        sql`eg.admin_id::text AS admin_id`,
        at(sql`eg.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM entitlement_grants eg WHERE eg.user_id = ${uid(id)}`,
      keyset: { key: sql`eg.created_at`, kind: 'timestamp', id: sql`eg.id` },
    },
    trials: {
      sources: ['trials'],
      columns: cols([
        sql`tl.plan_code::text AS plan_code`,
        sql`tl.provider::text AS provider`,
        sql`tl.subscription_id::text AS subscription_id`,
        at(sql`tl.started_at`, 'started_at'),
        at(sql`tl.ends_at`, 'ends_at'),
        at(sql`tl.reminder_sent_at`, 'reminder_sent_at'),
        at(sql`tl.converted_at`, 'converted_at'),
        at(sql`tl.cancelled_at`, 'cancelled_at'),
      ]),
      from: (id) => sql`FROM trials tl WHERE tl.user_id = ${uid(id)}`,
      keyset: { key: sql`tl.started_at`, kind: 'timestamp', id: sql`tl.id` },
    },
    credits: {
      sources: ['billing_credits'],
      columns: cols([
        sql`bc.subscription_id::text AS subscription_id`,
        sql`bc.days::int AS days`,
        sql`bc.reason`,
        sql`bc.restriction_id::text AS restriction_id`,
        at(sql`bc.applied_at`, 'applied_at'),
        at(sql`bc.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM billing_credits bc WHERE bc.user_id = ${uid(id)}`,
      keyset: { key: sql`bc.created_at`, kind: 'timestamp', id: sql`bc.id` },
    },
    lapse_choices: {
      sources: ['lapse_choices'],
      columns: cols([
        sql`lc.subscription_id::text AS subscription_id`,
        sql`lc.from_plan::text AS from_plan`,
        sql`lc.to_role::text AS to_role`,
        sql`cardinality(lc.kept_media_ids)::int AS kept_media`,
        sql`cardinality(lc.kept_conversation_ids)::int AS kept_conversations`,
        at(sql`lc.hide_until`, 'hide_until'),
        at(sql`lc.saved_at`, 'saved_at'),
        at(sql`lc.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM lapse_choices lc WHERE lc.user_id = ${uid(id)}`,
      keyset: { key: sql`lc.created_at`, kind: 'timestamp', id: sql`lc.id` },
    },
    customers: {
      sources: ['billing_customers'],
      columns: cols([
        sql`bcu.provider::text AS provider`,
        last4(sql`bcu.provider_customer_id`, 'customer_id_last4'),
        sql`CASE WHEN bcu.revenuecat_app_user_id IS NULL THEN NULL WHEN char_length(bcu.revenuecat_app_user_id) > 4 THEN right(bcu.revenuecat_app_user_id, 4) ELSE '' END AS revenuecat_app_user_id_last4`,
        at(sql`bcu.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM billing_customers bcu WHERE bcu.user_id = ${uid(id)}`,
      keyset: { key: sql`bcu.created_at`, kind: 'timestamp', id: sql`bcu.id` },
    },
    role_history: {
      sources: ['role_history'],
      columns: cols([
        sql`rh.from_role::text AS from_role`,
        sql`rh.to_role::text AS to_role`,
        sql`rh.from_plan::text AS from_plan`,
        sql`rh.to_plan::text AS to_plan`,
        sql`rh.reason`,
        sql`rh.actor_kind::text AS actor_kind`,
        sql`rh.admin_id::text AS admin_id`,
        at(sql`rh.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM role_history rh WHERE rh.user_id = ${uid(id)}`,
      keyset: { key: sql`rh.created_at`, kind: 'timestamp', id: sql`rh.id`, idKind: 'bigint' },
    },
    // One row per metric and period: the key is (metric, period_start), so the tie-breaker is a
    // uuid made from it and kept out of the answer.
    usage_counters: {
      sources: ['usage_counters'],
      columns: cols([
        sql`uc.metric::text AS metric`,
        sql`uc.period_start::text AS period_start`,
        sql`uc.period_kind`,
        sql`uc.count::int AS count`,
        sql`uc.limit_snapshot::int AS limit_snapshot`,
        at(sql`uc.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM usage_counters uc WHERE uc.user_id = ${uid(id)}`,
      keyset: {
        key: sql`uc.updated_at`,
        kind: 'timestamp',
        id: sql`md5(uc.metric::text || ':' || uc.period_start::text)::uuid`,
        hideId: true,
      },
    },
  },

  // `users.read`; opening it writes `member.tab.view`. Never a report's free text (`details`),
  // an appeal's text, an escalation's notes, a trusted contact or a check-in's location.
  safety: {
    reports_filed: reportSection('reporter_id'),
    reports_received: reportSection('reported_user_id'),
    block_counts: {
      sources: ['blocks'],
      columns: sql`c.blocked, c.blocked_by`,
      from: (
        id,
      ) => sql`FROM (SELECT count(*) FILTER (WHERE b.blocker_id = ${uid(id)})::int AS blocked,
                                     count(*) FILTER (WHERE b.blocked_id = ${uid(id)})::int AS blocked_by
                                FROM blocks b
                               WHERE (b.blocker_id = ${uid(id)} OR b.blocked_id = ${uid(id)})
                                 AND b.unblocked_at IS NULL) c`,
      order: sql`1`,
      item: (row, _today, view) => ({ ...row, identities_shown: view.casesRead }),
    },
    // Rule 5: the members behind blocks only to a holder of `cases.read`; nothing is read for
    // anyone else (`block_counts` says how many).
    blocks: {
      sources: ['blocks'],
      requires: 'casesRead',
      columns: (_view, id) =>
        cols([
          sql`CASE WHEN b.blocker_id = ${uid(id)} THEN 'blocked' ELSE 'blocked_by' END AS direction`,
          sql`(CASE WHEN b.blocker_id = ${uid(id)} THEN b.blocked_id ELSE b.blocker_id END)::text AS other_user_id`,
          sql`b.surface`,
          at(sql`b.created_at`, 'created_at'),
          at(sql`b.undo_until`, 'undo_until'),
          at(sql`b.unblocked_at`, 'unblocked_at'),
          sql`b.unblock_via`,
        ]),
      from: (id) =>
        sql`FROM blocks b WHERE (b.blocker_id = ${uid(id)} OR b.blocked_id = ${uid(id)})`,
      keyset: { key: sql`b.created_at`, kind: 'timestamp', id: sql`b.id` },
    },
    hidden_counts: {
      sources: ['hidden_profiles'],
      columns: sql`c.hidden_by, c.hiding`,
      from: (
        id,
      ) => sql`FROM (SELECT count(*) FILTER (WHERE h.hidden_user_id = ${uid(id)})::int AS hidden_by,
                                     count(*) FILTER (WHERE h.user_id = ${uid(id)})::int AS hiding
                                FROM hidden_profiles h
                               WHERE h.user_id = ${uid(id)} OR h.hidden_user_id = ${uid(id)}) c`,
      order: sql`1`,
    },
    cases: {
      sources: ['moderation_cases'],
      columns: cols([
        sql`mc.kind::text AS kind`,
        sql`mc.source_table`,
        sql`mc.source_id::text AS source_id`,
        sql`mc.priority::int AS priority`,
        sql`mc.status::text AS status`,
        at(sql`mc.sla_due_at`, 'sla_due_at'),
        sql`mc.claimed_by::text AS claimed_by`,
        at(sql`mc.claimed_at`, 'claimed_at'),
        at(sql`mc.decided_at`, 'decided_at'),
        sql`mc.decision::text AS decision`,
        sql`mc.auto_decided`,
        at(sql`mc.escalated_at`, 'escalated_at'),
        at(sql`mc.created_at`, 'created_at'),
        at(sql`mc.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM moderation_cases mc WHERE mc.subject_user_id = ${uid(id)}`,
      keyset: { key: sql`mc.created_at`, kind: 'timestamp', id: sql`mc.id` },
    },
    actions: {
      sources: ['moderation_actions'],
      columns: cols([
        sql`ma.case_id::text AS case_id`,
        sql`ma.actor_kind::text AS actor_kind`,
        sql`ma.admin_id::text AS admin_id`,
        sql`ma.target_type`,
        sql`ma.target_id::text AS target_id`,
        sql`ma.action::text AS action`,
        sql`ma.reason_code`,
        sql`ma.note`,
        at(sql`ma.expires_at`, 'expires_at'),
        sql`ma.reverses_action_id::text AS reverses_action_id`,
        sql`ma.approval_id::text AS approval_id`,
        at(sql`ma.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM moderation_actions ma WHERE ma.target_user_id = ${uid(id)}`,
      keyset: { key: sql`ma.created_at`, kind: 'timestamp', id: sql`ma.id` },
    },
    restrictions: {
      sources: ['account_restrictions'],
      columns: cols([
        sql`r.kind::text AS kind`,
        sql`r.scope::text[] AS scope`,
        sql`r.source`,
        sql`r.reason_code`,
        sql`r.member_message_key`,
        sql`r.action_id::text AS action_id`,
        at(sql`r.starts_at`, 'starts_at'),
        at(sql`r.ends_at`, 'ends_at'),
        at(sql`r.lifted_at`, 'lifted_at'),
        sql`r.lifted_by::text AS lifted_by`,
        sql`r.paid_days_credited::int AS paid_days_credited`,
        at(sql`r.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM account_restrictions r WHERE r.user_id = ${uid(id)}`,
      keyset: { key: sql`r.created_at`, kind: 'timestamp', id: sql`r.id` },
    },
    appeals: {
      sources: ['appeals'],
      columns: cols([
        sql`ap.public_ref`,
        sql`ap.restriction_id::text AS restriction_id`,
        sql`ap.status::text AS status`,
        sql`ap.case_id::text AS case_id`,
        at(sql`ap.claimed_at`, 'claimed_at'),
        sql`ap.decided_by::text AS decided_by`,
        at(sql`ap.decided_at`, 'decided_at'),
        sql`ap.decision_note`,
        sql`ap.member_message_key`,
        at(sql`ap.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM appeals ap WHERE ap.user_id = ${uid(id)}`,
      keyset: { key: sql`ap.created_at`, kind: 'timestamp', id: sql`ap.id` },
    },
    rule_hits: {
      sources: ['abuse_rule_hits'],
      columns: cols([
        sql`ah.rule_id::text AS rule_id`,
        sql`ah.surface`,
        sql`ah.subject_ref::text AS subject_ref`,
        sql`ah.action_taken::text AS action_taken`,
        at(sql`ah.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM abuse_rule_hits ah WHERE ah.user_id = ${uid(id)}`,
      keyset: { key: sql`ah.created_at`, kind: 'timestamp', id: sql`ah.id`, idKind: 'bigint' },
    },
    trust_signals: {
      sources: ['trust_signals'],
      columns: cols([
        sql`ts.signal`,
        sql`ts.weight::float8 AS weight`,
        sql`ts.source_ref::text AS source_ref`,
        at(sql`ts.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM trust_signals ts WHERE ts.user_id = ${uid(id)}`,
      keyset: { key: sql`ts.created_at`, kind: 'timestamp', id: sql`ts.id`, idKind: 'bigint' },
    },
    // The other account only to a holder of `cases.read`, as for blocks.
    identity_links: {
      sources: ['identity_links'],
      columns: (view, id) =>
        cols([
          view.casesRead
            ? sql`(CASE WHEN il.user_id = ${uid(id)} THEN il.linked_user_id ELSE il.user_id END)::text AS other_user_id`
            : sql`NULL::text AS other_user_id`,
          sql`il.link_type`,
          sql`il.confidence::float8 AS confidence`,
          sql`il.review_status`,
          sql`il.reviewed_by::text AS reviewed_by`,
          at(sql`il.reviewed_at`, 'reviewed_at'),
          at(sql`il.created_at`, 'created_at'),
        ]),
      from: (id) =>
        sql`FROM identity_links il WHERE (il.user_id = ${uid(id)} OR il.linked_user_id = ${uid(id)})`,
      keyset: { key: sql`il.created_at`, kind: 'timestamp', id: sql`il.id` },
    },
    // Trusted contacts are never shown, not even masked, to any role (coordinator, 12 Dec 2026,
    // the strict reading of rule 5): no name, phone, channel or relationship is selected, only
    // how many the member has not removed.
    trusted_contacts: {
      sources: ['trusted_contacts'],
      columns: sql`c.count`,
      from: (id) => sql`FROM (SELECT count(*)::int AS count FROM trusted_contacts tc
                               WHERE tc.user_id = ${uid(id)} AND tc.removed_at IS NULL) c`,
      order: sql`1`,
    },
    // Rule 5: never `last_coarse_location`.
    checkins: {
      sources: ['safety_checkins'],
      columns: cols([
        sql`sc.meetup_id::text AS meetup_id`,
        sql`sc.status::text AS status`,
        at(sql`sc.due_at`, 'due_at'),
        at(sql`sc.respond_by`, 'respond_by'),
        sql`sc.snooze_count::int AS snooze_count`,
        at(sql`sc.responded_at`, 'responded_at'),
        sql`sc.response`,
        at(sql`sc.alert_sent_at`, 'alert_sent_at'),
        at(sql`sc.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM safety_checkins sc WHERE sc.user_id = ${uid(id)}`,
      keyset: { key: sql`sc.created_at`, kind: 'timestamp', id: sql`sc.id` },
    },
    // Never `notes`: the handling notes can carry a contact's details.
    escalations: {
      sources: ['safety_escalations'],
      columns: cols([
        sql`se.public_ref`,
        sql`se.kind::text AS kind`,
        sql`se.checkin_id::text AS checkin_id`,
        sql`se.meetup_id::text AS meetup_id`,
        sql`se.report_id::text AS report_id`,
        sql`se.status`,
        at(sql`se.contacts_notified_at`, 'contacts_notified_at'),
        sql`se.assigned_admin_id::text AS assigned_admin_id`,
        at(sql`se.acknowledged_at`, 'acknowledged_at'),
        at(sql`se.resolved_at`, 'resolved_at'),
        sql`se.outcome`,
        at(sql`se.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM safety_escalations se WHERE se.user_id = ${uid(id)}`,
      keyset: { key: sql`se.created_at`, kind: 'timestamp', id: sql`se.id` },
    },
  },

  // `users.read`. Metadata only (rule 5): never `messages`, `conversations.last_message_preview`,
  // `dm_requests.note`, a group's description or location, a meet-up's title or notes, or a call
  // room name.
  connections: {
    matches: {
      sources: ['matches'],
      columns: (_view, id) =>
        cols([
          sql`(CASE WHEN m.user_a = ${uid(id)} THEN m.user_b ELSE m.user_a END)::text AS other_user_id`,
          sql`m.kind::text AS kind`,
          sql`m.status::text AS status`,
          at(sql`m.intro_expires_at`, 'intro_expires_at'),
          at(sql`m.ended_at`, 'ended_at'),
          sql`m.ended_reason`,
          at(sql`m.created_at`, 'created_at'),
          at(sql`m.updated_at`, 'updated_at'),
        ]),
      from: (id) => sql`FROM matches m WHERE (m.user_a = ${uid(id)} OR m.user_b = ${uid(id)})`,
      keyset: { key: sql`m.created_at`, kind: 'timestamp', id: sql`m.id` },
    },
    intro_sessions: {
      sources: ['intro_sessions'],
      columns: cols([
        sql`isn.match_id::text AS match_id`,
        sql`isn.status::text AS status`,
        at(sql`isn.started_at`, 'started_at'),
        at(sql`isn.ends_at`, 'ends_at'),
        sql`isn.duration_s::int AS duration_s`,
        sql`isn.untimed`,
        at(sql`isn.expires_at`, 'expires_at'),
        sql`isn.outcome`,
        at(sql`isn.decided_at`, 'decided_at'),
        at(sql`isn.created_at`, 'created_at'),
      ]),
      from: (id) =>
        sql`FROM intro_sessions isn WHERE (isn.user_a = ${uid(id)} OR isn.user_b = ${uid(id)})`,
      keyset: { key: sql`isn.created_at`, kind: 'timestamp', id: sql`isn.id` },
    },
    conversations: {
      sources: ['conversations'],
      columns: (_view, id) =>
        cols([
          sql`(CASE WHEN cv.user_a = ${uid(id)} THEN cv.user_b ELSE cv.user_a END)::text AS other_user_id`,
          sql`cv.kind::text AS kind`,
          sql`cv.state::text AS state`,
          sql`cv.match_id::text AS match_id`,
          sql`cv.intro_session_id::text AS intro_session_id`,
          sql`cv.opened_via`,
          at(sql`cv.last_message_at`, 'last_message_at'),
          sql`cv.message_count::int AS message_count`,
          at(sql`cv.closed_at`, 'closed_at'),
          sql`cv.closed_reason`,
          at(sql`cv.created_at`, 'created_at'),
        ]),
      from: (id) =>
        sql`FROM conversations cv WHERE (cv.user_a = ${uid(id)} OR cv.user_b = ${uid(id)})`,
      keyset: { key: sql`cv.created_at`, kind: 'timestamp', id: sql`cv.id` },
    },
    participations: {
      sources: ['conversation_participants'],
      columns: cols([
        sql`cp.conversation_id::text AS conversation_id`,
        sql`cp.holds_slot`,
        sql`cp.unread_count::int AS unread_count`,
        at(sql`cp.last_read_at`, 'last_read_at'),
        at(sql`cp.muted_until`, 'muted_until'),
        at(sql`cp.archived_at`, 'archived_at'),
        at(sql`cp.hidden_at`, 'hidden_at'),
        sql`cp.read_only_reason`,
        at(sql`cp.joined_at`, 'joined_at'),
      ]),
      from: (id) => sql`FROM conversation_participants cp WHERE cp.user_id = ${uid(id)}`,
      keyset: {
        key: sql`cp.joined_at`,
        kind: 'timestamp',
        id: sql`cp.conversation_id`,
        hideId: true,
      },
    },
    dm_requests: {
      sources: ['dm_requests'],
      columns: (_view, id) =>
        cols([
          sql`dm.conversation_id::text AS conversation_id`,
          sql`CASE WHEN dm.sender_id = ${uid(id)} THEN 'sent' ELSE 'received' END AS direction`,
          sql`dm.kind::text AS kind`,
          sql`dm.group_id::text AS group_id`,
          sql`dm.status::text AS status`,
          sql`dm.is_cross_border`,
          sql`dm.spam_score::float8 AS spam_score`,
          at(sql`dm.created_at`, 'created_at'),
          at(sql`dm.responded_at`, 'responded_at'),
          at(sql`dm.expires_at`, 'expires_at'),
        ]),
      from: (id) =>
        sql`FROM dm_requests dm WHERE (dm.sender_id = ${uid(id)} OR dm.recipient_id = ${uid(id)})`,
      keyset: { key: sql`dm.created_at`, kind: 'timestamp', id: sql`dm.id` },
    },
    groups: {
      sources: ['groups'],
      columns: cols([
        sql`g.name`,
        sql`g.slug`,
        sql`g.topic`,
        sql`g.status::text AS status`,
        sql`g.join_rule::text AS join_rule`,
        sql`g.post_rule::text AS post_rule`,
        sql`g.member_count::int AS member_count`,
        sql`g.max_members::int AS max_members`,
        at(sql`g.created_at`, 'created_at'),
        at(sql`g.deleted_at`, 'deleted_at'),
      ]),
      from: (id) => sql`FROM groups g WHERE g.owner_id = ${uid(id)}`,
      keyset: { key: sql`g.created_at`, kind: 'timestamp', id: sql`g.id` },
    },
    group_memberships: {
      sources: ['group_members'],
      columns: cols([
        sql`gm.group_id::text AS group_id`,
        sql`gm.role::text AS role`,
        sql`gm.status::text AS status`,
        sql`gm.muted`,
        at(sql`gm.requested_at`, 'requested_at'),
        at(sql`gm.joined_at`, 'joined_at'),
        at(sql`gm.left_at`, 'left_at'),
        sql`gm.removed_by_admin::text AS removed_by_admin`,
      ]),
      from: (id) => sql`FROM group_members gm WHERE gm.user_id = ${uid(id)}`,
      keyset: {
        key: sql`coalesce(gm.joined_at, gm.requested_at, gm.left_at, timestamptz 'epoch')`,
        kind: 'timestamp',
        id: sql`gm.group_id`,
        hideId: true,
      },
    },
    meetups: {
      sources: ['meetups'],
      columns: cols([
        sql`mu.kind::text AS kind`,
        sql`mu.conversation_id::text AS conversation_id`,
        sql`mu.group_id::text AS group_id`,
        sql`mu.venue_id::text AS venue_id`,
        at(sql`mu.starts_at`, 'starts_at'),
        at(sql`mu.ends_at`, 'ends_at'),
        sql`mu.capacity::int AS capacity`,
        sql`mu.join_rule::text AS join_rule`,
        sql`mu.status::text AS status`,
        sql`mu.share_with_trusted`,
        at(sql`mu.cancelled_at`, 'cancelled_at'),
        sql`mu.cancelled_by_kind::text AS cancelled_by_kind`,
        sql`mu.cancel_reason_code`,
        at(sql`mu.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM meetups mu WHERE mu.created_by = ${uid(id)}`,
      keyset: { key: sql`mu.created_at`, kind: 'timestamp', id: sql`mu.id` },
    },
    rsvps: {
      sources: ['meetup_rsvps'],
      columns: cols([
        sql`mr.meetup_id::text AS meetup_id`,
        sql`mr.status::text AS status`,
        sql`mr.added_to_calendar`,
        at(sql`mr.responded_at`, 'responded_at'),
        at(sql`mr.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM meetup_rsvps mr WHERE mr.user_id = ${uid(id)}`,
      keyset: { key: sql`mr.created_at`, kind: 'timestamp', id: sql`mr.meetup_id`, hideId: true },
    },
    calls: {
      sources: ['calls'],
      columns: (_view, id) =>
        cols([
          sql`ca.conversation_id::text AS conversation_id`,
          sql`CASE WHEN ca.caller_id = ${uid(id)} THEN 'outgoing' ELSE 'incoming' END AS direction`,
          sql`ca.kind::text AS kind`,
          sql`ca.status::text AS status`,
          at(sql`ca.started_at`, 'started_at'),
          at(sql`ca.answered_at`, 'answered_at'),
          at(sql`ca.ended_at`, 'ended_at'),
          sql`ca.duration_s::int AS duration_s`,
          sql`ca.end_reason`,
        ]),
      from: (id) =>
        sql`FROM calls ca WHERE (ca.caller_id = ${uid(id)} OR ca.callee_id = ${uid(id)})`,
      keyset: { key: sql`ca.started_at`, kind: 'timestamp', id: sql`ca.id` },
    },
    reaction_counts: {
      sources: ['reactions'],
      columns: sql`x.direction, x.kind, x.count`,
      from: (id) => sql`FROM (
          SELECT 'given' AS direction, rc.kind::text AS kind, count(*)::int AS count
            FROM reactions rc WHERE rc.actor_id = ${uid(id)} AND rc.undone_at IS NULL GROUP BY rc.kind
          UNION ALL
          SELECT 'received', rc.kind::text, count(*)::int
            FROM reactions rc WHERE rc.target_id = ${uid(id)} AND rc.undone_at IS NULL GROUP BY rc.kind
        ) x`,
      order: sql`x.direction, x.kind`,
    },
    spotlight_turns: {
      sources: ['spotlight_rotations'],
      columns: cols([
        sql`sr.week_start::text AS week_start`,
        sql`sr.turn_no::int AS turn_no`,
        sql`sr.is_priority`,
        sql`sr.city_id::int AS city_id`,
        at(sql`sr.starts_at`, 'starts_at'),
        at(sql`sr.ends_at`, 'ends_at'),
        sql`sr.status`,
        sql`sr.position::int AS position`,
        sql`sr.impressions::int AS impressions`,
        sql`sr.likes_received::int AS likes_received`,
        sql`sr.somewhats_received::int AS somewhats_received`,
        at(sql`sr.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM spotlight_rotations sr WHERE sr.user_id = ${uid(id)}`,
      keyset: { key: sql`sr.starts_at`, kind: 'timestamp', id: sql`sr.id` },
    },
  },

  // `users.read`. The log gives the template key only: `params` are dropped, not masked (they
  // can carry names, numbers and amounts no mask knows), and so are the recipient, the
  // provider's message id and its error text.
  notifications: {
    preferences: {
      sources: ['notification_preferences', 'notification_categories'],
      columns: cols([
        sql`np.category_key`,
        sql`nc.label_key`,
        sql`nc.is_transactional`,
        sql`nc.is_marketing`,
        sql`np.channel::text AS channel`,
        sql`np.enabled`,
        at(sql`np.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM notification_preferences np
        JOIN notification_categories nc ON nc.key = np.category_key
        WHERE np.user_id = ${uid(id)}`,
      order: sql`nc.sort, np.category_key, np.channel`,
    },
    push_tokens: {
      sources: ['push_tokens'],
      columns: cols([
        sql`pt.device_id::text AS device_id`,
        sql`pt.provider`,
        // The generated column (0080, M6): the admin API never reads the token itself.
        sql`pt.token_last4 AS token_last4`,
        sql`pt.platform::text AS platform`,
        sql`pt.os_permission`,
        sql`pt.is_active`,
        at(sql`pt.last_success_at`, 'last_success_at'),
        at(sql`pt.invalidated_at`, 'invalidated_at'),
        at(sql`pt.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM push_tokens pt WHERE pt.user_id = ${uid(id)}`,
      keyset: { key: sql`pt.created_at`, kind: 'timestamp', id: sql`pt.id` },
    },
    settings: {
      sources: ['user_settings'],
      columns: cols([
        sql`us.quiet_hours_enabled`,
        sql`us.quiet_hours_start::text AS quiet_hours_start`,
        sql`us.quiet_hours_end::text AS quiet_hours_end`,
        at(sql`us.updated_at`, 'updated_at'),
      ]),
      from: (id) => sql`FROM user_settings us WHERE us.user_id = ${uid(id)}`,
      order: sql`us.user_id`,
    },
    log: {
      sources: ['notifications'],
      columns: cols([
        sql`nt.template_code`,
        sql`nt.broadcast_id::text AS broadcast_id`,
        sql`nt.channel::text AS channel`,
        sql`nt.locale`,
        sql`nt.status::text AS status`,
        sql`nt.silent`,
        sql`nt.provider`,
        sql`nt.attempts::int AS attempts`,
        at(sql`nt.scheduled_for`, 'scheduled_for'),
        at(sql`nt.sent_at`, 'sent_at'),
        at(sql`nt.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM notifications nt WHERE nt.user_id = ${uid(id)}`,
      keyset: { key: sql`nt.created_at`, kind: 'timestamp', id: sql`nt.id` },
    },
    inbox: {
      sources: ['inbox_items'],
      columns: sql`c.total, c.unread`,
      from: (id) => sql`FROM (SELECT count(*)::int AS total,
                                     count(*) FILTER (WHERE ib.read_at IS NULL)::int AS unread
                                FROM inbox_items ib WHERE ib.user_id = ${uid(id)}) c`,
      order: sql`1`,
    },
    // The suppressions of the member's address. `users` is a join key only (TRX-218 rule 6
    // note, `JOIN_KEY_ONLY`): matched on its id and email, never selected. The address itself is
    // left out: the member's own row identifies it.
    email_suppressions: {
      sources: ['email_suppressions', 'users'],
      columns: cols([sql`es.reason`, at(sql`es.created_at`, 'created_at')]),
      from: (id) => sql`FROM email_suppressions es JOIN users u ON u.email = es.email
        WHERE u.id = ${uid(id)}`,
      keyset: { key: sql`es.created_at`, kind: 'timestamp', id: sql`es.id` },
    },
  },

  // `support.tickets`. The ticket's contact address is masked (rule 3); never a vote's device hash.
  support: {
    tickets: {
      sources: ['support_tickets'],
      columns: cols([
        sql`st.public_ref`,
        sql`st.channel::text AS channel`,
        sql`st.topic_key`,
        sql`st.help_article_id::text AS help_article_id`,
        sql`st.subject`,
        sql`st.contact_email::text AS _contact_email`,
        sql`st.status::text AS status`,
        sql`st.priority::int AS priority`,
        sql`st.assigned_admin_id::text AS assigned_admin_id`,
        at(sql`st.first_response_at`, 'first_response_at'),
        at(sql`st.reply_due_at`, 'reply_due_at'),
        at(sql`st.solved_at`, 'solved_at'),
        sql`st.csat::int AS csat`,
        sql`st.merged_into_id::text AS merged_into_id`,
        at(sql`st.created_at`, 'created_at'),
        at(sql`st.updated_at`, 'updated_at'),
      ]),
      // A ticket on channel `safety` only with `view.safetyTickets` (GAP-MOD14-55, P-0641).
      from: (id, view) =>
        sql`FROM support_tickets st WHERE st.user_id = ${uid(id)}
              ${view.safetyTickets ? sql`` : sql`AND NOT ${isSafetyChannelSql(sql`st.channel`)}`}`,
      keyset: { key: sql`st.created_at`, kind: 'timestamp', id: sql`st.id` },
      item: ({ _contact_email, ...row }) => ({
        ...row,
        contact_email: typeof _contact_email === 'string' ? maskEmailOf(_contact_email) : null,
      }),
    },
    feedback: {
      sources: ['feedback'],
      columns: cols([
        sql`fb.rating::int AS rating`,
        sql`fb.text`,
        sql`fb.screen_code`,
        sql`fb.platform::text AS platform`,
        sql`fb.app_version`,
        at(sql`fb.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM feedback fb WHERE fb.user_id = ${uid(id)}`,
      keyset: { key: sql`fb.created_at`, kind: 'timestamp', id: sql`fb.id` },
    },
    help_votes: {
      sources: ['help_article_votes'],
      columns: cols([
        sql`hv.article_id::text AS article_id`,
        sql`hv.helpful`,
        sql`hv.opened_chat`,
        at(sql`hv.created_at`, 'created_at'),
      ]),
      from: (id) => sql`FROM help_article_votes hv WHERE hv.user_id = ${uid(id)}`,
      keyset: { key: sql`hv.created_at`, kind: 'timestamp', id: sql`hv.id` },
    },
  },

  // `users.read` gives each row's state and dates; the rest (`detail`) is selected only for a
  // holder of `privacy.requests` in a scope covering the member. Never a stored file's key.
  'data-requests': {
    exports: {
      sources: ['data_export_requests'],
      columns: (view) =>
        cols([
          sql`de.status::text AS status`,
          at(sql`de.requested_at`, 'requested_at'),
          at(sql`de.ready_at`, 'ready_at'),
          at(sql`de.link_expires_at`, 'link_expires_at'),
          at(sql`de.downloaded_at`, 'downloaded_at'),
          view.privacyRequests
            ? sql`json_build_object('bytes', de.bytes, 'error', de.error, 'privacy_request_id', de.privacy_request_id) AS detail`
            : sql`NULL::json AS detail`,
        ]),
      from: (id) => sql`FROM data_export_requests de WHERE de.user_id = ${uid(id)}`,
      keyset: { key: sql`de.requested_at`, kind: 'timestamp', id: sql`de.id` },
    },
    deletions: {
      sources: ['account_deletions'],
      columns: (view) =>
        cols([
          sql`ad.status::text AS status`,
          at(sql`ad.requested_at`, 'requested_at'),
          at(sql`ad.scheduled_for`, 'scheduled_for'),
          at(sql`ad.cancelled_at`, 'cancelled_at'),
          at(sql`ad.executed_at`, 'executed_at'),
          // P-1406 (migration 0376; plan §3.2 A10 Data requests): the member's objects still
          // listed for deletion, as a count through the definer function: no table outside this
          // part is read and no storage key reaches it.
          sql`member_objects_pending(ad.user_id) AS objects_pending`,
          view.privacyRequests
            ? sql`json_build_object('reasons', ad.reasons, 'reason_note', ad.reason_note, 'story_opt_in', ad.story_opt_in, 'reauth_method', ad.reauth_method, 'source', ad.source, 'requested_by_admin', ad.requested_by_admin, 'approval_id', ad.approval_id, 'store_cancel_warned', ad.store_cancel_warned, 'web_billing_cancelled_at', ${iso(sql`ad.web_billing_cancelled_at`)}, 'keep_face_fingerprint', ad.keep_face_fingerprint) AS detail`
            : sql`NULL::json AS detail`,
        ]),
      from: (id) => sql`FROM account_deletions ad WHERE ad.user_id = ${uid(id)}`,
      keyset: { key: sql`ad.requested_at`, kind: 'timestamp', id: sql`ad.id` },
    },
    privacy_requests: {
      sources: ['privacy_requests'],
      columns: (view) =>
        cols([
          sql`pr.public_ref`,
          sql`pr.kind::text AS kind`,
          sql`pr.status`,
          at(sql`pr.due_at`, 'due_at'),
          at(sql`pr.completed_at`, 'completed_at'),
          at(sql`pr.created_at`, 'created_at'),
          view.privacyRequests
            ? sql`pr.contact_email::text AS _contact_email`
            : sql`NULL::text AS _contact_email`,
          view.privacyRequests
            ? sql`json_build_object('field', pr.field, 'source', pr.source, 'handled_by', pr.handled_by, 'notes', pr.notes, 'identity_verified_at', ${iso(sql`pr.identity_verified_at`)}, 'rejection_reason', pr.rejection_reason, 'evidence_count', cardinality(pr.evidence_media_ids)) AS _detail`
            : sql`NULL::json AS _detail`,
        ]),
      from: (id) => sql`FROM privacy_requests pr WHERE pr.user_id = ${uid(id)}`,
      keyset: { key: sql`pr.created_at`, kind: 'timestamp', id: sql`pr.id` },
      item: ({ _contact_email, _detail, ...row }) => ({
        ...row,
        detail:
          _detail === null || _detail === undefined
            ? null
            : {
                ...(_detail as Row),
                contact_email:
                  typeof _contact_email === 'string' ? maskEmailOf(_contact_email) : null,
              },
      }),
    },
    // P-1464 (TRX-1239): the legal holds covering the member, for a holder of
    // `privacy.legal_holds` in a scope covering them, else left out. A hold covers the member when
    // it names them (`user`), a report they made or are reported in (`report`), or a conversation
    // they take part in (`conversation`); the other kinds name no member. Never the reason, the
    // reference or who asked: those stay on A36.
    legal_holds: {
      sources: ['legal_holds', 'reports', 'conversation_participants'],
      columns: cols([
        sql`lh.public_ref`,
        sql`lh.scope_kind`,
        sql`lh.status`,
        at(sql`lh.placed_at`, 'placed_at'),
        at(sql`lh.review_at`, 'review_at'),
        at(sql`lh.released_at`, 'released_at'),
      ]),
      from: (id) => sql`FROM legal_holds lh
        WHERE (lh.scope_kind = 'user' AND lh.scope_id = ${uid(id)})
           OR (lh.scope_kind = 'report' AND lh.scope_id IN (
                 SELECT rp.id FROM reports rp
                  WHERE rp.reporter_id = ${uid(id)} OR rp.reported_user_id = ${uid(id)}))
           OR (lh.scope_kind = 'conversation' AND lh.scope_id IN (
                 SELECT cp.conversation_id FROM conversation_participants cp
                  WHERE cp.user_id = ${uid(id)}))`,
      keyset: { key: sql`lh.placed_at`, kind: 'timestamp', id: sql`lh.id` },
      hidden: 'legalHolds',
    },
  },

  // `users.read`. GAP-MOD05-12 (PLACEHOLDER): typed items, provisional kinds, no wording.
  timeline: {
    items: {
      // P-1042 (TRX-818): with the admin actions' key tables (`memberAuditMatch`), once each.
      sources: [
        ...new Set([
          'users',
          'account_restrictions',
          'appeals',
          'reports',
          'media_assets',
          'subscriptions',
          'consent_records',
          'admin_audit_log',
          ...AUDIT_TARGET_KEY_TABLES,
        ]),
      ],
      columns: cols([
        at(sql`t.at`, 'at'),
        sql`t.kind`,
        sql`t.ref_table AS _ref_table`,
        sql`t.ref_id AS _ref_id`,
      ]),
      from: (id, view) => sql`FROM (SELECT b.*, md5(b.kind || ':' || b.ref_id)::uuid AS tie
          FROM (${timelineUnion(id, view)}) b) t WHERE TRUE`,
      keyset: { key: sql`t.at`, kind: 'timestamp', id: sql`t.tie`, hideId: true },
      item: ({ _ref_table, _ref_id, ...row }) => ({
        ...row,
        ref: { table: _ref_table, id: _ref_id },
      }),
    },
  },
};

/** A safety report section: the member as reporter (`reporter_id`) or as reported. */
function reportSection(side: 'reporter_id' | 'reported_user_id'): SectionSpec {
  return {
    sources: ['reports'],
    // Never `details` (the reporter's own words) or the other party: the case shows them.
    columns: cols([
      sql`rp.public_ref`,
      sql`rp.subject_type::text AS subject_type`,
      sql`rp.context::text AS context`,
      sql`rp.reason_key`,
      sql`rp.include_messages`,
      sql`rp.also_blocked`,
      sql`rp.status::text AS status`,
      sql`rp.severity::int AS severity`,
      at(sql`rp.sla_due_at`, 'sla_due_at'),
      sql`rp.case_id::text AS case_id`,
      sql`rp.resolution_code`,
      at(sql`rp.resolved_at`, 'resolved_at'),
      at(sql`rp.created_at`, 'created_at'),
    ]),
    from: (id) => sql`FROM reports rp WHERE rp.${sql.identifier(side)} = ${uid(id)}`,
    keyset: { key: sql`rp.created_at`, kind: 'timestamp', id: sql`rp.id` },
  };
}

/**
 * The timeline's rows (GAP-MOD05-12): one branch per provisional kind, each over a table another
 * tab lists, each giving `at`, `kind`, `ref_table` and `ref_id` and nothing else. Billing items
 * need `billing.read` and admin actions `audit.read`, as their own tabs do; looks at the member
 * (`member.view`, `member.tab.view`) are not actions.
 */
function timelineUnion(memberId: string, view: TabView): SQL {
  const id = uid(memberId);
  const branches: SQL[] = [
    sql`SELECT u.created_at AS at, 'signed_up'::text AS kind, 'users'::text AS ref_table, u.id::text AS ref_id
          FROM users u WHERE u.id = ${id}`,
    sql`SELECT ar.created_at, 'restriction_created', 'account_restrictions', ar.id::text
          FROM account_restrictions ar WHERE ar.user_id = ${id}`,
    sql`SELECT ar.lifted_at, 'restriction_lifted', 'account_restrictions', ar.id::text
          FROM account_restrictions ar WHERE ar.user_id = ${id} AND ar.lifted_at IS NOT NULL`,
    sql`SELECT ap.created_at, 'appeal_submitted', 'appeals', ap.id::text
          FROM appeals ap WHERE ap.user_id = ${id}`,
    sql`SELECT rp.created_at, 'report_filed', 'reports', rp.id::text
          FROM reports rp WHERE rp.reporter_id = ${id}`,
    sql`SELECT rp.created_at, 'report_received', 'reports', rp.id::text
          FROM reports rp WHERE rp.reported_user_id = ${id}`,
    sql`SELECT mda.created_at, 'media_uploaded', 'media_assets', mda.id::text
          FROM media_assets mda WHERE mda.user_id = ${id}`,
    sql`SELECT cr.created_at, 'consent_changed', 'consent_records', cr.id::text
          FROM consent_records cr WHERE cr.user_id = ${id}`,
  ];
  if (view.billingRead) {
    branches.push(
      sql`SELECT sb.created_at, 'subscription_started', 'subscriptions', sb.id::text
            FROM subscriptions sb WHERE sb.user_id = ${id}`,
      sql`SELECT sb.lapsed_at, 'subscription_ended', 'subscriptions', sb.id::text
            FROM subscriptions sb WHERE sb.user_id = ${id} AND sb.lapsed_at IS NOT NULL`,
    );
  }
  if (view.auditRead) {
    const skipped = sql.join(
      TIMELINE_SKIPPED_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    );
    branches.push(
      sql`SELECT al.created_at, 'admin_action', 'admin_audit_log', al.id::text
            FROM admin_audit_log al
           WHERE ${memberAuditMatch(memberId)} AND al.action NOT IN (${skipped})`,
    );
  }
  return sql.join(branches, sql` UNION ALL `);
}

/** The columns both prompt sections show. */
function promptColumns(): SQL {
  return cols([
    sql`p.key AS prompt_key`,
    sql`p.text_key AS prompt_text_key`,
    sql`pa.position::int AS position`,
    sql`pa.kind::text AS kind`,
    sql`pa.text_answer`,
    sql`CASE WHEN pa.media_id IS NULL THEN NULL ELSE json_build_object('media_id', pa.media_id, 'duration_ms', pa.voice_duration_ms, 'status', ma.status, 'moderation_status', ma.moderation_status) END AS voice`,
    sql`pa.transcript`,
    sql`pa.moderation_status::text AS moderation_status`,
    sql`pa.moderation_labels`,
    at(sql`pa.created_at`, 'created_at'),
    at(sql`pa.updated_at`, 'updated_at'),
  ]);
}

/** One keyset list per paged section; its name keeps cursors to the section that issued them. */
const listOf = (tab: Member360Tab, name: string, keyset: NonNullable<SectionSpec['keyset']>) =>
  defineKeysetList({
    list: `admin.member360.${tab}.${name}`,
    sorts: { newest: { column: column(keyset.key), kind: keyset.kind, direction: 'desc' } },
    id: column(keyset.id),
    idKind: keyset.idKind,
  });

/**
 * The query of one section: a whole read, or one keyset page, for a view (every flag on unless
 * given). Exported for the rule 6 test.
 */
export const sectionQuery = (
  spec: SectionSpec,
  memberId: string,
  page?: PlannedPage,
  view: TabView = FULL_VIEW,
): SQL =>
  spec.keyset && page
    ? sql`SELECT ${columnsOf(spec, view, memberId)}, ${page.key} AS cursor_key,
          ${spec.keyset.id}::text AS id
        ${spec.from(memberId, view)} AND ${page.where ?? sql`TRUE`}
        ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`
    : sql`SELECT ${columnsOf(spec, view, memberId)} ${spec.from(memberId, view)} ORDER BY ${spec.order ?? sql`1`}`;

/** Drops the internal fields: the cursor key and anything masked under a `_` name. */
const strip = (row: Row, hideId = false): Row =>
  Object.fromEntries(
    Object.entries(row).filter(
      ([key]) => key !== 'cursor_key' && !key.startsWith('_') && !(hideId && key === 'id'),
    ),
  );

const oneSection = (message: string) =>
  new ProblemError('validation', {
    detail: 'The cursor is not valid for this list.',
    errors: [{ path: 'cursor', code: 'invalid_format', message }],
  });

/** The URL fields of a signed rendition, or nulls (GAP-MOD05-14, P-0674). */
const urlFields = (signed: SignedVariant | null) => ({
  url: signed?.url ?? null,
  url_expires_at: signed?.expires_at ?? null,
});

/** Signs a section row's rendition for the console, per its spec's `signs` (P-0674). */
const signRow = async (
  spec: SectionSpec,
  row: Row,
  memberId: string,
  signer: VariantSigner | undefined,
): Promise<Row> => {
  const how = spec.signs;
  if (!how) return row;
  const holder = how.in ? (row[how.in] as Row | null) : row;
  if (!holder) return row;
  const mediaId = holder[how.mediaId];
  const signed =
    signer && typeof mediaId === 'string'
      ? await signer.sign({
          variants: row[how.variants],
          userId: memberId,
          mediaId,
          audience: 'admin',
        })
      : null;
  const withUrl = { ...holder, ...urlFields(signed) };
  return how.in ? { ...row, [how.in]: withUrl } : withUrl;
};

const readSection = async (
  tx: Tx,
  tab: Member360Tab,
  name: string,
  memberId: string,
  cursor: string | undefined,
  today: Date,
  view: TabView = NARROW_VIEW,
  limit: number = MEMBER_360_PAGE_SIZE,
  signer?: VariantSigner,
) => {
  const spec = (SECTION_SPECS[tab] as Record<string, SectionSpec>)[name]!;
  const signAll = <R extends Row>(rows: readonly R[]) =>
    Promise.all(rows.map(async (row) => (await signRow(spec, row, memberId, signer)) as R));
  const toItem = (row: Row) =>
    strip(spec.item ? spec.item(row, today, view) : row, spec.keyset?.hideId === true);
  if (!spec.keyset) {
    // A whole section has one page: no cursor of it was ever issued.
    if (cursor !== undefined) throw oneSection('This section has one page');
    const rows = await signAll(
      await tx.execute<Row>(sectionQuery(spec, memberId, undefined, view)),
    );
    return { items: rows.map(toItem), next_cursor: null };
  }
  const page = listOf(tab, name, spec.keyset).plan({ limit, cursor, sort: 'newest' });
  // A section the view does not allow reads nothing (its cursor was still checked above).
  if (spec.requires && !view[spec.requires]) return { items: [], next_cursor: null };
  const rows = await signAll(
    await tx.execute<Row & { cursor_key: string; id: string }>(
      sectionQuery(spec, memberId, page, view),
    ),
  );
  const { items, next_cursor } = page.toResponse(rows, toItem);
  return { items, next_cursor };
};

/** The header query (`TAB_SOURCES.header`). Exported for the rule 6 test. */
export const headerQuery = (memberId: string): SQL => sql`
  SELECT u.id::text AS id, p.nickname, p.birth_date::text AS _birth_date, p.city_name,
         u.country::text AS country, u.role::text AS role, u.plan::text AS plan,
         u.status::text AS status, u.is_verified, ${at(sql`u.verified_at`, 'verified_at')},
         ${at(sql`u.created_at`, 'member_since')}, ${at(sql`u.last_active_at`, 'last_active_at')},
         ${at(sql`u.deletion_scheduled_for`, '_deletion_scheduled_for')},
         EXISTS (SELECT 1 FROM profile_media m WHERE m.user_id = u.id AND m.is_main) AS has_photo,
         (SELECT json_build_object('media_id', a.id, 'variants', a.variants)
            FROM profile_media m JOIN media_assets a ON a.id = m.media_id
           WHERE m.user_id = u.id AND m.is_main LIMIT 1) AS _main_photo,
         coalesce((SELECT json_agg(json_build_object('kind', r.kind,
                                                     'ends_at', ${iso(sql`r.ends_at`)}))
                     FROM account_restrictions r WHERE r.user_id = u.id AND ${LIVE}),
                  '[]'::json) AS _restrictions,
         (SELECT json_build_object('cached_role', d.cached_role, 'computed_role', d.computed_role,
                                   'cached_plan', d.cached_plan, 'computed_plan', d.computed_plan)
            FROM v_role_drift d WHERE d.user_id = u.id) AS role_drift
    FROM users u LEFT JOIN profiles p ON p.user_id = u.id
   WHERE u.id = ${memberId}::uuid`;

/** The overview query (`TAB_SOURCES.overview`). Exported for the rule 6 test. */
export const overviewQuery = (memberId: string): SQL => sql`
  SELECT u.email::text AS _email, u.first_name AS _first_name, u.last_name AS _last_name,
         u.locale::text AS locale, u.signup_path::text AS signup_path,
         u.onboarding_step::int AS onboarding_step, ${at(sql`u.onboarding_completed_at`, 'onboarding_completed_at')},
         ${at(sql`u.email_verified_at`, 'email_verified_at')}, p.profile_strength::int AS profile_strength,
         (SELECT json_build_object('role', e.role, 'plan', e.plan, 'is_verified', e.is_verified,
                                   'is_restricted', e.is_restricted,
                                   'entitlements', e.entitlements)
            FROM v_member_entitlements e WHERE e.user_id = u.id) AS entitlements,
         coalesce((SELECT json_agg(json_build_object(
                      'id', r.id, 'kind', r.kind, 'scope', r.scope, 'source', r.source,
                      'reason_code', r.reason_code, 'member_message_key', r.member_message_key,
                      'starts_at', ${iso(sql`r.starts_at`)},
                      'ends_at', ${iso(sql`r.ends_at`)},
                      'created_at', ${iso(sql`r.created_at`)})
                    ORDER BY r.starts_at DESC, r.id DESC)
                     FROM account_restrictions r WHERE r.user_id = u.id AND ${LIVE}),
                  '[]'::json) AS restrictions,
         (SELECT count(*)::int FROM reports rp
           WHERE rp.reported_user_id = u.id
             AND rp.status IN ('open', 'triaged', 'in_review')) AS open_reports,
         (SELECT count(*)::int FROM moderation_cases mc
           WHERE mc.subject_user_id = u.id
             AND mc.status IN ('queued', 'claimed', 'awaiting_member')) AS open_cases
    FROM users u LEFT JOIN profiles p ON p.user_id = u.id
   WHERE u.id = ${memberId}::uuid`;

/** Thrown inside the transaction so it rolls back with nothing written. */
class OutOfScope extends Error {}

/**
 * Rule 2: every read is matched against the admin's scopes for the permission that guards it
 * (the route puts it in the audit context: `users.read`, or `audit.read` for the audit tab), so
 * a narrower grant of the tab's own permission is never widened by a broader `users.read`
 * (review of #396). 404 outside it.
 */
const scopePermissionOf = (context: AdminAuditContext): string => {
  if (!context.permissionKey)
    throw new Error('a Member 360 read needs its permission in the context');
  return context.permissionKey;
};

const readOverview = async (
  tx: Tx,
  memberId: string,
  today: Date,
  tabView: TabView,
  signer?: VariantSigner,
): Promise<Member360> => {
  const [head] = await tx.execute<Row>(headerQuery(memberId));
  const [view] = await tx.execute<Row>(overviewQuery(memberId));
  if (!head || !view) throw new OutOfScope();
  const [config] = await tx
    .select({ value: remoteConfig.value, min: remoteConfig.minValue, max: remoteConfig.maxValue })
    .from(remoteConfig)
    .where(eq(remoteConfig.key, OVERVIEW_ITEMS_KEY))
    .limit(1);
  const timelineLimit = overviewItems(config);
  // The overview's items are the timeline tab's first page cut to its length (TRX-218); the
  // tables are the timeline's (`TAB_SOURCES.timeline`), read with the same view.
  const timeline = await readSection(
    tx,
    'timeline',
    'items',
    memberId,
    undefined,
    today,
    tabView,
    timelineLimit,
  );
  const restrictions = (head._restrictions ?? []) as { kind: string; ends_at: string | null }[];
  const masked = maskedMember(
    {
      email: view._email as string | null,
      phone: null,
      birthDate: null,
      firstName: view._first_name as string | null,
      lastName: view._last_name as string | null,
    },
    today,
  );
  // GAP-MOD05-14 (P-0674): the main photo's processed rendition, signed for the console.
  const main = head._main_photo as { media_id: string; variants: unknown } | null;
  const photo =
    main && signer
      ? await signer.sign({
          variants: main.variants,
          userId: memberId,
          mediaId: main.media_id,
          audience: 'admin',
        })
      : null;
  const header = {
    ...strip(head),
    photo: urlFields(photo),
    age: ageOn(head._birth_date as string | null, today),
    banners: headerBanners({
      restrictions,
      deletionScheduledFor: head._deletion_scheduled_for as string | null,
      roleDrift: head.role_drift !== null,
    }),
  };
  const {
    locale,
    signup_path,
    onboarding_step,
    onboarding_completed_at,
    email_verified_at,
    ...rest
  } = strip(view);
  return {
    header: header as Member360['header'],
    overview: {
      ...(rest as Omit<Member360['overview'], 'summary' | 'timeline' | 'timeline_limit'>),
      summary: {
        email: masked.email,
        first_name: masked.first_name,
        last_name: masked.last_name,
        locale: locale as string,
        signup_path: signup_path as string,
        onboarding_step: onboarding_step as number,
        onboarding_completed_at: onboarding_completed_at as string | null,
        email_verified_at: email_verified_at as string | null,
      },
      timeline: timeline.items as Member360TimelineItem[],
      timeline_limit: timelineLimit,
    },
  };
};

const inScope = async (
  database: Database,
  context: AdminAuditContext,
  memberId: string,
  tx: Tx,
  permission: string = scopePermissionOf(context),
) => {
  if (!(await memberInScope(database, context.adminId, permission, memberId, tx))) {
    throw new OutOfScope();
  }
};

/**
 * Whether the admin's `cases.read` covers the member's safety tickets by the support inbox's rule
 * (`safetyTicketVisible`: global, or the member's country; a city or queue grant covers none),
 * not by `memberInScope`, whose city match would admit a city grant (GAP-MOD14-54, -55; P-0641).
 * Every ticket of the tab is this member's, so one answer holds for all of them.
 */
const safetyTicketsInView = async (
  database: Database,
  adminId: string,
  memberId: string,
  tx: Tx,
): Promise<boolean> => {
  const [member] = await tx.execute<{ country: string | null }>(sql`
    SELECT country::text AS country FROM users WHERE id = ${memberId}::uuid`);
  const caseScopes = await adminScopes(database, adminId, SAFETY_TICKET_PERMISSION, tx);
  return safetyTicketVisible(caseScopes, {
    channel: SAFETY_CHANNEL,
    country: member?.country ?? null,
  });
};

/**
 * MOD-05-API-03b: the flags of `TabView` this part reads, each true when the admin holds its
 * permission in a scope covering the member (rule 2), as the tab's own permission is matched.
 * P-1042 (TRX-818): and only when the route's guard pipeline cleared the flag's permission for
 * this request (`cleared`, step-up included): holding it is not enough, a `requires_reauth`
 * permission (`privacy.requests`) needs fresh MFA here as everywhere else (rule 1).
 */
const viewOf = async (
  database: Database,
  context: AdminAuditContext,
  memberId: string,
  part: Member360Part,
  cleared: readonly (keyof TabView)[],
  tx: Tx,
): Promise<TabView> => {
  const view = { ...NARROW_VIEW };
  for (const flag of VIEW_FLAGS[part] ?? []) {
    if (!cleared.includes(flag)) continue;
    if (flag === 'safetyTickets') {
      view[flag] = await safetyTicketsInView(database, context.adminId, memberId, tx);
      continue;
    }
    view[flag] = await memberInScope(
      database,
      context.adminId,
      VIEW_PERMISSIONS[flag],
      memberId,
      tx,
    );
  }
  return view;
};

const readTab = async <T extends Member360Tab>(
  tx: Tx,
  { tab, memberId, section, cursor, today = new Date() }: Member360TabInput<T>,
  view: TabView,
  audit?: AuditFn,
  signer?: VariantSigner,
): Promise<Member360TabResponse<T>> => {
  if (audit) {
    await audit({
      action: MEMBER_TAB_VIEW_ACTION,
      targetType: 'users',
      targetId: memberId,
      before: null,
      after: { tab },
      plain: ['tab'],
    });
  }
  const names: readonly string[] = section ? [section] : MEMBER_360_SECTIONS[tab];
  const sections: Record<string, unknown> = {};
  for (const name of names) {
    const { hidden } = (SECTION_SPECS[tab] as Record<string, SectionSpec>)[name]!;
    if (hidden && !view[hidden]) continue;
    sections[name] = await readSection(
      tx,
      tab,
      name,
      memberId,
      cursor,
      today,
      view,
      MEMBER_360_PAGE_SIZE,
      signer,
    );
  }
  return { tab, sections } as Member360TabResponse<T>;
};

export interface Member360StoreOptions {
  /** P-0407's signer (GAP-MOD05-14, P-0674); absent (no storage), every media URL is null. */
  signer?: VariantSigner;
}

export const createMember360Store = (
  database: Database,
  { signer }: Member360StoreOptions = {},
): Member360Reads => ({
  async overview({ context, memberId, cleared, today = new Date() }) {
    try {
      const value = await withAuditedAdminTx(database, context, async (tx, audit) => {
        await inScope(database, context, memberId, tx);
        const view = await viewOf(database, context, memberId, 'overview', cleared, tx);
        const read = await readOverview(tx, memberId, today, view, signer);
        // Rule 7: `member.view` in the transaction of the read it records.
        await recordMemberView(audit, memberId);
        return read;
      });
      return { ok: true, value };
    } catch (error) {
      if (error instanceof OutOfScope) return { ok: false, code: 'not_found' };
      throw error;
    }
  },

  async tab(input) {
    try {
      // Rule 2: the tab's own permission (MEMBER_360_TAB_PERMISSIONS), which its route guarded and
      // put in the context, scopes the member (#396; review of #402).
      const open = async (tx: Tx) => {
        await inScope(database, input.context, input.memberId, tx);
        return viewOf(database, input.context, input.memberId, input.tab, input.cleared, tx);
      };
      const value = AUDITED_TABS.includes(input.tab)
        ? await withAuditedAdminTx(database, input.context, async (tx, audit) =>
            readTab(tx, input, await open(tx), audit, signer),
          )
        : // A tab with nothing to audit is a plain read (rule 37 covers admin writes).
          await database.db.transaction(async (tx) =>
            readTab(tx, input, await open(tx), undefined, signer),
          );
      return { ok: true, value };
    } catch (error) {
      if (error instanceof OutOfScope) return { ok: false, code: 'not_found' };
      throw error;
    }
  },
});

/** Exported for the rule 6 test: every part's queries, built for one member. */
export const partQueries = (memberId: string): Record<Member360Part, SQL[]> => {
  const out = {
    header: [headerQuery(memberId)],
    overview: [overviewQuery(memberId)],
  } as Record<Member360Part, SQL[]>;
  for (const [tab, specs] of Object.entries(SECTION_SPECS) as [
    Member360Tab,
    Record<string, SectionSpec>,
  ][]) {
    out[tab] = Object.entries(specs).map(([name, spec]) =>
      sectionQuery(
        spec,
        memberId,
        spec.keyset
          ? listOf(tab, name, spec.keyset).plan({ limit: MEMBER_360_PAGE_SIZE, sort: 'newest' })
          : undefined,
      ),
    );
  }
  return out;
};

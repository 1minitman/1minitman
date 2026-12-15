import {
  MEMBER_360_PAGE_SIZE,
  MEMBER_360_SECTIONS,
  type Member360,
  type Member360Tab,
  type Member360TabResponse,
} from '@1minitman/contracts';
import { type Database, type KeysetIdKind, type KeysetKind, type Tx } from '@1minitman/db';
import { remoteConfig } from '@1minitman/db/schema';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList, type PlannedPage } from '../../../platform/pagination';
import { withAuditedAdminTx, type AuditFn } from '../../admin-access';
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
  AUDITED_TABS,
  headerBanners,
  MEMBER_TAB_VIEW_ACTION,
  OVERVIEW_ITEMS_KEY,
  overviewItems,
  type Member360Part,
} from '../domain/member-360';
import { memberInScope } from './member-scope';
import { recordMemberView } from './member-view';

/*
 * Member 360 reads on the admin pool (MOD-05-API-03a; plan §3.2 A10, §4.3 rules 2, 3, 5–7).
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
 * settings) are read whole and never have a next page.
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
  /** The tables the section reads; each one of `TAB_SOURCES[tab]`. */
  sources: readonly string[];
  /** The select list: constant SQL naming every column the section returns. */
  columns: SQL;
  /** `FROM … WHERE …` for the member; a paged section's page condition is ANDed on. */
  from: (memberId: string) => SQL;
  /** A paged section: the newest first by `key`, ties broken by `id`. */
  keyset?: { key: SQL; kind: KeysetKind; id: SQL; idKind?: KeysetIdKind };
  /** A whole section: its order. */
  order?: SQL;
  /** Masks the `_` fields into the answer's fields. */
  item?: (row: Row, today: Date) => Row;
}

/** Every section of every 03a tab. Exported for the rule 6 contract test. */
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
      ]),
      from: (id) => sql`FROM profile_media m JOIN media_assets a ON a.id = m.media_id
        WHERE m.user_id = ${id}::uuid`,
      order: sql`m.position, m.media_id`,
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
      ]),
      from: (id) => sql`FROM media_assets a
        WHERE a.user_id = ${id}::uuid AND a.kind IN ('photo', 'clip')
          AND NOT EXISTS (SELECT 1 FROM profile_media m WHERE m.media_id = a.id)
          AND (a.purge_after IS NULL OR a.purge_after > now())`,
      keyset: { key: sql`a.created_at`, kind: 'timestamp', id: sql`a.id` },
    },
  },

  prompts: {
    answers: {
      sources: ['prompt_answers', 'prompts', 'media_assets'],
      columns: sql`pa.id::text AS id, ${promptColumns()}`,
      from: (id) => sql`FROM prompt_answers pa JOIN prompts p ON p.id = pa.prompt_id
        LEFT JOIN media_assets ma ON ma.id = pa.media_id AND ma.user_id = pa.user_id
        WHERE pa.user_id = ${id}::uuid AND pa.removed_at IS NULL`,
      order: sql`pa.position, pa.id`,
    },
    removed: {
      sources: ['prompt_answers', 'prompts', 'media_assets'],
      columns: cols([
        promptColumns(),
        at(sql`pa.removed_at`, 'removed_at'),
        sql`pa.removed_by_kind::text AS removed_by_kind`,
        sql`pa.removed_reason_code`,
        at(sql`pa.undo_until`, 'undo_until'),
      ]),
      from: (id) => sql`FROM prompt_answers pa JOIN prompts p ON p.id = pa.prompt_id
        LEFT JOIN media_assets ma ON ma.id = pa.media_id AND ma.user_id = pa.user_id
        WHERE pa.user_id = ${id}::uuid AND pa.removed_at IS NOT NULL`,
      keyset: { key: sql`pa.removed_at`, kind: 'timestamp', id: sql`pa.id` },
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
    // The number is masked here (rule 3); `countries` is not a table of this tab, so the mask
    // shows no dial code.
    phones: {
      sources: ['phone_numbers'],
      columns: cols([
        sql`n.e164::text AS _e164`,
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
      item: ({ _e164, ...row }) => ({
        ...row,
        phone: typeof _e164 === 'string' ? maskPhoneOf(_e164) : null,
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
    entries: {
      sources: ['admin_audit_log'],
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
      from: (id) => sql`FROM admin_audit_log al
        WHERE al.target_type = 'users' AND al.target_id = ${id}::text`,
      keyset: { key: sql`al.created_at`, kind: 'timestamp', id: sql`al.id`, idKind: 'bigint' },
      item: ({ _ip, _user_agent, ...row }) => ({
        ...row,
        ip: maskIp(_ip as string | null),
        user_agent: maskUserAgent(_user_agent as string | null),
      }),
    },
  },
};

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

/** The query of one section: a whole read, or one keyset page. Exported for the rule 6 test. */
export const sectionQuery = (spec: SectionSpec, memberId: string, page?: PlannedPage): SQL =>
  spec.keyset && page
    ? sql`SELECT ${spec.columns}, ${page.key} AS cursor_key,
          ${spec.keyset.id}::text AS id
        ${spec.from(memberId)} AND ${page.where ?? sql`TRUE`}
        ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`
    : sql`SELECT ${spec.columns} ${spec.from(memberId)} ORDER BY ${spec.order ?? sql`1`}`;

/** Drops the internal fields: the cursor key and anything masked under a `_` name. */
const strip = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row).filter(([key]) => key !== 'cursor_key' && !key.startsWith('_')),
  );

const oneSection = (message: string) =>
  new ProblemError('validation', {
    detail: 'The cursor is not valid for this list.',
    errors: [{ path: 'cursor', code: 'invalid_format', message }],
  });

const readSection = async (
  tx: Tx,
  tab: Member360Tab,
  name: string,
  memberId: string,
  cursor: string | undefined,
  today: Date,
) => {
  const spec = (SECTION_SPECS[tab] as Record<string, SectionSpec>)[name]!;
  const toItem = (row: Row) => strip(spec.item ? spec.item(row, today) : row);
  if (!spec.keyset) {
    // A whole section has one page: no cursor of it was ever issued.
    if (cursor !== undefined) throw oneSection('This section has one page');
    const rows = await tx.execute<Row>(sectionQuery(spec, memberId));
    return { items: [...rows].map(toItem), next_cursor: null };
  }
  const page = listOf(tab, name, spec.keyset).plan({
    limit: MEMBER_360_PAGE_SIZE,
    cursor,
    sort: 'newest',
  });
  const rows = await tx.execute<Row & { cursor_key: string; id: string }>(
    sectionQuery(spec, memberId, page),
  );
  const { items, next_cursor } = page.toResponse([...rows], toItem);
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

const readOverview = async (tx: Tx, memberId: string, today: Date): Promise<Member360> => {
  const [head] = await tx.execute<Row>(headerQuery(memberId));
  const [view] = await tx.execute<Row>(overviewQuery(memberId));
  if (!head || !view) throw new OutOfScope();
  const [config] = await tx
    .select({ value: remoteConfig.value, min: remoteConfig.minValue, max: remoteConfig.maxValue })
    .from(remoteConfig)
    .where(eq(remoteConfig.key, OVERVIEW_ITEMS_KEY))
    .limit(1);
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
  const header = {
    ...strip(head),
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
      // The timeline is MOD-05-API-03b's (P-0405); until it exists the overview has no items.
      timeline: [],
      timeline_limit: overviewItems(config),
    },
  };
};

const inScope = async (
  database: Database,
  context: AdminAuditContext,
  memberId: string,
  tx: Tx,
) => {
  if (!(await memberInScope(database, context.adminId, scopePermissionOf(context), memberId, tx))) {
    throw new OutOfScope();
  }
};

const readTab = async <T extends Member360Tab>(
  tx: Tx,
  { tab, memberId, section, cursor, today = new Date() }: Member360TabInput<T>,
  audit?: AuditFn,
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
    sections[name] = await readSection(tx, tab, name, memberId, cursor, today);
  }
  return { tab, sections } as Member360TabResponse<T>;
};

export const createMember360Store = (database: Database): Member360Reads => ({
  async overview({ context, memberId, today = new Date() }) {
    try {
      const value = await withAuditedAdminTx(database, context, async (tx, audit) => {
        await inScope(database, context, memberId, tx);
        const read = await readOverview(tx, memberId, today);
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
      const value = AUDITED_TABS.includes(input.tab)
        ? await withAuditedAdminTx(database, input.context, async (tx, audit) => {
            await inScope(database, input.context, input.memberId, tx);
            return readTab(tx, input, audit);
          })
        : // A tab with nothing to audit is a plain read (rule 37 covers admin writes).
          await database.db.transaction(async (tx) => {
            await inScope(database, input.context, input.memberId, tx);
            return readTab(tx, input);
          });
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

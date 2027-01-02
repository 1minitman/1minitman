import type { Member360Tab } from '@1minitman/contracts';

/*
 * Member 360 rules that need no database (MOD-05-API-03a; plan §3.2 A10, §4.3 rules 5 and 6).
 */

/**
 * Rule 6: the tables each part of Member 360 may read, exactly as §3.2 lists them for that tab
 * (A10 "Tables" column). Every section query of a tab reads only these; a contract test compares
 * this list with the plan and every query's FROM and JOIN with this list.
 */
export const TAB_SOURCES = {
  header: [
    'users',
    'profiles',
    'profile_media',
    'media_assets',
    'account_restrictions',
    'v_role_drift',
  ],
  overview: [
    'users',
    'profiles',
    'v_member_entitlements',
    'account_restrictions',
    'reports',
    'moderation_cases',
  ],
  profile: [
    'profiles',
    'nickname_history',
    'profile_languages',
    'profile_vibes',
    'profile_answers',
    'option_sets',
    'options',
    'partner_preferences',
    'partner_preference_options',
    'partner_preference_sections',
    'international_countries',
    'user_settings',
    'industries',
  ],
  media: ['profile_media', 'media_assets'],
  prompts: ['prompt_answers', 'prompts', 'media_assets'],
  verification: [
    'badge_applications',
    'verification_records',
    'liveness_sessions',
    'face_templates',
    'carrier_checks',
    'phone_numbers',
    'safety_briefing_acks',
    'upgrade_progress',
    'pending_actions',
  ],
  devices: [
    'devices',
    'sessions',
    'login_attempts',
    'new_device_challenges',
    'account_lockouts',
    'password_resets',
    'oauth_identities',
    'password_credentials',
    'push_tokens',
  ],
  consents: ['consent_records', 'v_current_consents', 'legal_documents'],
  audit: ['admin_audit_log'],
  // MOD-05-API-03b (TRX-218).
  billing: [
    'subscriptions',
    'subscription_events',
    'transactions',
    'invoices',
    'refunds',
    'disputes',
    'entitlement_grants',
    'trials',
    'billing_credits',
    'lapse_choices',
    'billing_customers',
    'role_history',
    'usage_counters',
  ],
  safety: [
    'reports',
    'blocks',
    'hidden_profiles',
    'moderation_cases',
    'moderation_actions',
    'account_restrictions',
    'appeals',
    'abuse_rule_hits',
    'trust_signals',
    'identity_links',
    'trusted_contacts',
    'safety_checkins',
    'safety_escalations',
  ],
  connections: [
    'matches',
    'intro_sessions',
    'conversations',
    'conversation_participants',
    'dm_requests',
    'groups',
    'group_members',
    'meetups',
    'meetup_rsvps',
    'calls',
    'reactions',
    'spotlight_rotations',
  ],
  notifications: [
    'notification_preferences',
    'notification_categories',
    'push_tokens',
    'user_settings',
    'notifications',
    'inbox_items',
    'email_suppressions',
  ],
  support: ['support_tickets', 'feedback', 'help_article_votes'],
  // P-1464 (TRX-1239): `legal_holds` for the holds covering the member; `reports` and
  // `conversation_participants` only as keys, to find the reports and conversations they are in.
  'data-requests': [
    'data_export_requests',
    'account_deletions',
    'privacy_requests',
    'legal_holds',
    'reports',
    'conversation_participants',
  ],
  // §3.2 lists "the tables above" for the timeline: these are the ones it reads, each a table
  // another row lists (the contract test checks that).
  timeline: [
    'users',
    'account_restrictions',
    'appeals',
    'reports',
    'media_assets',
    'subscriptions',
    'consent_records',
    'admin_audit_log',
  ],
} as const satisfies Record<Member360Tab | 'header' | 'overview', readonly string[]>;

export type Member360Part = keyof typeof TAB_SOURCES;

/** The A10 row each part is listed under in §3.2. */
export const PLAN_ROWS: Record<Member360Part, string> = {
  header: 'Header (all tabs)',
  overview: 'Overview',
  profile: 'Profile',
  media: 'Media',
  prompts: 'Prompts',
  verification: 'Verification',
  devices: 'Devices & sessions',
  consents: 'Consents',
  audit: 'Audit',
  billing: 'Billing',
  safety: 'Safety',
  connections: 'Connections',
  notifications: 'Notifications',
  support: 'Support',
  'data-requests': 'Data requests',
  timeline: 'Timeline',
};

/**
 * Read-only reference catalogues any part may read on top of its §3.2 tables (coordinator,
 * 12 Dec 2026; TRX-218, after TRX-215's rule 6 note): they hold no member data, only the lookup a
 * mask or a label needs. `countries` gives the dial code of a masked phone.
 */
export const REFERENCE_CATALOGUES = ['countries'] as const;

/**
 * Tables a part may use as a join key only (coordinator, 12 Dec 2026; TRX-218 rule 6 note): in a
 * FROM or JOIN to reach the part's own tables, matched on id or email, never selected or
 * returned. `users` lets the notifications tab find the suppressions of the member's address.
 */
export const JOIN_KEY_ONLY = ['users'] as const;

/**
 * P-1042 (TRX-818): every `admin_audit_log.target_type` an apps/api writer uses whose row names a
 * member, as the A10 Audit tab and the timeline's admin actions read them (plan §3.2 A10 "Audit:
 * admin actions on this member", §4.3 rule 7). Rows stay as written (the log is append-only), so
 * the reads match each kind by its own target id: the member's id for `MEMBER_ID_AUDIT_TARGETS`,
 * the id of one of the member's own rows for the others (the store ties it back to the member
 * through `AUDIT_TARGET_KEY_TABLES`). The writer scan in `member-audit-targets.test.ts` fails on a
 * target type that is in neither this list nor its list of kinds that name no member.
 */
export const MEMBER_ID_AUDIT_TARGETS = ['users', 'user', 'profile'] as const;

/** The kinds whose `target_id` is the id of a row of the member (see `MEMBER_ID_AUDIT_TARGETS`). */
export const MEMBER_ROW_AUDIT_TARGETS = [
  'account_restriction',
  'age_verification_request',
  'appeal',
  'badge_application',
  'billing_credit',
  'data_export_requests',
  'disputes',
  'entitlement_grant',
  // P-1323 (TRX-1097): a ticket opened from feedback (`support.ticket_from_feedback`) names the row.
  'feedback',
  'identity_link',
  // P-1043 (TRX-819): the admin receipt link (`billing.invoice.download`) names the invoice.
  'invoices',
  'legal_holds',
  'media_asset',
  'moderation_case',
  'privacy_requests',
  'prompt_answer',
  'report',
  'reverification_request',
  'safety_escalation',
  'subscriptions',
  'support_tickets',
  'transactions',
] as const;

export type MemberRowAuditTarget = (typeof MEMBER_ROW_AUDIT_TARGETS)[number];

/** Every audit target type the A10 Audit tab and the timeline read for a member. */
export const MEMBER_AUDIT_TARGETS: readonly string[] = [
  ...MEMBER_ID_AUDIT_TARGETS,
  ...MEMBER_ROW_AUDIT_TARGETS,
];

/**
 * P-1042 (TRX-818): the tables the Audit tab and the timeline read as a key only, to tie a row-id
 * audit target back to the member (`target_id IN (SELECT id … WHERE user_id = member)`): never
 * selected or returned, as `JOIN_KEY_ONLY`. The contract test admits them for those two parts
 * alone and checks no select list names them.
 */
export const AUDIT_TARGET_KEY_TABLES = [
  'account_restrictions',
  'age_verification_requests',
  'appeals',
  'badge_applications',
  'billing_credits',
  'data_export_requests',
  'disputes',
  'entitlement_grants',
  'feedback',
  'identity_links',
  'invoices',
  'legal_holds',
  'media_assets',
  'moderation_cases',
  'privacy_requests',
  'prompt_answers',
  'reports',
  'reverification_requests',
  'safety_escalations',
  'subscriptions',
  'support_tickets',
  'transactions',
] as const;

/** The parts that read audit rows naming the member, and so may read `AUDIT_TARGET_KEY_TABLES`. */
export const AUDIT_TARGET_PARTS: readonly Member360Part[] = ['audit', 'timeline'];

/**
 * What a read may show beyond its tab's permission, from permissions the admin also holds in a
 * scope covering the member (rule 2): `cases.read` shows the members behind blocks and identity
 * links (rule 5: never to support roles); `privacy.requests` shows the data requests whole;
 * `billing.read` and `audit.read` let the timeline carry billing and admin-action items, as the
 * billing and audit tabs would. `safetyTickets` lets the support tab list the member's tickets on
 * channel `safety`: `cases.read` in a scope covering them by the support module's rule (global or
 * the member's country only, `safetyTicketVisible`; GAP-MOD14-55, P-0641). `legalHolds` (P-1464,
 * TRX-1239): `privacy.legal_holds` shows the data requests tab's legal holds section, which is
 * left out of the answer without it.
 */
export interface TabView {
  casesRead: boolean;
  safetyTickets: boolean;
  privacyRequests: boolean;
  billingRead: boolean;
  auditRead: boolean;
  legalHolds: boolean;
}

/** The permission behind each `TabView` flag. */
export const VIEW_PERMISSIONS: Record<keyof TabView, string> = {
  casesRead: 'cases.read',
  safetyTickets: 'cases.read',
  privacyRequests: 'privacy.requests',
  billingRead: 'billing.read',
  auditRead: 'audit.read',
  legalHolds: 'privacy.legal_holds',
};

/** The flags each part reads; the others stay false and cost no lookup. */
export const VIEW_FLAGS: Partial<Record<Member360Part, readonly (keyof TabView)[]>> = {
  overview: ['billingRead', 'auditRead'],
  safety: ['casesRead'],
  support: ['safetyTickets'],
  'data-requests': ['privacyRequests', 'legalHolds'],
  timeline: ['billingRead', 'auditRead'],
};

/** A view with nothing beyond the tab's own permission. */
export const NARROW_VIEW: TabView = {
  casesRead: false,
  safetyTickets: false,
  privacyRequests: false,
  billingRead: false,
  auditRead: false,
  legalHolds: false,
};

/**
 * The timeline's audit rows: an admin action on the member, not a look at it. Opening a member
 * or a tab writes a row every time and would bury the actions.
 */
export const TIMELINE_SKIPPED_ACTIONS = ['member.view', 'member.tab.view'] as const;

/** The audit action of opening a tab that §4.1 audits (billing, safety, devices). */
export const MEMBER_TAB_VIEW_ACTION = 'member.tab.view';

/**
 * The tabs whose opening writes `member.tab.view` (§4.1): devices (03a), billing and safety (03b);
 * P-1042 (TRX-818): media (signed photo URLs; STD-11 THR-55, every member view audited) and data
 * requests (the privacy-request detail), as the survey P-1040 ruled.
 */
export const AUDITED_TABS: readonly Member360Tab[] = [
  'devices',
  'billing',
  'safety',
  'media',
  'data-requests',
];

/** How many timeline items the overview carries (GAP-MOD05-11, migration 0057). */
export const OVERVIEW_ITEMS_KEY = 'admin.member360_overview_items';
/** The seeded value, used when the key is missing or out of its bounds. */
export const SEEDED_OVERVIEW_ITEMS = 10;

/** The row of `remote_config` the overview length comes from, as read. */
export interface OverviewItemsRow {
  value: unknown;
  min: unknown;
  max: unknown;
}

/**
 * The overview length: the key's whole number when it lies within its own bounds, else the
 * seeded 10. The overview never fails for want of the setting.
 */
export const overviewItems = (row: OverviewItemsRow | null | undefined): number => {
  if (!row || (typeof row.value !== 'number' && typeof row.value !== 'string')) {
    return SEEDED_OVERVIEW_ITEMS;
  }
  const items = Number(row.value);
  if (!Number.isInteger(items) || items <= 0) return SEEDED_OVERVIEW_ITEMS;
  if (row.min !== null && row.min !== undefined && items < Number(row.min)) {
    return SEEDED_OVERVIEW_ITEMS;
  }
  if (row.max !== null && row.max !== undefined && items > Number(row.max)) {
    return SEEDED_OVERVIEW_ITEMS;
  }
  return items;
};

/** The banners of the A10 header, most severe first. */
export type BannerKind = 'restricted' | 'suspended' | 'banned' | 'deletion_pending' | 'role_drift';

const RESTRICTION_ORDER: Record<string, number> = { banned: 0, suspended: 1, restricted: 2 };

/**
 * The header's banners: each live restriction kind once (banned, suspended, restricted, with the
 * latest end, null when any is open-ended), then deletion pending, then role drift.
 */
export const headerBanners = (input: {
  restrictions: readonly { kind: string; ends_at: string | null }[];
  deletionScheduledFor: string | null;
  roleDrift: boolean;
}): { kind: BannerKind; until: string | null }[] => {
  const byKind = new Map<string, string | null>();
  for (const { kind, ends_at } of input.restrictions) {
    if (!(kind in RESTRICTION_ORDER)) continue;
    if (!byKind.has(kind)) byKind.set(kind, ends_at);
    else {
      const seen = byKind.get(kind) ?? null;
      byKind.set(kind, seen === null || ends_at === null ? null : seen > ends_at ? seen : ends_at);
    }
  }
  const banners: { kind: BannerKind; until: string | null }[] = [...byKind.entries()]
    .sort(([a], [b]) => (RESTRICTION_ORDER[a] ?? 9) - (RESTRICTION_ORDER[b] ?? 9))
    .map(([kind, until]) => ({ kind: kind as BannerKind, until }));
  if (input.deletionScheduledFor !== null) {
    banners.push({ kind: 'deletion_pending', until: input.deletionScheduledFor });
  }
  if (input.roleDrift) banners.push({ kind: 'role_drift', until: null });
  return banners;
};

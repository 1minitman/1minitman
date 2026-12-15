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
  header: ['users', 'profiles', 'profile_media', 'account_restrictions', 'v_role_drift'],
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
};

/** The audit action of opening a tab that §4.1 audits (billing, safety, devices). */
export const MEMBER_TAB_VIEW_ACTION = 'member.tab.view';

/** The 03a tabs whose opening writes `member.tab.view`; billing and safety are MOD-05-API-03b's. */
export const AUDITED_TABS: readonly Member360Tab[] = ['devices'];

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

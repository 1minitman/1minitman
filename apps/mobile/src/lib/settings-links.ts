/**
 * Where D17's rows go (MOD-03-MOB-08b). A row whose screen is built is listed here and opens it;
 * a row whose screen is not built yet shows only a value it can read (plan, verification) or is
 * not shown at all, so no control leads nowhere (GAP-MOD03-104). Each task adds its own entry:
 * BL1 plan and billing (MOD-10), PM4 verification (MOD-06), LG6 privacy and data, OB2 language,
 * AS2 delete account, the phone and the provider rows (MOD-03-MOB-04, P1).
 */
export type SettingsLink =
  | 'security'
  | 'plan'
  | 'verification'
  | 'privacy'
  | 'language'
  | 'deleteAccount'
  | 'phone'
  | 'providers'
  | 'blocked'
  | 'partnerPreferences'
  | 'safetyBriefing'
  | 'international'
  | 'filters';

export const SETTINGS_LINKS: Partial<Record<SettingsLink, string>> = {
  security: '/settings/security',
  // H5 Blocked & hidden (P-0751).
  blocked: '/settings/blocked',
  // P3 (P-0778).
  partnerPreferences: '/upgrade/preferences',
  // Plan & billing, the minimal hub (P-0899) until BL1 (P-0908).
  plan: '/billing',
  // GD3 (P-0915).
  safetyBriefing: '/upgrade/safety-briefing',
  // GD2 (P-0917).
  international: '/upgrade/international',
  // D1·F (P-1189).
  filters: '/filters',
  // LG6 Privacy and data (P-1439).
  privacy: '/settings/privacy',
};

/** The route a row opens, or null while its screen is not built yet. */
export const settingsLink = (
  link: SettingsLink,
  links: Partial<Record<SettingsLink, string>> = SETTINGS_LINKS,
) => links[link] ?? null;

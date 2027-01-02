import type { AbuseRuleMatch } from './abuse-rules';

/**
 * Nickname, location, consents and the legal read (MOD-03-API-03c; TRX-160; rules 21–24;
 * GAP-MOD03-55 to GAP-MOD03-61).
 */

/** Rule 22, GAP-MOD03-55: points are snapped to 0.01° (about 1.1 km) before they are stored. */
export const LOCATION_GRID_DEGREES = 0.01;

/** GAP-MOD03-56: a GPS point takes the nearest city whose centre is within 50 km. */
export const CITY_RADIUS_METRES = 50_000;

export const NICKNAME_MIN = 2;
export const NICKNAME_MAX = 20;

/** The field code for an inline-blocked name: the seeded rule keys first, then any other rule. */
export const blockedNameCode = (
  matches: AbuseRuleMatch[],
): 'reserved' | 'contact_details' | 'not_allowed' => {
  const blocking = matches.filter((m) => m.action === 'block_inline');
  if (blocking.some((m) => m.key === 'reserved_names')) return 'reserved';
  if (blocking.some((m) => m.key === 'contact_details')) return 'contact_details';
  return 'not_allowed';
};

export type MarketStatus = 'live' | 'beta' | 'waitlist';

export type MarketVerdict = 'save' | 'redeem' | 'invite_required' | 'waitlist';

/**
 * Rule 23, GAP-MOD03-57, sign-up only: a live city is saved; a beta city needs an invite while
 * `markets.beta_requires_invite` is on; a waitlist city, a city in no market, or no city at all
 * is refused.
 */
export const marketVerdict = (
  status: MarketStatus | null,
  betaRequiresInvite: boolean,
  hasInviteCode: boolean,
): MarketVerdict => {
  if (status === 'live') return 'save';
  if (status === 'beta') {
    if (!betaRequiresInvite) return 'save';
    return hasInviteCode ? 'redeem' : 'invite_required';
  }
  return 'waitlist';
};

/** The C5 consents sign-up needs (rule 21). */
export const SIGNUP_CONSENT_KINDS = ['age_18', 'terms', 'privacy', 'guidelines'] as const;

/**
 * Consents this module records; other kinds belong to their own modules (TRX-160). P-1492
 * (TRX-1267; GAP-MOD06-40): `biometric` too, as the MOD-06 plan's B3 names this route; it is
 * granted here and withdrawn through the verification withdrawal.
 */
export const MEMBER_SETUP_CONSENT_KINDS = [
  ...SIGNUP_CONSENT_KINDS,
  'location',
  'biometric',
] as const;
export type MemberSetupConsentKind = (typeof MEMBER_SETUP_CONSENT_KINDS)[number];

/** Kinds that name a legal document; the others take a document's version (GAP-59, GAP-61). */
export const DOCUMENT_CONSENTS = {
  terms: 'terms',
  privacy: 'privacy',
  guidelines: 'guidelines',
} as const;
export const VERSION_FROM = { age_18: 'terms', location: 'privacy' } as const;

/** P-1492: the document a biometric consent names, and the screens it is given on (B3, B5). */
export const BIOMETRIC_DOCUMENT = 'biometric_notice';
export const BIOMETRIC_SCREENS: readonly string[] = ['B3', 'B5'];

/** Only `location` may be withdrawn here; the C5 kinds are granted (TRX-160 (c)). */
export const actionAllowed = (kind: MemberSetupConsentKind, action: 'granted' | 'withdrawn') =>
  action === 'granted' || kind === 'location';

/** The onboarding step a consent needs while the account is in onboarding: C5 is 9, C6 is 10. */
export const consentStep = (kind: MemberSetupConsentKind): number => (kind === 'location' ? 10 : 9);

/** Legal documents fall back to English (GAP-MOD03-60). */
export const LEGAL_FALLBACK_LOCALE = 'en';

// ---- Re-acceptance (MOD-16-API-01b; MOD-16 plan rule 8; GAP-MOD16-02, GAP-MOD16-14) ----------

/** What the re-accept rules read of a legal version. */
export interface ReacceptDates {
  status: string;
  reacceptFrom: Date | null;
  effectiveAt: Date | null;
}

/**
 * The re-accept window of a published version: from `reaccept_from` ("from `reaccept_from` the
 * member is asked to accept the new version", rule 8) until `effective_at`, when it becomes the
 * version in effect. Inside it `POST /v1/consents` takes this version as well as the one in
 * effect (coordinator, 15 Dec 2026). No window without both dates (GAP-MOD16-23).
 */
export const inReacceptWindow = (doc: ReacceptDates, now: Date): boolean =>
  doc.status === 'published' &&
  doc.reacceptFrom !== null &&
  doc.effectiveAt !== null &&
  doc.reacceptFrom.getTime() <= now.getTime() &&
  now.getTime() < doc.effectiveAt.getTime();

/**
 * Orders two legal versions (`^[0-9]+\.[0-9]+$`, `legal_documents.version`) by number: 1.10 is
 * after 1.9. Negative when `a` is earlier.
 */
export const compareLegalVersions = (a: string, b: string): number => {
  const [aMajor = 0, aMinor = 0] = a.split('.').map(Number);
  const [bMajor = 0, bMinor = 0] = b.split('.').map(Number);
  return aMajor === bMajor ? aMinor - bMinor : aMajor - bMajor;
};

/** A member's current consent of a kind: its newest `consent_records` row. */
export interface CurrentConsent {
  kind: string;
  action: 'granted' | 'withdrawn';
  version: string;
}

/**
 * Whether a version the member is asked to accept is still due: unless their current consent of
 * the kind grants this version or a later one (GAP-MOD16-23).
 */
export const reacceptDue = (version: string, consent: CurrentConsent | undefined): boolean =>
  !(consent?.action === 'granted' && compareLegalVersions(consent.version, version) >= 0);

/**
 * Blocking once the version is in effect: `effective_at` passed, or none set (in effect since
 * publication). Advisory only: nothing about the account changes (rule 8; coordinator ruling).
 */
export const reacceptBlocking = (effectiveAt: Date | null, now: Date): boolean =>
  effectiveAt === null || effectiveAt.getTime() <= now.getTime();

import type {
  AdminCitySchema,
  AdminCountrySchema,
  AdminLanguageSchema,
  AdminMarketAcceptedSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31g markets (MOD-02-ADM-02a): pure helpers. The console changes one thing here, a city's
// market status, through a request a second admin approves (GAP-MOD02-69). Country and language
// rows are read-only until boards show their editors (GAP-MOD02-69, -73). Moving a city into
// `live` or `beta` warns when its country has no verified emergency number (rule 23,
// GAP-MOD02-72) and needs the legal review ticked first (GAP-MOD02-70, console only).

export type Country = z.infer<typeof AdminCountrySchema>;
export type City = z.infer<typeof AdminCitySchema>;
export type Language = z.infer<typeof AdminLanguageSchema>;
export type MarketAccepted = z.infer<typeof AdminMarketAcceptedSchema>;

export const CITY_STATUSES = ['live', 'beta', 'waitlist'] as const;
export type CityStatus = (typeof CITY_STATUSES)[number];

/** The `i18n_strings` prefix every country's `name_key` uses (the seeds' `country.xx`). */
export const COUNTRY_KEY_PREFIX = 'country.';

const STATUS_LABEL: Record<CityStatus, MessageKey> = {
  live: 'admin.markets.status_live',
  beta: 'admin.markets.status_beta',
  waitlist: 'admin.markets.status_waitlist',
};
const STATUS_WORD: Record<CityStatus, MessageKey> = {
  live: 'admin.markets.word_live',
  beta: 'admin.markets.word_beta',
  waitlist: 'admin.markets.word_waitlist',
};
const STATUS_EFFECT: Record<CityStatus, MessageKey> = {
  live: 'admin.markets.effect_live',
  beta: 'admin.markets.effect_beta',
  waitlist: 'admin.markets.effect_waitlist',
};

export const isCityStatus = (value: unknown): value is CityStatus =>
  typeof value === 'string' && (CITY_STATUSES as readonly string[]).includes(value);

/** "Live", "Beta · invite only", "Waitlist"; a city with no status shows a dash. */
export const cityStatusLabel = (status: City['market_status']) =>
  status === null ? '—' : t(STATUS_LABEL[status]);

/** The status as a word in a sentence: "live", "beta", "the waitlist". */
export const statusWord = (status: CityStatus) => t(STATUS_WORD[status]);

/** What the move means for members (the board's dialog sentence). */
export const statusEffect = (status: CityStatus, city: string) =>
  t(STATUS_EFFECT[status], { city });

/**
 * A country's name: its `name_key`'s English text when the console could read it
 * (`i18n.manage`), else the ISO code (GAP-MOD02-67).
 */
export const countryName = (
  country: Pick<Country, 'iso2' | 'name_key'>,
  names: ReadonlyMap<string, string>,
) => names.get(country.name_key) ?? country.iso2;

/** "Launch market", or the default status a new city there takes ("Waitlist", "Beta"). */
export const marketText = (country: Country) => {
  if (country.is_launch_market) return t('admin.markets.launch_market');
  return country.default_market_status === null
    ? '—'
    : cityStatusLabel(country.default_market_status);
};

/**
 * The emergency number's line under it: who verified it and when (the GAP-MOD02-44 rule: the
 * name when the console could read it, GAP-MOD02-68), or that it is not verified.
 */
export const emergencyNote = (country: Country, names: ReadonlyMap<string, string>): string => {
  if (country.emergency_number === null) return t('admin.markets.emergency_none_note');
  const at = country.emergency_number_verified_at;
  if (at === null) return t('admin.markets.emergency_unverified');
  const by = country.emergency_number_verified_by;
  const admin = by === null ? undefined : names.get(by);
  return admin
    ? t('admin.markets.emergency_verified_by', { admin, date: formatDayTime(at) })
    : t('admin.markets.emergency_verified', { date: formatDayTime(at) });
};

/** Rule 23: a city opened there would show members no emergency number they can trust. */
export const hasVerifiedEmergency = (country: Country | undefined) =>
  country !== undefined &&
  country.emergency_number !== null &&
  country.emergency_number_verified_at !== null;

/** "6.5244, 3.3792", with a true minus sign. */
export const centreText = (city: Pick<City, 'latitude' | 'longitude'>) =>
  [city.latitude, city.longitude].map((value) => value.toFixed(4).replace('-', '−')).join(', ');

/** Languages most used first, as on the board; ties by code. */
export const languagesInOrder = (rows: readonly Language[]) =>
  [...rows].sort((a, b) => b.popularity - a.popularity || a.code.localeCompare(b.code));

// ---- "Change a city's status" ----------------------------------------------------------------

/** Opening a city to members: the moves that need the legal review and may warn (rule 23). */
export const opens = (status: CityStatus) => status === 'live' || status === 'beta';

/**
 * The status the dialog starts on: the next step for the city (waitlist to beta, beta to live),
 * and back to beta from live.
 */
export const defaultTarget = (current: City['market_status']): CityStatus =>
  current === 'beta' ? 'live' : 'beta';

export interface StatusDraft {
  status: CityStatus;
  legal: boolean;
  reason: string;
}
export type StatusField = 'status' | 'legal' | 'reason';

export const statusErrors = (
  city: Pick<City, 'market_status'>,
  draft: StatusDraft,
): { field: StatusField; message: MessageKey }[] => {
  const errors: { field: StatusField; message: MessageKey }[] = [];
  if (draft.status === city.market_status) {
    errors.push({ field: 'status', message: 'admin.markets.error_status' });
  }
  if (opens(draft.status) && !draft.legal) {
    errors.push({ field: 'legal', message: 'admin.markets.error_legal' });
  }
  const reason = draft.reason.trim().length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.markets.error_reason' });
  }
  return errors;
};

/** The status a waiting city request asks for, from its payload's `after`, or null. */
export const requestedStatus = (payload: unknown): CityStatus | null => {
  const after = (payload as { after?: { market_status?: unknown } } | null)?.after;
  return isCityStatus(after?.market_status) ? after.market_status : null;
};

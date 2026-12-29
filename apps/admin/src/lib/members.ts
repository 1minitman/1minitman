import { MEMBER_EXPORT_MAX, type MemberDirectoryRowSchema } from '@1minitman/contracts';
import type { Tier } from '@1minitman/ui-web';
import type { z } from 'zod';

// The A09 member directory (MOD-05-ADM-01, P-0688; MOD-05 plan §3.2 A09, §5): pure helpers for
// the URL, the API's query and the search box. Every filter is a URL parameter so a view can be
// shared; rows carry no contact detail at all (rule 3), and scope is the server's (rule 2).

export type MemberRow = z.infer<typeof MemberDirectoryRowSchema>;

/** The filter values `GET /admin/v1/members` accepts (MemberDirectoryQuerySchema). */
export const MEMBER_STATUSES = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
  'deleted',
] as const satisfies readonly MemberRow['status'][];
export const MEMBER_ROLES = [
  'BASIC',
  'PENDING_REVIEW',
  'ACTIVE',
  'CLASSIC',
  'SUPER',
] as const satisfies readonly MemberRow['tier'][];
export const MEMBER_PLANS = [
  'free',
  'premium',
  'gold',
] as const satisfies readonly MemberRow['plan'][];
export const SIGNUP_PATHS = ['email', 'google', 'apple'] as const;
export const GENDERS = ['man', 'woman'] as const;
export const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const;
export const RESTRICTIONS = [
  'restricted',
  'suspended',
  'banned',
] as const satisfies readonly MemberRow['restrictions'][number][];

export const PAGE_SIZES = [25, 50, 100] as const;
export type PageSize = (typeof PAGE_SIZES)[number];
export const DEFAULT_PAGE_SIZE: PageSize = 50;

/** Bulk revoke and export take at most `admin.bulk_action_max` members (migration 0055). */
export const BULK_MAX = MEMBER_EXPORT_MAX;

export const MULTI_FILTERS = {
  status: MEMBER_STATUSES,
  role: MEMBER_ROLES,
  plan: MEMBER_PLANS,
  signup_path: SIGNUP_PATHS,
  restriction: RESTRICTIONS,
  gender: GENDERS,
  intention: INTENTIONS,
} as const;
export type MultiFilter = keyof typeof MULTI_FILTERS;
export const YES_NO_FILTERS = ['verified', 'open_reports', 'deletion_pending'] as const;
export type YesNoFilter = (typeof YES_NO_FILTERS)[number];
export const DATE_FILTERS = [
  'signed_up_from',
  'signed_up_to',
  'last_active_from',
  'last_active_to',
] as const;
export type DateFilter = (typeof DATE_FILTERS)[number];

/**
 * The directory's orders as the URL names them, each with the API sort it asks for (P-1207,
 * GAP-MOD05-16). Absent is newest sign-ups first (`created_at:desc`); `asc` keeps the name saved
 * views and links already carry. A never-active member, or one with no nickname, is listed last
 * in either direction (the API's rule).
 */
export const MEMBER_ORDERS = {
  asc: 'created_at:asc',
  active_desc: 'last_active_at:desc',
  active_asc: 'last_active_at:asc',
  nickname_asc: 'nickname:asc',
  nickname_desc: 'nickname:desc',
} as const;
export type MemberOrder = keyof typeof MEMBER_ORDERS;

/** The directory's URL. Dates are whole days (`YYYY-MM-DD`), read in UTC. */
export interface MemberSearch {
  q?: string;
  status?: MemberRow['status'][];
  role?: MemberRow['tier'][];
  plan?: MemberRow['plan'][];
  signup_path?: (typeof SIGNUP_PATHS)[number][];
  restriction?: (typeof RESTRICTIONS)[number][];
  gender?: (typeof GENDERS)[number][];
  intention?: (typeof INTENTIONS)[number][];
  verified?: 'true' | 'false';
  open_reports?: 'true' | 'false';
  deletion_pending?: 'true' | 'false';
  country?: string;
  city?: string;
  onboarding_step?: number;
  signed_up_from?: string;
  signed_up_to?: string;
  last_active_from?: string;
  last_active_to?: string;
  /** One of `MEMBER_ORDERS`; newest sign-ups first when absent. */
  order?: MemberOrder;
  limit?: PageSize;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COUNTRY = /^[A-Z]{2}$/;
const TEXT_MAX = 254;

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** `a,b` or `['a','b']` from the URL, each one of `allowed`, each once, in `allowed`'s order. */
const pick = <V extends string>(value: unknown, allowed: readonly V[]): V[] | undefined => {
  const parts = Array.isArray(value)
    ? value.map(String)
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const chosen = allowed.filter((option) => parts.map((part) => part.trim()).includes(option));
  return chosen.length > 0 ? chosen : undefined;
};

/** The URL's search, with anything the API would refuse left out. */
export const memberSearch = (raw: Record<string, unknown>): MemberSearch => {
  const search: MemberSearch = {};
  const q = text(raw.q);
  // A contact identifier is never read from the URL either (isContactIdentifier).
  if (q && [...q].length <= TEXT_MAX && !isContactIdentifier(q)) search.q = q;
  for (const key of Object.keys(MULTI_FILTERS) as MultiFilter[]) {
    const chosen = pick(raw[key], MULTI_FILTERS[key] as readonly string[]);
    if (chosen) (search as Record<string, unknown>)[key] = chosen;
  }
  for (const key of YES_NO_FILTERS) {
    const value = raw[key];
    if (value === 'true' || value === 'false' || value === true || value === false) {
      search[key] = String(value) as 'true' | 'false';
    }
  }
  const country = text(raw.country)?.toUpperCase();
  if (country && COUNTRY.test(country)) search.country = country;
  const city = text(raw.city);
  if (city && [...city].length <= 120) search.city = city;
  const step = Number(raw.onboarding_step);
  if (Number.isInteger(step) && step >= 1 && step <= 10) search.onboarding_step = step;
  for (const key of DATE_FILTERS) {
    const day = text(raw[key]);
    if (day && DAY.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`))) search[key] = day;
  }
  if (typeof raw.order === 'string' && Object.hasOwn(MEMBER_ORDERS, raw.order)) {
    search.order = raw.order as MemberOrder;
  }
  const limit = Number(raw.limit);
  const size = PAGE_SIZES.find((option) => option === limit);
  if (size && size !== DEFAULT_PAGE_SIZE) search.limit = size;
  return search;
};

/** The API's query for a search and a page: lists as `a,b`, days as UTC instants. */
export const directoryQuery = (search: MemberSearch, cursor?: string) => {
  const query: Record<string, string | number> = {
    limit: search.limit ?? DEFAULT_PAGE_SIZE,
    sort: search.order ? MEMBER_ORDERS[search.order] : 'created_at:desc',
  };
  if (search.q) query.q = search.q;
  for (const key of Object.keys(MULTI_FILTERS) as MultiFilter[]) {
    const values = search[key];
    if (values && values.length > 0) query[key] = values.join(',');
  }
  for (const key of YES_NO_FILTERS) {
    const value = search[key];
    if (value) query[key] = value;
  }
  if (search.country) query.country = search.country;
  if (search.city) query.city = search.city;
  if (search.onboarding_step !== undefined) query.onboarding_step = search.onboarding_step;
  if (search.signed_up_from) query.signed_up_from = `${search.signed_up_from}T00:00:00Z`;
  if (search.signed_up_to) query.signed_up_to = `${search.signed_up_to}T23:59:59.999Z`;
  if (search.last_active_from) query.last_active_from = `${search.last_active_from}T00:00:00Z`;
  if (search.last_active_to) query.last_active_to = `${search.last_active_to}T23:59:59.999Z`;
  if (cursor) query.cursor = cursor;
  return query;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID = /^[0-9a-f]{8}$/i;
/**
 * A full email address's shape, checked in one pass with no regular expression (CodeQL: a regex
 * here backtracked polynomially on input like "!@!." followed by many "!."): one "@" with text on
 * both sides, no whitespace, and a dot inside the domain that is neither its first nor last
 * character. The API decides what an identifier is; this only keeps it out of the URL.
 */
export const isEmailShape = (value: string) => {
  if (value.length > 254 || /\s/.test(value)) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const domain = value.slice(at + 1);
  const dot = domain.indexOf('.');
  return dot > 0 && domain.lastIndexOf('.') < domain.length - 1;
};
const E164 = /^\+[1-9]\d{6,14}$/;
const LONG_NUMBER = /\d{9}/;
const LAST8 = /^[0-9a-f]{8}$/i;

/**
 * An exact identifier the API searches as one (a full id, the last 8 of one, a full email or an
 * E.164 phone), so the box searches it however short. Anything else is a nickname prefix of at
 * least two characters. A partial email or phone searches nothing (rule 4): the API decides.
 */
export const isExactIdentifier = (value: string) => {
  const trimmed = value.trim();
  return (
    UUID.test(trimmed) ||
    SHORT_ID.test(trimmed) ||
    isEmailShape(trimmed) ||
    E164.test(trimmed.replace(/[\s-]/g, ''))
  );
};

/**
 * A full email or E.164 phone: searched like any identifier, but never written to the URL, so it
 * does not land in browser history or a shared link (review of #663). Ids and nicknames may.
 */
export const isContactIdentifier = (value: string) => {
  const trimmed = value.trim();
  // Fails closed (review of PR 663): anything with an "@" or a leading "+", nine digits in a row
  // anywhere (a number without its "+", even after a word; no nickname holds five digits in a row), or a full email or E.164
  // phone, stays out of the URL, even when it is not quite one of them. The API's
  // `isContactShaped` is the same rule (GAP-MOD05-18).
  // A member id, whole or its last 8, first: one of digits and dashes is never a phone.
  if (UUID.test(trimmed) || LAST8.test(trimmed)) return false;
  return (
    trimmed.includes('@') ||
    trimmed.startsWith('+') ||
    LONG_NUMBER.test(trimmed.replace(/[\s\-.()[\]]/g, '')) ||
    isEmailShape(trimmed) ||
    E164.test(trimmed.replace(/[\s-]/g, ''))
  );
};

/**
 * The API request for a search and a page (GAP-MOD05-18): a contact search goes in the body of
 * `POST /admin/v1/members/search`, the filters and page in its query string; anything else is
 * `GET /admin/v1/members`. A full email or phone is never in a request URL.
 */
export const directoryRequest = (
  search: MemberSearch,
  cursor?: string,
):
  | { method: 'POST'; query: Record<string, string | number>; body: { q: string } }
  | { method: 'GET'; query: Record<string, string | number> } => {
  const { q, ...rest } = search;
  if (q && isContactIdentifier(q))
    return { method: 'POST', query: directoryQuery(rest, cursor), body: { q: q.trim() } };
  return { method: 'GET', query: directoryQuery(search, cursor) };
};

/** Removes one filter from the search. */
export const withoutFilter = (search: MemberSearch, key: keyof MemberSearch): MemberSearch => {
  const next = { ...search };
  delete next[key];
  return next;
};

/** Only the paging and sort of a search: what "Clear all" keeps. */
export const pagingOnly = ({ order, limit }: MemberSearch): MemberSearch => ({
  ...(order ? { order } : {}),
  ...(limit ? { limit } : {}),
});

/** The keys of the filters that are set, for the chips (search and paging excluded). */
export const activeFilters = (search: MemberSearch): (keyof MemberSearch)[] =>
  (Object.keys(search) as (keyof MemberSearch)[]).filter(
    (key) => key !== 'q' && key !== 'order' && key !== 'limit' && search[key] !== undefined,
  );

/** The last 8 characters of an id: the short form the A09 column and the search use. */
export const lastEight = (id: string) => id.slice(-8);

/** "Blur photos" is the admin's own choice in this browser; no table stores it (A09). */
export const BLUR_PHOTOS_KEY = 'admin.members.blur_photos';

/** The tier ring for a row: Gold or Premium by plan, else Black Badge once verified, else Basic. */
export const tierOf = (row: Pick<MemberRow, 'plan' | 'verified'>): Tier =>
  row.plan === 'gold'
    ? 'gold'
    : row.plan === 'premium'
      ? 'premium'
      : row.verified
        ? 'black-badge'
        : 'basic';

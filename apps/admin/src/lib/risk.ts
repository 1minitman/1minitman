import {
  type BLOCK_SURFACES,
  type IDENTITY_LINK_REVIEWS,
  type IDENTITY_LINK_TYPES,
  type AdminIdentityLinkSchema,
  type AdminRiskBlocksSchema,
  type AdminRiskCrossBorderSchema,
  type AdminRiskDeviceSchema,
  type AdminRiskIpSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { Holds } from '../shell/access';
import { LIMITS } from './rbac';

// A17's risk tabs (MOD-09-ADM-03 part c, P-0795; coordinator, 22 Dec 2026): cross-border and
// block counts and a member's related accounts need `cases.read` (scoped: the API counts only the
// admin's countries); device and IP reputation need `network.read` held globally (403 otherwise,
// GAP-MOD09-71). The page opens for either, and each tab for its own. The URL keeps the tab, the
// window, the country and the member; never an IP address, so the device and IP filters stay in
// the page (Q5).

export type CrossBorder = z.infer<typeof AdminRiskCrossBorderSchema>;
export type RiskBlocks = z.infer<typeof AdminRiskBlocksSchema>;
export type IdentityLink = z.infer<typeof AdminIdentityLinkSchema>;
export type RiskDevice = z.infer<typeof AdminRiskDeviceSchema>;
export type RiskIp = z.infer<typeof AdminRiskIpSchema>;
export type BlockSurface = (typeof BLOCK_SURFACES)[number];
export type LinkType = (typeof IDENTITY_LINK_TYPES)[number];
export type LinkReview = (typeof IDENTITY_LINK_REVIEWS)[number];
export type MemberRef = CrossBorder['new_gold_abroad'][number]['member'];

export const RISK_TABS = ['cross_border', 'blocks', 'links', 'devices', 'ips'] as const;
export type RiskTab = (typeof RISK_TABS)[number];

export const RISK_TAB_PERMISSION: Record<RiskTab, string> = {
  cross_border: 'cases.read',
  blocks: 'cases.read',
  links: 'cases.read',
  devices: 'network.read',
  ips: 'network.read',
};

/** The tabs this admin may open, in order. */
export const riskTabsFor = (holds: Holds): RiskTab[] =>
  RISK_TABS.filter((tab) => holds(RISK_TAB_PERMISSION[tab]));

export const DAYS_DEFAULT = 30;
export const DAYS_CHOICES = [7, 14, 30, 60, 90] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNTRY = /^[A-Z]{2}$/;

export interface RiskSearch {
  tab?: RiskTab;
  /** The window in days, 1 to 90; 30 is left out. */
  days?: number;
  country?: string;
  /** The member whose related accounts are shown. */
  user?: string;
}

/** The URL keeps only what is valid; the defaults are left out. */
export const riskSearch = (raw: Record<string, unknown>): RiskSearch => {
  const search: RiskSearch = {};
  if (RISK_TABS.includes(raw.tab as RiskTab)) search.tab = raw.tab as RiskTab;
  const days = Number(raw.days);
  if (Number.isInteger(days) && days >= 1 && days <= 90 && days !== DAYS_DEFAULT) {
    search.days = days;
  }
  if (typeof raw.country === 'string' && COUNTRY.test(raw.country)) search.country = raw.country;
  if (typeof raw.user === 'string' && UUID.test(raw.user)) search.user = raw.user.toLowerCase();
  return search;
};

/** The tab on screen: the one asked for when the admin may open it, else their first. */
export const currentTab = (search: RiskSearch, tabs: readonly RiskTab[]): RiskTab | undefined =>
  search.tab && tabs.includes(search.tab) ? search.tab : tabs[0];

/** The tab in the URL: the admin's first tab is left out, like any default. */
export const tabSearch = (search: RiskSearch, tab: RiskTab, tabs: readonly RiskTab[]) => {
  const next: RiskSearch = { ...search };
  if (tab === tabs[0]) delete next.tab;
  else next.tab = tab;
  return next;
};

/** The window query of the cross-border and block views. */
export const daysQuery = (search: RiskSearch) => ({
  days: search.days ?? DAYS_DEFAULT,
  ...(search.country ? { country: search.country } : {}),
});

// ---- Devices and IP addresses: filters kept in the page --------------------------------------

export type TriFilter = '' | 'true' | 'false';
export interface DeviceFilters {
  sort: 'risk_score:desc' | 'last_seen_at:desc';
  banned: TriFilter;
}
export interface IpFilters {
  sort: 'risk_score:desc' | 'updated_at:desc';
  is_vpn: TriFilter;
  is_hosting: TriFilter;
}
export const DEVICE_FILTERS: DeviceFilters = { sort: 'risk_score:desc', banned: '' };
export const IP_FILTERS: IpFilters = { sort: 'risk_score:desc', is_vpn: '', is_hosting: '' };
export const PAGE_SIZE = 50;

const tri = (key: string, value: TriFilter) => (value === '' ? {} : { [key]: value });

export const deviceQuery = (filters: DeviceFilters, cursor?: string) => ({
  limit: PAGE_SIZE,
  sort: filters.sort,
  ...tri('banned', filters.banned),
  ...(cursor ? { cursor } : {}),
});

export const ipQuery = (filters: IpFilters, cursor?: string) => ({
  limit: PAGE_SIZE,
  sort: filters.sort,
  ...tri('is_vpn', filters.is_vpn),
  ...tri('is_hosting', filters.is_hosting),
  ...(cursor ? { cursor } : {}),
});

export const linkQuery = (user: string, cursor?: string) => ({
  user_id: user,
  limit: PAGE_SIZE,
  ...(cursor ? { cursor } : {}),
});

// ---- Display ---------------------------------------------------------------------------------

const PERCENT = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 });
/** A 0-to-1 score or rate as a whole percentage. */
export const percent = (value: number) => PERCENT.format(value);

/** A device fingerprint's first 12 characters; the whole hash is copied. */
export const shortHash = (hash: string) => `${hash.slice(0, 12)}…`;

/** A day series for the chart: in day order, one category per day the API counted. */
export const daySeries = (rows: readonly { day: string; count: number }[]) => {
  const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return { categories: sorted.map((row) => row.day), values: sorted.map((row) => row.count) };
};

export interface CountryPair {
  sender: string | null;
  receiver: string | null;
  count: number;
}

/** Warned messages summed over the window by sender and receiver country, most first. */
export const warnedByPair = (rows: CrossBorder['warned_messages']): CountryPair[] => {
  const pairs = new Map<string, CountryPair>();
  for (const row of rows) {
    const key = `${row.sender_country ?? ''}>${row.receiver_country ?? ''}`;
    const pair = pairs.get(key);
    if (pair) pair.count += row.count;
    else {
      pairs.set(key, {
        sender: row.sender_country,
        receiver: row.receiver_country,
        count: row.count,
      });
    }
  }
  return [...pairs.values()].sort((a, b) => b.count - a.count);
};

// ---- Writes ----------------------------------------------------------------------------------

/** A link's `If-Match`: its review time, or `"unreviewed"` before the first review. */
export const linkEtag = (link: Pick<IdentityLink, 'reviewed_at'>) =>
  `"${link.reviewed_at ?? 'unreviewed'}"`;

export const BAN_REASON_MIN = 5;
export const BAN_REASON_MAX = 500;
/** A device ban's reason, kept with the ban: 5 to 500 characters. */
export const banReasonOk = (text: string) => {
  const length = text.trim().length;
  return length >= BAN_REASON_MIN && length <= BAN_REASON_MAX;
};

/** A device may be banned or unbanned while no request for it waits. */
export const deviceAction = (device: Pick<RiskDevice, 'banned_at' | 'pending_approval_id'>) =>
  device.pending_approval_id ? 'waiting' : device.banned_at ? 'unban' : 'ban';

/** An admin reason: 5 to 2,000 characters, as every audited write. */
export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

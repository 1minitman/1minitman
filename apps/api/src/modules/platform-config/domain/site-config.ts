// The website's config (MOD-02-API-03): what `GET /public/v1/config` returns and when a website
// form is paused. Pure rules over the stored `site_settings` values, the active maintenance
// windows and the languages table [SQL]; the reads are in infrastructure.
//
//   banner       at most one, incident > maintenance > offer > info; `offer` never while the
//                `offers.enabled` flag is off (plan §4.3 rule 14, [WEB W06], [OD-01])
//   maintenance  on when `site_settings.maintenance` is on or a maintenance window for `web` is
//                active (DEC-012 (a)); forms pause except `exempt_forms` (rule 13, OD-32)
//   locales      `site_settings.locales` composed with `languages` (TRX-024, DEC-011 (a))
//   help cache   remote config `site.help_cache_limit` (TRX-170)

/** A localised text as `site_settings` stores it: locale → text, `en` required [SQL]. */
export type LocalisedText = Record<string, string>;

export const BANNER_KINDS = ['incident', 'maintenance', 'offer', 'info'] as const;
export type BannerKind = (typeof BANNER_KINDS)[number];

/** The banner the website shows: the stored fields a visitor needs [WEB W06]. */
export interface SiteBanner {
  id: string;
  kind: BannerKind;
  message: LocalisedText;
  link_label: LocalisedText | null;
  link_target: string | null;
  dismissible: boolean;
  starts_at: string | null;
  ends_at: string | null;
}

export interface SiteMaintenance {
  enabled: boolean;
  message: LocalisedText | null;
  until: string | null;
  status_url: string | null;
  exempt_forms: string[];
}

export interface SiteLocale {
  code: string;
  native_name: string;
  enabled: boolean;
}

/** An active `maintenance_windows` row for `web` [SQL]: what the website needs of it. */
export interface WebMaintenanceWindow {
  endsAt: Date | null;
  statusPageUrl: string | null;
}

export interface LanguageRow {
  code: string;
  nativeName: string;
  isAppLocale: boolean;
  isActive: boolean;
  popularity: number;
}

/**
 * With no `until`, a paused form asks to be retried after the edge life of
 * `GET /public/v1/config` (60 s, TRX-021): the soonest the website itself can learn of a change.
 */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A localised text with an `en` entry, or null; non-text entries are dropped. */
export const localisedText = (value: unknown): LocalisedText | null => {
  if (!isRecord(value)) return null;
  const out: LocalisedText = {};
  for (const [locale, text] of Object.entries(value)) {
    if (typeof text === 'string' && text.trim() !== '') out[locale] = text;
  }
  return out.en === undefined ? null : out;
};

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/** An ISO time, or null when the value is missing or not a time. */
const time = (value: unknown): Date | null => {
  if (typeof value !== 'string') return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

const isBannerKind = (value: unknown): value is BannerKind =>
  typeof value === 'string' && (BANNER_KINDS as readonly string[]).includes(value);

/**
 * The stored banner when it may be shown now: enabled, inside `starts_at`–`ends_at`, with an
 * `id`, a known `kind` and an English message, and not an offer while offers are off.
 */
export const liveBanner = (stored: unknown, now: Date, offersOn: boolean): SiteBanner | null => {
  if (!isRecord(stored) || stored.enabled !== true) return null;
  const id = text(stored.id);
  const message = localisedText(stored.message);
  if (!id || !message || !isBannerKind(stored.kind)) return null;
  if (stored.kind === 'offer' && !offersOn) return null;
  const startsAt = time(stored.starts_at);
  const endsAt = time(stored.ends_at);
  if (startsAt && startsAt > now) return null;
  if (endsAt && endsAt <= now) return null;
  return {
    id,
    kind: stored.kind,
    message,
    link_label: localisedText(stored.link_label),
    link_target: text(stored.link_target),
    // An incident cannot be dismissed [WEB W06]; otherwise the stored value, default true.
    dismissible: stored.kind === 'incident' ? false : stored.dismissible !== false,
    starts_at: startsAt?.toISOString() ?? null,
    ends_at: endsAt?.toISOString() ?? null,
  };
};

const RANK: Record<BannerKind, number> = { incident: 4, maintenance: 3, offer: 2, info: 1 };

/**
 * At most one banner (rule 14). Maintenance is itself a banner on the website, drawn from
 * `maintenance` [WEB W06]: while it is on, a stored banner is returned only if it ranks at least
 * as high (an incident, or a maintenance banner carrying its own text).
 */
export const pickBanner = (
  banner: SiteBanner | null,
  maintenanceOn: boolean,
): SiteBanner | null => {
  if (!banner) return null;
  if (maintenanceOn && RANK[banner.kind] < RANK.maintenance) return null;
  return banner;
};

/** The latest end of the active windows; null when any is open-ended or there is none. */
const latestEnd = (windows: readonly WebMaintenanceWindow[]): Date | null => {
  if (windows.length === 0 || windows.some((window) => window.endsAt === null)) return null;
  return new Date(Math.max(...windows.map((window) => window.endsAt!.getTime())));
};

/**
 * The website's maintenance state (DEC-012 (a)): on when its own switch is on or a window for
 * `web` is active. Its own fields win; a window fills `until` and `status_url` when they are
 * empty. `exempt_forms` always comes from the setting (OD-32).
 */
export const siteMaintenance = (
  stored: unknown,
  windows: readonly WebMaintenanceWindow[],
): SiteMaintenance => {
  const setting = isRecord(stored) ? stored : {};
  const ownOn = setting.enabled === true;
  const enabled = ownOn || windows.length > 0;
  const exempt = Array.isArray(setting.exempt_forms)
    ? setting.exempt_forms.filter((form): form is string => typeof form === 'string')
    : [];
  if (!enabled) {
    return { enabled, message: null, until: null, status_url: null, exempt_forms: exempt };
  }
  const ownUntil = ownOn ? time(setting.until) : null;
  const windowUntil = latestEnd(windows);
  return {
    enabled,
    message: ownOn ? localisedText(setting.message) : null,
    until: (ownUntil ?? windowUntil)?.toISOString() ?? null,
    status_url:
      (ownOn ? text(setting.status_url) : null) ??
      windows.find((window) => window.statusPageUrl)?.statusPageUrl ??
      null,
    exempt_forms: exempt,
  };
};

/** Seconds until `until`, rounded up, or the default when there is no future `until`. */
export const retryAfterSeconds = (until: string | null, now: Date): number => {
  const at = time(until);
  if (!at || at <= now) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.ceil((at.getTime() - now.getTime()) / 1000);
};

/** Whether a website form takes submissions now (rule 13). */
export const formOpen = (maintenance: SiteMaintenance, form: string): boolean =>
  !maintenance.enabled || maintenance.exempt_forms.includes(form);

/**
 * The website's languages (TRX-024, DEC-011 (a)): every app locale and every code the setting
 * lists, if the language is active, with `enabled` when the setting lists it. Listed codes come
 * first in the setting's order, then the rest by popularity.
 */
export const siteLocales = (stored: unknown, languages: readonly LanguageRow[]): SiteLocale[] => {
  const listed = Array.isArray(stored)
    ? stored.filter((code): code is string => typeof code === 'string')
    : [];
  const order = (code: string) => {
    const at = listed.indexOf(code);
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  return languages
    .filter(
      (language) => language.isActive && (language.isAppLocale || listed.includes(language.code)),
    )
    .sort((a, b) => order(a.code) - order(b.code) || b.popularity - a.popularity)
    .map((language) => ({
      code: language.code,
      native_name: language.nativeName,
      enabled: listed.includes(language.code),
    }));
};

/** The public mailboxes (`site_settings.contacts`, TRX-035): name → address, text only. */
export const siteContacts = (stored: unknown): Record<string, string> => {
  if (!isRecord(stored)) return {};
  return Object.fromEntries(
    Object.entries(stored).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
};

export const STORE_STATUSES = ['live', 'coming_soon', 'unavailable'] as const;
export type StoreStatus = (typeof STORE_STATUSES)[number];

/** App availability for the website's store buttons (`site_settings.app`, [WEB W07]). */
export interface SiteApp {
  ios: {
    status: StoreStatus;
    url: string | null;
    app_store_id: string | null;
    provider_token: string | null;
  };
  android: { status: StoreStatus; url: string | null; package_name: string | null };
  countries_available: string[];
  min_os: { ios: string | null; android: string | null };
  cta_label: LocalisedText | null;
  badge_assets: Record<string, unknown>;
  qr_target: string | null;
}

/** A store's status; anything unknown reads as `unavailable`, so no dead store link is shown. */
const storeStatus = (value: unknown): StoreStatus =>
  typeof value === 'string' && (STORE_STATUSES as readonly string[]).includes(value)
    ? (value as StoreStatus)
    : 'unavailable';

/** The known fields of `site_settings.app`; unknown fields are not passed on. */
export const siteApp = (stored: unknown): SiteApp => {
  const app = isRecord(stored) ? stored : {};
  const ios = isRecord(app.ios) ? app.ios : {};
  const android = isRecord(app.android) ? app.android : {};
  const minOs = isRecord(app.min_os) ? app.min_os : {};
  return {
    ios: {
      status: storeStatus(ios.status),
      url: text(ios.url),
      app_store_id: text(ios.app_store_id),
      provider_token: text(ios.provider_token),
    },
    android: {
      status: storeStatus(android.status),
      url: text(android.url),
      package_name: text(android.package_name),
    },
    countries_available: Array.isArray(app.countries_available)
      ? app.countries_available.filter((code): code is string => typeof code === 'string')
      : [],
    min_os: { ios: text(minOs.ios), android: text(minOs.android) },
    cta_label: localisedText(app.cta_label),
    badge_assets: isRecord(app.badge_assets) ? app.badge_assets : {},
    qr_target: text(app.qr_target),
  };
};

/**
 * `site.help_cache_limit` (TRX-170): how many help articles the website keeps offline. A whole
 * number of at least 1, else null (not set, or a stored value of the wrong shape): the website
 * then keeps its own default.
 */
export const helpCacheLimit = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;

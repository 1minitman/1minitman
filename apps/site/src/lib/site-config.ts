// The website's config in the browser (MOD-02-WEB-02, W06): `GET /public/v1/config` read on each
// page, the last good answer kept in localStorage, and the rules that turn it into one banner, a
// paused form and the help-article limit. Pure functions: the DOM and the network are in
// src/scripts/site-config-client.ts.
//
// Why the browser and not the build: the pages are static, and a banner must appear and go on
// schedule without a rebuild [WEB W06]; the API edge-caches the answer for 60 s (TRX-021).
import type { PublicSiteConfigBody } from '@1minitman/contracts';

export type SiteConfig = Pick<
  PublicSiteConfigBody,
  'banner' | 'maintenance' | 'help_cache_limit' | 'locales'
>;
export type SiteLocale = SiteConfig['locales'][number];
type StoredBanner = NonNullable<SiteConfig['banner']>;
type LocalisedText = Record<string, string>;

/** localStorage: the last config read, so a failed fetch still shows the last known state. */
export const CONFIG_KEY = 'mm-site-config';
/** sessionStorage: the ids of the banners dismissed in this visit [WEB W06]. */
export const DISMISSED_KEY = 'mm-banner-dismissed';
/** Until a config has been read: the coordinator default (GAP-MOD00-56 (h)). */
export const DEFAULT_HELP_LIMIT = 50;
/**
 * The smallest limit the site takes. No upper bound here: the API holds the key's bounds
 * (TRX-170), and its maximum is a placeholder the owner may raise (GAP-MOD02-60), so a copy here
 * would silently ignore a raise.
 */
const HELP_LIMIT_MIN = 1;
const KINDS = ['incident', 'maintenance', 'offer', 'info'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is LocalisedText =>
  isRecord(value) &&
  typeof value.en === 'string' &&
  Object.values(value).every((text) => typeof text === 'string');
const isTime = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));

function readBanner(value: unknown): StoredBanner | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { id, kind, message, link_label, link_target, dismissible, starts_at, ends_at } = value;
  if (typeof id !== 'string' || !(KINDS as readonly unknown[]).includes(kind)) return undefined;
  if (!isText(message) || !(link_label === null || isText(link_label))) return undefined;
  if (!(link_target === null || typeof link_target === 'string')) return undefined;
  if (typeof dismissible !== 'boolean' || !isTime(starts_at) || !isTime(ends_at)) return undefined;
  return {
    id,
    kind: kind as StoredBanner['kind'],
    message,
    link_label,
    link_target,
    dismissible,
    starts_at,
    ends_at,
  };
}

/**
 * The parts of an answer the website uses, or null when it is not a config. Checked by hand, not
 * with the contract's schema, so the page does not carry a validation library.
 */
export function readConfig(value: unknown): SiteConfig | null {
  if (!isRecord(value) || !isRecord(value.maintenance)) return null;
  const banner = readBanner(value.banner);
  const { enabled, message, until, status_url, exempt_forms } = value.maintenance;
  if (banner === undefined || typeof enabled !== 'boolean') return null;
  if (!(message === null || isText(message)) || !isTime(until)) return null;
  if (!(status_url === null || typeof status_url === 'string')) return null;
  if (!Array.isArray(exempt_forms) || !exempt_forms.every((form) => typeof form === 'string')) {
    return null;
  }
  const limit = value.help_cache_limit;
  // W04: entries that are not a language are dropped, so one bad entry hides nothing else.
  const locales = (Array.isArray(value.locales) ? value.locales : []).filter(
    (entry): entry is SiteLocale =>
      isRecord(entry) &&
      typeof entry.code === 'string' &&
      typeof entry.native_name === 'string' &&
      typeof entry.enabled === 'boolean',
  );
  return {
    banner,
    maintenance: { enabled, message, until, status_url, exempt_forms },
    help_cache_limit: typeof limit === 'number' ? limit : null,
    locales: locales.map(({ code, native_name, enabled }) => ({ code, native_name, enabled })),
  };
}

/** The config kept from the last good read, or null. Storage may be missing or may throw. */
export function savedConfig(storage: Storage | undefined): SiteConfig | null {
  try {
    const text = storage?.getItem(CONFIG_KEY);
    return text ? readConfig(JSON.parse(text)) : null;
  } catch {
    return null;
  }
}

/**
 * Reads the config, keeps a good answer for next time, and falls back to the kept one when the
 * network or the API fails. Null when there is neither: the site then shows no banner.
 */
export async function loadConfig(
  fetchConfig: () => Promise<unknown>,
  storage: Storage | undefined,
): Promise<SiteConfig | null> {
  try {
    const fresh = readConfig(await fetchConfig());
    if (fresh) {
      try {
        storage?.setItem(CONFIG_KEY, JSON.stringify(fresh));
      } catch {
        // Used for this page only.
      }
      return fresh;
    }
  } catch {
    // Offline, blocked or failing: the kept copy below.
  }
  return savedConfig(storage);
}

/** The text for `locale`, else English (`en` is always present in a stored text [SQL]). */
export const localText = (text: LocalisedText | null, locale: string): string | null =>
  text ? (text[locale] ?? text.en ?? null) : null;

/** A link the banner may carry: a path on this site or an https address; never a script. */
export function safeLink(target: string | null): string | null {
  if (!target) return null;
  if (target.startsWith('/') && !target.startsWith('//')) return target;
  try {
    return new URL(target).protocol === 'https:' ? target : null;
  } catch {
    return null;
  }
}

/**
 * A time as the W06 board shows it, Lagos time (WAT has no DST): the catalogue's
 * `site.banner.until_time` ("{time} WAT (UTC+1), {day}") filled with the time and the day as `Intl`
 * writes them for `formatLocale`, the page locale's entry in the `packages/i18n` formatting map
 * (1MM-STD-17 §6: pcm → en-NG). P-1175, P-1081 S-7: no hand-built text, no locale picked here.
 */
export function formatUntil(iso: string, formatLocale: string, pattern: string): string {
  const at = new Date(iso);
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(formatLocale, { timeZone: 'Africa/Lagos', ...options }).format(at);
  const time = part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = part({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  return pattern.replace('{time}', time).replace('{day}', day);
}

/** The copy the banner and the pause use, from the website's catalogue. */
export interface Copy {
  offline: string;
  /** Contains `{time}`. */
  pausedUntil: string;
  /** `site.banner.until_time`: contains `{time}` and `{day}`. */
  untilTime: string;
  /** The `Intl` locale for the page locale, from `formattingLocale` in `packages/i18n`. */
  formatLocale: string;
  paused: string;
  status: string;
}

export interface BannerView {
  /** Dismissals are kept per id. */
  id: string;
  kind: StoredBanner['kind'] | 'offline';
  role: 'alert' | 'status';
  message: string;
  linkLabel: string | null;
  linkTarget: string | null;
  dismissible: boolean;
}

/** The reason a form is paused: the stored message, else the catalogue's line [WEB W06]. */
export function pausedLine(config: SiteConfig, copy: Copy): string {
  const { until } = config.maintenance;
  return until
    ? copy.pausedUntil.replace('{time}', formatUntil(until, copy.formatLocale, copy.untilTime))
    : copy.paused;
}

const live = (banner: StoredBanner | null, now: Date): StoredBanner | null => {
  if (!banner) return null;
  if (banner.starts_at && Date.parse(banner.starts_at) > now.getTime()) return null;
  if (banner.ends_at && Date.parse(banner.ends_at) <= now.getTime()) return null;
  return banner;
};

const fromStored = (banner: StoredBanner, locale: string): BannerView => ({
  id: banner.id,
  kind: banner.kind,
  role: banner.kind === 'incident' ? 'alert' : 'status',
  message: localText(banner.message, locale) ?? '',
  linkLabel: localText(banner.link_label, locale),
  linkTarget: safeLink(banner.link_target),
  dismissible: banner.kind !== 'incident' && banner.dismissible,
});

/**
 * The one banner to show [WEB W06]: incident > offline > maintenance > offer > info
 * (GAP-MOD02-61 (a) places the offline line). The stored banner's schedule is checked again
 * here, so a kept config never shows a banner past its end. Dismissed ids are left out.
 */
export function bannerToShow(input: {
  config: SiteConfig | null;
  now: Date;
  online: boolean;
  locale: string;
  dismissed: readonly string[];
  copy: Copy;
}): BannerView | null {
  const { config, now, online, locale, dismissed, copy } = input;
  const stored = live(config?.banner ?? null, now);
  const candidates: BannerView[] = [];
  if (stored?.kind === 'incident') candidates.push(fromStored(stored, locale));
  if (!online) {
    candidates.push({
      id: 'offline',
      kind: 'offline',
      role: 'status',
      message: copy.offline,
      linkLabel: null,
      linkTarget: null,
      dismissible: true,
    });
  }
  if (config?.maintenance.enabled) {
    if (stored?.kind === 'maintenance') candidates.push(fromStored(stored, locale));
    else {
      const { message, until, status_url } = config.maintenance;
      const link = safeLink(status_url);
      candidates.push({
        // A new message or end time is a new banner, so an earlier dismissal does not hide it.
        id: `maintenance:${until ?? ''}:${message?.en ?? ''}`,
        kind: 'maintenance',
        role: 'status',
        message: localText(message, locale) ?? pausedLine(config, copy),
        linkLabel: link ? copy.status : null,
        linkTarget: link,
        dismissible: true,
      });
    }
  } else if (stored && stored.kind !== 'incident') {
    candidates.push(fromStored(stored, locale));
  }
  return candidates.find((view) => !(view.dismissible && dismissed.includes(view.id))) ?? null;
}

/** Null when `form` may be sent; else the reason it is paused (the safety report never is). */
export function formPause(config: SiteConfig | null, form: string, copy: Copy): string | null {
  if (!config?.maintenance.enabled || config.maintenance.exempt_forms.includes(form)) return null;
  return pausedLine(config, copy);
}

/** The ids dismissed in this visit. */
export function dismissedIds(storage: Storage | undefined): string[] {
  try {
    const list: unknown = JSON.parse(storage?.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Keeps a dismissal for the rest of the visit; storage that fails hides it for this page only. */
export function dismiss(storage: Storage | undefined, id: string): void {
  const ids = dismissedIds(storage);
  if (ids.includes(id)) return;
  try {
    storage?.setItem(DISMISSED_KEY, JSON.stringify([...ids, id]));
  } catch {
    // This page only.
  }
}

/** The help-article limit for the service worker: the config's when a whole number ≥ 1, else 50. */
export function helpLimit(config: SiteConfig | null): number {
  const limit = config?.help_cache_limit;
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= HELP_LIMIT_MIN
    ? limit
    : DEFAULT_HELP_LIMIT;
}

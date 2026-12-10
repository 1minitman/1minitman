import type { FlagReader, RemoteConfigReader } from './platform-config';
import type { SiteConfigSource } from '../domain/ports';
import {
  formOpen,
  helpCacheLimit,
  liveBanner,
  pickBanner,
  retryAfterSeconds,
  siteApp,
  siteContacts,
  siteLocales,
  siteMaintenance,
  type SiteApp,
  type SiteBanner,
  type SiteLocale,
  type SiteMaintenance,
} from '../domain/site-config';

/** The body of `GET /public/v1/config` (TRX-021, TRX-024, TRX-170). */
export interface PublicSiteConfig {
  banner: SiteBanner | null;
  maintenance: SiteMaintenance;
  app: SiteApp;
  locales: SiteLocale[];
  contacts: Record<string, string>;
  help_cache_limit: number | null;
}

/** Whether a website form takes a submission now, and when to retry if not (rule 13). */
export type FormGate = { open: true } | { open: false; retryAfterSeconds: number };

export interface SiteConfig {
  read(now?: Date): Promise<PublicSiteConfig>;
  formGate(form: string, now?: Date): Promise<FormGate>;
}

/** The flag that lets an `offer` banner through ([OD-01]; off at launch). */
export const OFFERS_FLAG = 'offers.enabled';

const KEYS = ['banner', 'maintenance', 'app', 'locales', 'contacts'] as const;

/**
 * The website's config (MOD-02-API-03). Read on each call: the response is edge-cached for 60 s
 * (TRX-021), so the database sees about one read a minute per edge location, and a form check
 * reads two small rows.
 */
export const createSiteConfig = (deps: {
  source: SiteConfigSource;
  flags: FlagReader;
  remoteConfig: Pick<RemoteConfigReader, 'get'>;
}): SiteConfig => {
  const { source, flags, remoteConfig } = deps;

  const maintenanceAt = async (now: Date): Promise<SiteMaintenance> => {
    const [settings, windows] = await Promise.all([
      source.loadSiteSettings(['maintenance']),
      source.loadActiveWebMaintenance(now),
    ]);
    return siteMaintenance(settings.get('maintenance'), windows);
  };

  return {
    async read(now = new Date()) {
      const [settings, windows, languages, offersOn, helpCache] = await Promise.all([
        source.loadSiteSettings(KEYS),
        source.loadActiveWebMaintenance(now),
        source.loadLanguages(),
        flags.isOn(OFFERS_FLAG, { platform: 'web' }),
        remoteConfig.get('site.help_cache_limit'),
      ]);
      const maintenance = siteMaintenance(settings.get('maintenance'), windows);
      return {
        banner: pickBanner(liveBanner(settings.get('banner'), now, offersOn), maintenance.enabled),
        maintenance,
        app: siteApp(settings.get('app')),
        locales: siteLocales(settings.get('locales'), languages),
        contacts: siteContacts(settings.get('contacts')),
        help_cache_limit: helpCacheLimit(helpCache),
      };
    },
    async formGate(form, now = new Date()) {
      const maintenance = await maintenanceAt(now);
      return formOpen(maintenance, form)
        ? { open: true }
        : { open: false, retryAfterSeconds: retryAfterSeconds(maintenance.until, now) };
    },
  };
};

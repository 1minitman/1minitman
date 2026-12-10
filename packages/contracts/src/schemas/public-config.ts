import { z } from 'zod';

// `GET /public/v1/config` (MOD-02-API-03; TRX-021, TRX-024, TRX-170): the website's banner,
// maintenance state, app availability, languages, public mailboxes and help cache size.
// Edge-cached for 60 s.

/** Locale → text as `site_settings` stores it; `en` is always present [SQL]. */
export const LocalisedTextSchema = z
  .record(z.string(), z.string())
  .meta({ id: 'LocalisedText', description: 'Locale code → text; `en` is always present.' });

export const SiteBannerSchema = z
  .object({
    id: z.string().meta({ description: 'Changes when the message changes, so dismissals reset.' }),
    kind: z.enum(['incident', 'maintenance', 'offer', 'info']),
    message: LocalisedTextSchema,
    link_label: LocalisedTextSchema.nullable(),
    link_target: z.string().nullable(),
    dismissible: z.boolean().meta({ description: 'Always false for an incident.' }),
    starts_at: z.iso.datetime().nullable(),
    ends_at: z.iso.datetime().nullable(),
  })
  .meta({ id: 'SiteBanner' });

export const SiteMaintenanceSchema = z
  .object({
    enabled: z.boolean().meta({
      description:
        'On when the website setting is on or a maintenance window for `web` is active (DEC-012).',
    }),
    message: LocalisedTextSchema.nullable(),
    until: z.iso.datetime().nullable(),
    status_url: z.string().nullable(),
    exempt_forms: z
      .array(z.string())
      .meta({ description: 'Forms that stay open during maintenance (the safety report).' }),
  })
  .meta({ id: 'SiteMaintenance' });

const StoreStatusSchema = z.enum(['live', 'coming_soon', 'unavailable']);

export const SiteAppSchema = z
  .object({
    ios: z.object({
      status: StoreStatusSchema,
      url: z.string().nullable(),
      app_store_id: z.string().nullable(),
      provider_token: z.string().nullable(),
    }),
    android: z.object({
      status: StoreStatusSchema,
      url: z.string().nullable(),
      package_name: z.string().nullable(),
    }),
    countries_available: z.array(z.string()),
    min_os: z.object({ ios: z.string().nullable(), android: z.string().nullable() }),
    cta_label: LocalisedTextSchema.nullable(),
    badge_assets: z.record(z.string(), z.unknown()),
    qr_target: z.string().nullable(),
  })
  .meta({ id: 'SiteApp' });

export const SiteLocaleSchema = z
  .object({
    code: z.string(),
    native_name: z.string(),
    enabled: z.boolean().meta({ description: 'Offered on the website (DEC-011).' }),
  })
  .meta({ id: 'SiteLocale' });

export const PublicSiteConfigSchema = z
  .object({
    banner: SiteBannerSchema.nullable().meta({
      description: 'At most one, by priority incident > maintenance > offer > info.',
    }),
    maintenance: SiteMaintenanceSchema,
    app: SiteAppSchema,
    locales: z.array(SiteLocaleSchema),
    contacts: z.record(z.string(), z.string()),
    help_cache_limit: z
      .int()
      .positive()
      .nullable()
      .meta({
        description:
          'How many help articles the website keeps for offline reading, oldest out first ' +
          '(remote config `site.help_cache_limit`, TRX-170). Null when the key is not set.',
      }),
  })
  .meta({ id: 'PublicSiteConfig' });
export type PublicSiteConfigBody = z.infer<typeof PublicSiteConfigSchema>;

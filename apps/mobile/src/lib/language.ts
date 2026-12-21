import type { ConfigBootstrap } from '@1minitman/contracts';
import { isLocale, type Locale } from '@1minitman/i18n';
import { getLocales } from 'expo-localization';
import { outbox as appOutbox, type Outbox } from './outbox';
import { settingsCalls } from './settings';
import { useNetworkStore } from './network';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';

/**
 * OB2, the app language (MOD-02-MOB-03, P-0733, TRX-511). The languages offered are config's
 * `locales` (the server applies DEC-011: `is_app_locale` and flag `locale.<code>`, English always
 * on). A choice applies at once on the device; signed in, it also becomes `users.locale` through
 * `PUT /v1/me/settings` (via the outbox, so it is sent once, offline too).
 *
 * The suggested language comes from the **device region** (expo-localization), mapped through
 * config's `countries` to that country's default language. It is not the SIM or store country the
 * plan names (GAP-MOD02-149). The region is read on the device to pick the suggested row and is
 * never sent, logged or kept (coordinator, 20 Dec 2026).
 */

export const LOCALE_KIND = 'settings_locale';

/** The device's region code (e.g. "NG"), or null. Read on demand, never stored. */
export const deviceRegion = (): string | null => {
  try {
    return getLocales()[0]?.regionCode ?? null;
  } catch {
    return null;
  }
};

/** The language to suggest for a region: that country's default, when it is offered; else null. */
export const suggestedLocale = (
  config: Pick<ConfigBootstrap, 'locales' | 'countries'> | null,
  region: string | null,
): Locale | null => {
  if (!config || !region) return null;
  const country = config.countries.find((c) => c.iso2.toUpperCase() === region.toUpperCase());
  const locale = country?.default_locale;
  return locale && config.locales.some((offered) => offered.code === locale) ? locale : null;
};

/** The languages to list: config's, or English alone before the first config. */
export const offeredLocales = (config: Pick<ConfigBootstrap, 'locales'> | null) =>
  config && config.locales.length > 0
    ? config.locales
    : [{ code: 'en' as const, native_name: 'English' }];

/**
 * Applies a language now and, for a signed-in member, queues it for `users.locale`. Returns
 * whether anything changed.
 */
export const chooseLocale = (locale: string, box: Outbox = appOutbox): boolean => {
  if (!isLocale(locale)) return false;
  if (usePreferencesStore.getState().locale === locale) return false;
  usePreferencesStore.getState().setLocale(locale);
  if (useSessionStore.getState().member && box.enqueue(LOCALE_KIND, { locale }) !== null) {
    if (useNetworkStore.getState().online !== false) void box.flush().catch(() => undefined);
  }
  return true;
};

/** The outbox sender for the language, registered by the app's providers. */
export const registerLocaleSender = (box: Outbox = appOutbox) =>
  box.registerSender(LOCALE_KIND, {
    send: async (item) => {
      await settingsCalls.update({ locale: item.payload.locale as Locale });
    },
  });

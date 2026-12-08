import { DEFAULT_LOCALE, LOCALES, type Locale } from '@1minitman/i18n';
import { z } from 'zod';
import { create } from 'zustand';
import { defineKey, kv, type Kv } from '@/lib/storage/kv';

/**
 * Member settings mirrored on the device for first paint (1MM-STD-12 section 3.1). The server's
 * `user_settings` is the source of truth; the settings module writes here when it loads or
 * changes them. Defaults match the schema's defaults: haptics are on, the language is English.
 *
 * `locale` is the language every label is shown in. After sign-in the server's `users.locale`
 * wins on every device (Technical Reference, locale rules); the modules that own sign-in and
 * the language choice (OB2) call `setLocale`. A value saved before `locale` existed, or a
 * language this build does not carry, reads as English.
 */
const PreferencesSchema = z.object({
  hapticsEnabled: z.boolean(),
  locale: z.enum(LOCALES).catch(DEFAULT_LOCALE).default(DEFAULT_LOCALE),
});
export type Preferences = z.infer<typeof PreferencesSchema>;

const DEFAULTS: Preferences = { hapticsEnabled: true, locale: DEFAULT_LOCALE };

export const PREFERENCES_KEY = defineKey('preferences.v1', PreferencesSchema, DEFAULTS);

interface PreferencesState extends Preferences {
  setHapticsEnabled: (enabled: boolean) => void;
  setLocale: (locale: Locale) => void;
  /** Sign-out: back to the defaults, in memory (storage is cleared separately). */
  reset: () => void;
}

export const createPreferencesStore = (storage: Kv) =>
  create<PreferencesState>()((set, get) => ({
    ...storage.get(PREFERENCES_KEY),
    setHapticsEnabled: (hapticsEnabled) => {
      storage.set(PREFERENCES_KEY, { hapticsEnabled, locale: get().locale });
      set({ hapticsEnabled });
    },
    setLocale: (locale) => {
      storage.set(PREFERENCES_KEY, { hapticsEnabled: get().hapticsEnabled, locale });
      set({ locale });
    },
    reset: () => set(DEFAULTS),
  }));

export const usePreferencesStore = createPreferencesStore(kv);

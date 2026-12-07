import { z } from 'zod';
import { create } from 'zustand';
import { defineKey, kv, type Kv } from '@/lib/storage/kv';

/**
 * Member settings mirrored on the device for first paint (1MM-STD-12 section 3.1). The server's
 * `user_settings` is the source of truth; the settings module writes here when it loads or
 * changes them. Defaults match the schema's defaults: haptics are on.
 */
const PreferencesSchema = z.object({ hapticsEnabled: z.boolean() });
export type Preferences = z.infer<typeof PreferencesSchema>;

const DEFAULTS: Preferences = { hapticsEnabled: true };

export const PREFERENCES_KEY = defineKey('preferences.v1', PreferencesSchema, DEFAULTS);

interface PreferencesState extends Preferences {
  setHapticsEnabled: (enabled: boolean) => void;
  /** Sign-out: back to the defaults, in memory (storage is cleared separately). */
  reset: () => void;
}

export const createPreferencesStore = (storage: Kv) =>
  create<PreferencesState>()((set) => ({
    ...storage.get(PREFERENCES_KEY),
    setHapticsEnabled: (hapticsEnabled) => {
      storage.set(PREFERENCES_KEY, { hapticsEnabled });
      set({ hapticsEnabled });
    },
    reset: () => set(DEFAULTS),
  }));

export const usePreferencesStore = createPreferencesStore(kv);

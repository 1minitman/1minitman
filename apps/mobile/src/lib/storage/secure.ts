import * as SecureStore from 'expo-secure-store';

/**
 * The Keychain (iOS) and Keystore (Android), through expo-secure-store. The refresh token is the
 * only long-lived credential on the device and lives only here (1MM-STD-12 section 3.1).
 *
 * "This device only, after first unlock": the value is not restored to another device from a
 * backup, and a push that wakes the app before the phone is unlocked again can still read it.
 */
export const SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/** The names are fixed: renaming one signs every member out. */
export const SECURE_KEYS = {
  refreshToken: 'auth.refresh_token',
  deviceId: 'device.id',
  /**
   * P-1044: the key the on-device store (MMKV, `kv.ts`) is encrypted with. Kept at sign-out:
   * the store itself is emptied then, and a new key would only orphan the file.
   */
  storageKey: 'storage.kv_key',
} as const;
export type SecureKey = (typeof SECURE_KEYS)[keyof typeof SECURE_KEYS];

/** Removed at sign-out. The device identifier stays for the life of the install. */
const SIGN_OUT_KEYS: readonly SecureKey[] = [SECURE_KEYS.refreshToken];

export const secureStore = {
  /** Null when the value is absent or the secure store cannot be read (treated as signed out). */
  async get(key: SecureKey): Promise<string | null> {
    try {
      return await SecureStore.getItemAsync(key, SECURE_OPTIONS);
    } catch {
      return null;
    }
  },
  /** Throws when the value cannot be saved: the caller must not carry on as if it were. */
  async set(key: SecureKey, value: string): Promise<void> {
    await SecureStore.setItemAsync(key, value, SECURE_OPTIONS);
  },
  async remove(key: SecureKey): Promise<void> {
    await SecureStore.deleteItemAsync(key, SECURE_OPTIONS);
  },
  async clearForSignOut(): Promise<void> {
    await Promise.all(SIGN_OUT_KEYS.map((key) => SecureStore.deleteItemAsync(key, SECURE_OPTIONS)));
  },
};

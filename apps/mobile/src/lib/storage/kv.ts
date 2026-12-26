import { getRandomBytes } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { createMMKV, type MMKV } from 'react-native-mmkv';
import type { z } from 'zod';
import { SECURE_KEYS, SECURE_OPTIONS } from './secure';

/**
 * Typed key-value storage on MMKV: fast, synchronous, and on the device only.
 *
 * What may be kept here is set by 1MM-STD-12 section 3.1: preferences, config and catalogues
 * (PII class none) and the outbox. Never a token or another member's data. P-1044: the outbox
 * holds what the member wrote and is waiting to send (a chat message, a support message, a
 * status note), so the whole store is encrypted (AES-256) with a key held in the secure store.
 *
 * Every value is written as JSON and read back through its schema, so a value an older or newer
 * build wrote in another shape, or a damaged one, is dropped and the default is used instead of
 * crashing the app (1MM-STD-19 section 8.2 rule 4).
 */
export interface KvKey<T> {
  readonly name: string;
  readonly schema: z.ZodType<T>;
  readonly fallback: T;
  /** Kept through sign-out: only config with no personal data (1MM-STD-12 section 3.5). */
  readonly keepOnSignOut: boolean;
}

export const defineKey = <T>(
  name: string,
  schema: z.ZodType<T>,
  fallback: T,
  options: { keepOnSignOut?: boolean } = {},
): KvKey<T> => ({ name, schema, fallback, keepOnSignOut: options.keepOnSignOut ?? false });

export interface Kv {
  get<T>(key: KvKey<T>): T;
  set<T>(key: KvKey<T>, value: T): void;
  remove(key: KvKey<unknown>): void;
  /** Sign-out: removes everything except the keys marked `keepOnSignOut`. */
  clearForSignOut(keep: readonly KvKey<unknown>[]): void;
}

/** The MMKV calls the store uses: a real MMKV, or the in-memory stand-in below. */
export type KvStorage = Pick<MMKV, 'getString' | 'set' | 'remove' | 'getAllKeys' | 'contains'>;

export const createKv = (storage: KvStorage): Kv => ({
  get(key) {
    const raw = storage.getString(key.name);
    if (raw === undefined) return key.fallback;
    try {
      const parsed = key.schema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON: fall through and drop it.
    }
    storage.remove(key.name);
    return key.fallback;
  },
  set(key, value) {
    storage.set(key.name, JSON.stringify(value));
  },
  remove(key) {
    storage.remove(key.name);
  },
  clearForSignOut(keep) {
    const kept = new Set(keep.filter((key) => key.keepOnSignOut).map((key) => key.name));
    for (const name of storage.getAllKeys()) {
      if (!kept.has(name)) storage.remove(name);
    }
  },
});

/** Kept in memory only: what the app uses when the secure store cannot hold the key. */
export const memoryStorage = (): KvStorage => {
  const values = new Map<string, string>();
  return {
    getString: (name) => values.get(name),
    set: (name, value) => {
      values.set(name, String(value));
    },
    remove: (name) => values.delete(name),
    getAllKeys: () => [...values.keys()],
    contains: (name) => values.has(name),
  };
};

/** The encrypted store's id (part of the file name on the device; it never changes). */
export const APP_STORE_ID = 'app.v2';
/** The plaintext store of builds before P-1044: moved into the encrypted one once, then emptied. */
export const LEGACY_STORE_ID = 'app';
const KEY_BYTES = 24;

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export interface AppStorageDeps {
  getKey: () => string | null;
  setKey: (value: string) => void;
  open: (config: { id: string; encryptionKey?: string; encryptionType?: 'AES-256' }) => MMKV;
  random: (count: number) => Uint8Array;
}

const DEFAULT_DEPS: AppStorageDeps = {
  getKey: () => SecureStore.getItem(SECURE_KEYS.storageKey, SECURE_OPTIONS),
  setKey: (value) => SecureStore.setItem(SECURE_KEYS.storageKey, value, SECURE_OPTIONS),
  open: (config) => createMMKV(config),
  random: getRandomBytes,
};

/**
 * P-1044 (TRX-820): the app's store, encrypted with a key made on first use and kept in the
 * Keychain / Keystore (read synchronously: config and preferences are read before the first
 * screen). If the secure store cannot hold the key, nothing is written to disk at all: the store
 * lives in memory for this launch. What an earlier build left in plaintext is moved in, then
 * the plaintext store is emptied.
 */
export const openAppStorage = (deps: AppStorageDeps = DEFAULT_DEPS): KvStorage => {
  let key: string | null;
  try {
    key = deps.getKey();
    if (!key) {
      key = base64Url(deps.random(KEY_BYTES));
      deps.setKey(key);
    }
  } catch {
    return memoryStorage();
  }
  const store = deps.open({ id: APP_STORE_ID, encryptionKey: key, encryptionType: 'AES-256' });
  const legacy = deps.open({ id: LEGACY_STORE_ID });
  const names = legacy.getAllKeys();
  if (names.length > 0) {
    for (const name of names) {
      const value = legacy.getString(name);
      if (value !== undefined && !store.contains(name)) store.set(name, value);
    }
    legacy.clearAll();
    legacy.trim();
  }
  return store;
};

/** The app's one store. */
export const kv = createKv(openAppStorage());

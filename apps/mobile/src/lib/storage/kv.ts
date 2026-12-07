import { createMMKV, type MMKV } from 'react-native-mmkv';
import type { z } from 'zod';

/**
 * Typed key-value storage on MMKV: fast, synchronous, and on the device only.
 *
 * What may be kept here is set by 1MM-STD-12 section 3.1: preferences, config and catalogues
 * (PII class none) and the outbox. Never a token, a message, or another member's data.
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

export const createKv = (storage: MMKV): Kv => ({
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

/** The app's one store. The id is part of the file name on the device and never changes. */
export const kv = createKv(createMMKV({ id: 'app' }));

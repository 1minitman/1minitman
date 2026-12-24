import { ConfigBootstrapSchema, type ConfigBootstrap } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { Platform } from 'react-native';
import { z } from 'zod';
import { create } from 'zustand';
import { useFlagsStore, type ShellFlags } from '@/stores/flags';
import { useSessionStore } from '@/stores/session';
import { api, parseResponse } from './api';
import { appInfo } from './app-info';
import { unsignedApi } from './auth/session';
import type { BootstrapStep } from './bootstrap-steps';
import { defineKey, kv } from './storage/kv';
import { blocks, ob1StateOf, StartGated } from './version-gate';

/**
 * The app's configuration (MOD-02-MOB-01, P-0714, TRX-494): `GET /v1/config` before the first
 * screen, the last good answer cached on the device, refreshed every 60 s in the foreground and
 * when the app comes back, and read through hooks, so no screen holds a literal limit or flag.
 *
 * - **Launch** (`configStep`, the first start-up step): the call is unsigned. No member token
 *   goes with it, even when a session will be restored next.
 * - **Refresh** (`useConfigRefresh`): signed once a member is signed in, so their flag overrides
 *   and role rules apply.
 * - **Cache** (`config.v1`): an unsigned answer, the app version that fetched it and when. It is
 *   public configuration with no member data, kept through sign-out and dropped when the app
 *   version changes (the update state depends on the version). A signed answer carries the
 *   member's own flags (overrides, role rules), so it is kept in memory only, and sign-out puts
 *   the cached unsigned answer back (`resetToPublicConfig`).
 * - **A failed launch call**: with a cached answer of any age, the app starts on it; a cached
 *   required update still applies, a cached maintenance window does not (an offline member is
 *   never held on a stale maintenance screen; coordinator, 20 Dec 2026). With no cached answer
 *   the failure is the start-up's: A0·E offline for no connection or a timeout, the start-up
 *   error for anything else.
 * - **Update and maintenance**: a blocking OB1 state (`version-gate.ts`) ends the start-up after
 *   this step; A0 shows OB1 (MOD-02-MOB-02, P-0719, which closes GAP-MOD02-145).
 */

export const CONFIG_REFRESH_MS = 60_000;

const CachedConfigSchema = z
  .object({
    appVersion: z.string(),
    fetchedAt: z.number(),
    config: ConfigBootstrapSchema,
  })
  .nullable();
type CachedConfig = z.infer<typeof CachedConfigSchema>;

export const CONFIG_CACHE = defineKey<CachedConfig>('config.v1', CachedConfigSchema, null, {
  keepOnSignOut: true,
});

/** The cached answer, if this app version fetched it; an older version's is dropped. */
const readCache = (): CachedConfig => {
  const cached = kv.get(CONFIG_CACHE);
  if (cached && cached.appVersion !== appInfo.version) {
    kv.remove(CONFIG_CACHE);
    return null;
  }
  return cached;
};

export type ConfigSource = 'network' | 'cache';

interface ConfigState {
  config: ConfigBootstrap | null;
  source: ConfigSource | null;
  fetchedAt: number | null;
  apply: (config: ConfigBootstrap, source: ConfigSource, fetchedAt: number) => void;
}

const initial = readCache();

export const useConfigStore = create<ConfigState>()((set) => ({
  config: initial?.config ?? null,
  source: initial ? 'cache' : null,
  fetchedAt: initial?.fetchedAt ?? null,
  apply: (config, source, fetchedAt) => set({ config, source, fetchedAt }),
}));

/** The flags the shell reads, from an answer: only the ones it knows, as booleans. */
const shellFlagsOf = (flags: Record<string, boolean>): Partial<ShellFlags> => {
  const known: Partial<ShellFlags> = {};
  for (const key of Object.keys(useFlagsStore.getState().flags) as (keyof ShellFlags)[]) {
    if (typeof flags[key] === 'boolean') known[key] = flags[key];
  }
  return known;
};

/**
 * Puts an answer where the app reads it. A fresh unsigned one is also cached; a signed one (the
 * member's own flags) is not, so the device never starts the next person on them.
 */
export const applyConfig = (
  config: ConfigBootstrap,
  source: ConfigSource,
  now = Date.now(),
  options: { signed?: boolean } = {},
) => {
  const fetchedAt = source === 'network' ? now : (useConfigStore.getState().fetchedAt ?? now);
  useConfigStore.getState().apply(config, source, fetchedAt);
  useFlagsStore.getState().setFlags(shellFlagsOf(config.flags));
  if (source === 'network' && !options.signed) {
    kv.set(CONFIG_CACHE, { appVersion: appInfo.version, fetchedAt, config });
  }
};

/**
 * Sign-out: the member's own answer leaves memory; the last unsigned answer comes back, or the
 * shell's defaults when there is none. The next refresh is unsigned.
 */
export const resetToPublicConfig = () => {
  const cached = readCache();
  useFlagsStore.getState().reset();
  if (cached) {
    useConfigStore.getState().apply(cached.config, 'cache', cached.fetchedAt);
    useFlagsStore.getState().setFlags(shellFlagsOf(cached.config.flags));
  } else {
    useConfigStore.setState({ config: null, source: null, fetchedAt: null });
  }
};

export interface FetchConfigOptions {
  /** Signed: the member's token goes with it (refresh only, never the launch call). */
  signed: boolean;
  signal?: AbortSignal;
}

type ConfigClient = {
  GET: (
    path: '/v1/config',
    init: {
      params: {
        query: { platform: 'ios' | 'android' | 'web'; version: string; os_version?: string };
      };
      signal?: AbortSignal;
    },
  ) => Promise<{ data?: unknown }>;
};

export const createConfigFetch =
  (clients: { signed: ConfigClient; unsigned: ConfigClient }) =>
  async ({ signed, signal }: FetchConfigOptions): Promise<ConfigBootstrap> => {
    const client = signed ? clients.signed : clients.unsigned;
    const answered = await client.GET('/v1/config', {
      params: {
        query: {
          platform: appInfo.platform ?? 'ios',
          version: appInfo.version,
          os_version: String(Platform.Version),
        },
      },
      signal,
    });
    return parseResponse(ConfigBootstrapSchema, answered.data);
  };

export const fetchConfig = createConfigFetch({
  signed: api as unknown as ConfigClient,
  unsigned: unsignedApi as unknown as ConfigClient,
});

/**
 * OB1's "is it over?" (P-0719): asks again (signed when a member is in) and says whether the app
 * may go on, i.e. no blocking state is left.
 */
export const recheckConfig = async (
  fetch: (options: FetchConfigOptions) => Promise<ConfigBootstrap> = fetchConfig,
): Promise<boolean> => {
  const signed = useSessionStore.getState().accessToken !== null;
  applyConfig(await fetch({ signed }), 'network', Date.now(), { signed });
  return !blocks(ob1StateOf(useConfigStore.getState().config));
};

/** The launch call, as a start-up step (see the comment at the top). */
export const createConfigStep = (
  fetch: (options: FetchConfigOptions) => Promise<ConfigBootstrap> = fetchConfig,
): BootstrapStep => ({
  name: 'config',
  run: async (signal) => {
    try {
      applyConfig(await fetch({ signed: false, signal }), 'network');
    } catch (thrown) {
      const cached = useConfigStore.getState().config;
      if (!cached) throw thrown;
      applyConfig({ ...cached, maintenance: null }, 'cache');
    }
    // OB1 (P-0719): a required update, a system too old to update, or maintenance ends the
    // start-up here; A0 shows it.
    if (blocks(ob1StateOf(useConfigStore.getState().config))) throw new StartGated();
  },
});

export const configStep = createConfigStep();

/**
 * Keeps the configuration fresh while the app runs: every 60 s in the foreground and when it
 * comes back (the query client's focus follows the app state). Signed when a member is signed
 * in. A failed refresh keeps what the app has.
 */
export const CONFIG_QUERY_KEY = ['config'] as const;

export const useConfigRefresh = (
  fetch: (options: FetchConfigOptions) => Promise<ConfigBootstrap> = fetchConfig,
) =>
  useQuery({
    queryKey: CONFIG_QUERY_KEY,
    queryFn: async ({ signal }) => {
      const signed = useSessionStore.getState().accessToken !== null;
      const config = await fetch({ signed, signal });
      applyConfig(config, 'network', Date.now(), { signed });
      return config;
    },
    // The start-up's answer counts: no second call right after launch.
    initialData: useConfigStore.getState().config ?? undefined,
    initialDataUpdatedAt: useConfigStore.getState().fetchedAt ?? undefined,
    staleTime: CONFIG_REFRESH_MS,
    refetchInterval: CONFIG_REFRESH_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });

/**
 * A public remote-config value: validated against `schema`, or `fallback` (the key's documented
 * safe default) when it is not set or not what the schema says (rule 2).
 */
export const configValue = <T>(
  config: ConfigBootstrap | null,
  key: string,
  schema: z.ZodType<T>,
  fallback: T,
): T => {
  if (!config || !(key in config.config)) return fallback;
  const parsed = schema.safeParse(config.config[key]);
  return parsed.success ? parsed.data : fallback;
};

export const useConfig = <T>(key: string, schema: z.ZodType<T>, fallback: T): T => {
  const config = useConfigStore((state) => state.config);
  return configValue(config, key, schema, fallback);
};

/** One section of the answer (contacts, sign-in methods, locales, countries…), or null. */
export const useConfigSection = <K extends keyof ConfigBootstrap>(
  section: K,
): ConfigBootstrap[K] | null => useConfigStore((state) => state.config?.[section] ?? null);

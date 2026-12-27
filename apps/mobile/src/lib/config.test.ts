import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react-native';
import { createElement, type ReactNode } from 'react';
import { z } from 'zod';
import { useFlagsStore } from '@/stores/flags';
import { useSessionStore } from '@/stores/session';
import { appInfo } from './app-info';
import {
  applyConfig,
  CONFIG_CACHE,
  CONFIG_QUERY_KEY,
  CONFIG_REFRESH_MS,
  configValue,
  createConfigFetch,
  createConfigStep,
  resetToPublicConfig,
  useConfigRefresh,
  useConfigStore,
  type FetchConfigOptions,
} from './config';
import { clientError } from './errors';
import type * as ConfigModule from './config';
import { CONFIG } from './config.test-support';
import type * as KvModule from './storage/kv';
import { kv } from './storage/kv';
import { ob1StateOf, StartGated } from './version-gate';

// The session module loads the outbox and Sentry; only its unsigned client is used here.
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('./sentry', () => ({ reportError: jest.fn() }));

// MOD-02-MOB-01 (P-0714): the configuration, its cache and its hooks.

const MAINTENANCE = {
  active: true as const,
  kind: 'maintenance' as const,
  read_only: false,
  message_key: 'ob1.maintenance',
  until: null,
  status_page_url: null,
};
const REQUIRED = { ...CONFIG().update, state: 'required' as const, min_supported: '9.0.0' };

const reset = () => {
  kv.remove(CONFIG_CACHE);
  useConfigStore.setState({ config: null, source: null, fetchedAt: null });
  useFlagsStore.getState().reset();
  useSessionStore.setState({ accessToken: null });
};
beforeEach(reset);
afterAll(reset);

describe('fetching (P-0714)', () => {
  test('asks for this platform and version; the launch call is unsigned', async () => {
    const signed = { GET: jest.fn(async () => ({ data: CONFIG() })) };
    const unsigned = { GET: jest.fn(async () => ({ data: CONFIG() })) };
    const fetch = createConfigFetch({ signed, unsigned });
    await fetch({ signed: false });
    expect(unsigned.GET).toHaveBeenCalledWith('/v1/config', {
      params: {
        query: expect.objectContaining({
          platform: appInfo.platform ?? 'ios',
          version: appInfo.version,
        }),
      },
      signal: undefined,
    });
    expect(signed.GET).not.toHaveBeenCalled();
    await fetch({ signed: true });
    expect(signed.GET).toHaveBeenCalledTimes(1);
  });

  test('an answer that is not a config is a bad response', async () => {
    const client = { GET: jest.fn(async () => ({ data: { update: 'no' } })) };
    await expect(
      createConfigFetch({ signed: client, unsigned: client })({ signed: false }),
    ).rejects.toMatchObject({ reason: 'bad_response' });
  });
});

describe('the start-up step (P-0714)', () => {
  test('applies and caches a fresh answer and feeds the shell flags', async () => {
    useSessionStore.setState({ accessToken: 'member-access-token' });
    const fetch = jest.fn(async (_: FetchConfigOptions) => CONFIG());
    await createConfigStep(fetch).run(new AbortController().signal);
    // Never signed at launch, even with a token in the store.
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ signed: false }));
    expect(useConfigStore.getState()).toMatchObject({ source: 'network', config: CONFIG() });
    expect(kv.get(CONFIG_CACHE)).toMatchObject({ appVersion: appInfo.version, config: CONFIG() });
    expect(useFlagsStore.getState().flags).toEqual({
      'groups.enabled': false,
      'calls.enabled': false,
      'spotlight.enabled': false,
      // Not in the answer: stays as the shell starts it (open).
      'registration.open': true,
      'payments.flutterwave_link_out': false,
    });
  });

  test('registration.open off reaches the shell (A5 pauses sign-ups, P-0946)', async () => {
    const fetch = jest.fn(async (_: FetchConfigOptions) =>
      CONFIG({ flags: { 'registration.open': false } }),
    );
    await createConfigStep(fetch).run(new AbortController().signal);
    expect(useFlagsStore.getState().flags['registration.open']).toBe(false);
  });

  test('a failure with nothing cached is the start-up failure', async () => {
    const offline = clientError('timeout');
    await expect(
      createConfigStep(async () => Promise.reject(offline)).run(new AbortController().signal),
    ).rejects.toBe(offline);
    expect(useConfigStore.getState().config).toBeNull();
  });

  test('a failure with a cached answer starts on it; a cached required update still stops the start', async () => {
    applyConfig(CONFIG({ update: REQUIRED }), 'network', 1_000);
    await expect(
      createConfigStep(async () => Promise.reject(clientError('no_connection'))).run(
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(StartGated);
    expect(useConfigStore.getState()).toMatchObject({ source: 'cache', fetchedAt: 1_000 });
    expect(ob1StateOf(useConfigStore.getState().config)?.kind).toBe('required');
  });

  test('a failure with a cached maintenance window does not hold the member on it', async () => {
    applyConfig(CONFIG({ maintenance: MAINTENANCE }), 'network');
    expect(ob1StateOf(useConfigStore.getState().config)?.kind).toBe('maintenance');
    await createConfigStep(async () => Promise.reject(clientError('timeout'))).run(
      new AbortController().signal,
    );
    expect(useConfigStore.getState().config?.maintenance).toBeNull();
    expect(ob1StateOf(useConfigStore.getState().config)).toBeNull();
  });

  test('a fresh maintenance answer stops the start at OB1 (P-0719)', async () => {
    await expect(
      createConfigStep(async () => CONFIG({ maintenance: MAINTENANCE })).run(
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(StartGated);
    expect(ob1StateOf(useConfigStore.getState().config)?.kind).toBe('maintenance');
  });

  test('a recommended update or a read-only window does not stop the start', async () => {
    const recommended = { ...CONFIG().update, state: 'recommended' as const, latest: '0.2.0' };
    await createConfigStep(async () => CONFIG({ update: recommended })).run(
      new AbortController().signal,
    );
    await createConfigStep(async () =>
      CONFIG({ maintenance: { ...MAINTENANCE, read_only: true } }),
    ).run(new AbortController().signal);
  });
});

describe('the cache (P-0714)', () => {
  test('holds no member data: no token, no member id', async () => {
    useSessionStore.setState({ accessToken: 'member-access-token-123' });
    applyConfig(CONFIG(), 'network');
    const raw = JSON.stringify(kv.get(CONFIG_CACHE));
    expect(raw).not.toContain('member-access-token-123');
    expect(Object.keys(kv.get(CONFIG_CACHE)!).sort()).toEqual([
      'appVersion',
      'config',
      'fetchedAt',
    ]);
    expect(JSON.stringify(useConfigStore.getState())).not.toContain('member-access-token-123');
  });

  test('is read at launch, and dropped when it came from another app version', () => {
    // A launch is a fresh module registry: the cache is written through that registry's kv.
    const launch = (appVersion: string) => {
      let state: ReturnType<typeof useConfigStore.getState> | undefined;
      let left: unknown;
      jest.isolateModules(() => {
        const storage = jest.requireActual<typeof KvModule>('./storage/kv');
        const key = storage.defineKey('config.v1', z.unknown(), null);
        storage.kv.set(key, { appVersion, fetchedAt: 5, config: CONFIG() });
        // Loaded after the write, as at a launch that finds the cache.
        const fresh = jest.requireActual<typeof ConfigModule>('./config');
        state = fresh.useConfigStore.getState();
        left = storage.kv.get(key);
      });
      return { state: state!, left };
    };
    const same = launch(appInfo.version);
    expect(same.state).toMatchObject({ source: 'cache', fetchedAt: 5, config: CONFIG() });
    const older = launch('0.0.0-older');
    expect(older.state.config).toBeNull();
    expect(older.left).toBeNull();
  });
});

describe('sign-out (P-0714)', () => {
  test("the member's own answer leaves memory; the public one comes back", () => {
    applyConfig(CONFIG(), 'network', 3);
    const theirs = CONFIG({ flags: { 'groups.enabled': true }, sign_in: { phone: true } });
    applyConfig(theirs, 'network', 4, { signed: true });
    expect(useFlagsStore.getState().flags['groups.enabled']).toBe(true);
    resetToPublicConfig();
    expect(useConfigStore.getState()).toMatchObject({
      config: CONFIG(),
      source: 'cache',
      fetchedAt: 3,
    });
    expect(useFlagsStore.getState().flags['groups.enabled']).toBe(false);
  });

  test('with no public answer cached, back to nothing and the shell defaults', () => {
    applyConfig(CONFIG({ flags: { 'groups.enabled': false } }), 'network', 4, { signed: true });
    expect(kv.get(CONFIG_CACHE)).toBeNull();
    resetToPublicConfig();
    expect(useConfigStore.getState().config).toBeNull();
    expect(useFlagsStore.getState().flags['groups.enabled']).toBe(true);
  });
});

describe('reading values (P-0714)', () => {
  test('a set, valid value is used; a missing or malformed one gives the safe default', () => {
    const number = z.number().int().positive();
    expect(configValue(CONFIG(), 'auth.password_min_length', number, 10)).toBe(12);
    expect(configValue(CONFIG(), 'not.set', number, 10)).toBe(10);
    expect(
      configValue(
        CONFIG({ config: { 'auth.password_min_length': 'twelve' } }),
        'auth.password_min_length',
        number,
        10,
      ),
    ).toBe(10);
    expect(configValue(null, 'auth.password_min_length', number, 10)).toBe(10);
  });
});

describe('refreshing (P-0714)', () => {
  const wrapper = (client: QueryClient) => {
    const Wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    return Wrapper;
  };

  test('every 60 s in the foreground, not right after launch, signed once a member is in', async () => {
    applyConfig(CONFIG(), 'network');
    const fetch = jest.fn(async (_: FetchConfigOptions) => CONFIG({ sign_in: { phone: true } }));
    const client = new QueryClient();
    const hook = await renderHook(() => useConfigRefresh(fetch), { wrapper: wrapper(client) });
    const query = client.getQueryCache().find({ queryKey: CONFIG_QUERY_KEY })!;
    expect(query.options).toMatchObject({
      refetchInterval: CONFIG_REFRESH_MS,
      refetchIntervalInBackground: false,
    });
    // The start-up's answer is fresh: no second call at launch.
    expect(fetch).not.toHaveBeenCalled();

    useSessionStore.setState({ accessToken: 'member-access-token' });
    await client.refetchQueries({ queryKey: CONFIG_QUERY_KEY });
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ signed: true })),
    );
    expect(useConfigStore.getState().config?.sign_in.phone).toBe(true);
    // A signed answer holds the member's own flags: in memory only, never in the cache.
    expect(kv.get(CONFIG_CACHE)?.config).toEqual(CONFIG());
    await hook.unmount();
    client.clear();
  });

  test('a failed refresh keeps what the app has', async () => {
    applyConfig(CONFIG(), 'network', 7);
    const client = new QueryClient();
    const hook = await renderHook(
      () => useConfigRefresh(async () => Promise.reject(clientError('timeout'))),
      { wrapper: wrapper(client) },
    );
    await client.refetchQueries({ queryKey: CONFIG_QUERY_KEY }).catch(() => {});
    expect(useConfigStore.getState()).toMatchObject({ config: CONFIG(), fetchedAt: 7 });
    await hook.unmount();
    client.clear();
  });
});

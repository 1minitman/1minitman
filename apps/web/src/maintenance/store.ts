import { useEffect, useSyncExternalStore } from 'react';
import { api, installRequestGuard } from '../lib/api';
import { syncCatalogue, type Published } from '../lib/catalogue';
import { setPublished, lookup, t } from '../lib/i18n';
import { clientIdsOf, type ClientIds } from '../lib/oauth';
import { maintenanceOf, recheckNeeded, RECHECK_MS, type Maintenance } from '../lib/maintenance';

/**
 * The web app's config (MOD-02-WEB-03): `GET /v1/config?platform=web&version=<build>` first, then
 * again on focus and every minute while maintenance shows, and whenever the API refuses a request
 * with 503 `maintenance`. `version` is required by the route and has no effect on the web (Q1).
 */
type ConfigState = {
  loaded: boolean;
  maintenance: Maintenance;
  /** The public config values (`config` in the answer), such as `auth.password_min_length`. */
  settings: Readonly<Record<string, unknown>>;
  /** The public OAuth client ids (TRX-171); unset hides that provider's button. */
  oauth: ClientIds;
  /** The feature flags (`flags` in the answer), such as `payments.flutterwave_web` (P-0903). */
  flags: Readonly<Record<string, boolean>>;
};

let state: ConfigState = {
  loaded: false,
  maintenance: { mode: 'none' },
  settings: {},
  oauth: { google: undefined, apple: undefined },
  flags: {},
};
const listeners = new Set<() => void>();
const set = (next: ConfigState) => {
  state = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const storage = () => (typeof localStorage === 'undefined' ? undefined : localStorage);

const fetchPublished = async (): Promise<Published | undefined> => {
  const { data } = await api.GET('/v1/i18n/{locale}', { params: { path: { locale: 'en' } } });
  return data ? { version: data.version, strings: data.strings } : undefined;
};

/**
 * Reads the config. A config that cannot be read changes nothing: at boot the app goes on with
 * no maintenance shown (the API still refuses what it refuses), later the last state stays.
 */
export const readConfig = async (): Promise<boolean> => {
  const answer = await api
    .GET('/v1/config', { params: { query: { platform: 'web', version: __APP_VERSION__ } } })
    .catch(() => undefined);
  const data = answer?.data;
  if (!data) {
    if (!state.loaded) set({ ...state, loaded: true });
    return false;
  }
  await syncCatalogue(data.i18n.en, {
    storage: storage(),
    fetchPublished,
    apply: setPublished,
  });
  set({
    loaded: true,
    maintenance: maintenanceOf(data.maintenance),
    settings: data.config,
    oauth: clientIdsOf(data.oauth),
    flags: data.flags,
  });
  return true;
};

// A refusal for maintenance means a window has opened since the last read: look again. A
// refused write is not sent again by itself (coordinator, 10 Dec 2026).
installRequestGuard((next) => async (request) => {
  const response = await next(request);
  if (response.status === 503 && !new URL(request.url).pathname.endsWith('/v1/config')) {
    const problem = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { reason?: unknown } | undefined;
    if (problem?.reason === 'maintenance') void readConfig();
  }
  return response;
});

export const useConfig = () => useSyncExternalStore(subscribe, () => state);

/** Reads the config again on focus and every minute while maintenance shows. */
export const useRecheck = (maintenance: Maintenance) => {
  const active = recheckNeeded(maintenance);
  useEffect(() => {
    if (!active) return;
    const again = () => void readConfig();
    const timer = window.setInterval(again, RECHECK_MS);
    window.addEventListener('focus', again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [active]);
};

/** The window's message: the published text of its key, else the catalogue's general line. */
export const windowMessage = (maintenance: Exclude<Maintenance, { mode: 'none' }>) =>
  lookup(maintenance.messageKey) ?? t('error.maintenance');

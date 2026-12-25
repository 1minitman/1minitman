// Live settings (P-1003, TRX-779): `remote_config` values read in hot paths (every WebSocket
// frame, every SSE event, every request, every Redis call) without an asynchronous read on each
// use. One snapshot serves every module: a module registers its keys with their coded default and
// bounds, and reads them synchronously. The snapshot is refreshed in the background every 60 s,
// the propagation budget MOD-02 rule 3 already allows a config change ("within 60 s"), so an
// admin's edit applies within a minute and without a restart. A value that is missing, not a
// whole number or out of its bounds reads as the coded default, as every key does before the
// first refresh. One refresh for the whole API (coordinator, 25 Dec 2026): register here rather
// than adding another holder.

/** One key: its coded default and the bounds its row carries (the migration that seeds it). */
export interface LiveSettingSpec {
  fallback: number;
  min: number;
  max: number;
}

export interface LiveSettings {
  /**
   * Adds keys to the snapshot and returns a getter per key. A key registered twice must keep the
   * same spec (two modules reading one key agree on it).
   */
  register<K extends string>(specs: Readonly<Record<K, LiveSettingSpec>>): Record<K, () => number>;
  /** The key's current value: the last good read, else its fallback. Never throws. */
  get(key: string): number;
  /** Reads every registered key once now; the background refresh calls it too. */
  refresh(): Promise<void>;
  /** Starts the background refresh (unref'd, so it never holds the process open). */
  start(): void;
  stop(): void;
}

export const LIVE_SETTINGS_REFRESH_MS = 60_000;

/** An option that is a fixed value, or a getter (a live setting) read where it is used. */
export type LiveNumber = number | (() => number);
export const liveValue = (value: LiveNumber): number =>
  typeof value === 'function' ? value() : value;

/** A whole number within the spec's bounds, else null. */
export const boundedWhole = (value: unknown, spec: LiveSettingSpec): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max
    ? value
    : null;

export const createLiveSettings = (deps: {
  /** Reads the values of these keys (`remote_config`); a key not set is absent or null. */
  read: (keys: readonly string[]) => Promise<ReadonlyMap<string, unknown>>;
  refreshMs?: number;
  /** Told once per failed refresh; the last good values stay in place. */
  onError?: (error: unknown) => void;
}): LiveSettings => {
  const specs = new Map<string, LiveSettingSpec>();
  const values = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const get = (key: string): number => {
    const spec = specs.get(key);
    if (!spec) throw new Error(`live setting ${key} is not registered`);
    return values.get(key) ?? spec.fallback;
  };

  const refresh = async () => {
    if (specs.size === 0) return;
    try {
      const read = await deps.read([...specs.keys()]);
      for (const [key, spec] of specs) {
        const kept = boundedWhole(read.get(key), spec);
        if (kept === null) values.delete(key);
        else values.set(key, kept);
      }
    } catch (error) {
      deps.onError?.(error);
    }
  };

  return {
    register(entries) {
      const getters = {} as Record<string, () => number>;
      for (const [key, spec] of Object.entries(entries) as [string, LiveSettingSpec][]) {
        const known = specs.get(key);
        if (
          known &&
          (known.fallback !== spec.fallback || known.min !== spec.min || known.max !== spec.max)
        ) {
          throw new Error(`live setting ${key} is registered twice with different specs`);
        }
        specs.set(key, spec);
        getters[key] = () => get(key);
      }
      return getters as never;
    },
    get,
    refresh,
    start() {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), deps.refreshMs ?? LIVE_SETTINGS_REFRESH_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
};

/** Settings with every key at its fallback, for tests and for code paths built without config. */
export const fixedLiveSettings = (): LiveSettings =>
  createLiveSettings({ read: () => Promise.resolve(new Map()) });

import { createMMKV } from 'react-native-mmkv';
import { APP_STORE_ID, LEGACY_STORE_ID, openAppStorage, type AppStorageDeps } from './kv';

// P-1044 (TRX-820): the app's store is encrypted with a key kept in the secure store; what an
// earlier build left in plaintext is moved in once; with no secure store nothing touches disk.

const setUp = (key: string | null, options: { failKey?: boolean } = {}) => {
  const saved: string[] = [];
  const opened: { id: string; encryptionKey?: string; encryptionType?: string }[] = [];
  // One handle per id, as on a device (the test MMKV keeps each handle's values apart).
  const stores = new Map<string, ReturnType<typeof createMMKV>>();
  const handle = (id: string) => {
    if (!stores.has(id)) stores.set(id, createMMKV({ id: `${id}-${Math.random()}` }));
    return stores.get(id)!;
  };
  const deps: AppStorageDeps = {
    getKey: () => {
      if (options.failKey) throw new Error('keychain unavailable');
      return saved.at(-1) ?? key;
    },
    setKey: (value) => {
      saved.push(value);
    },
    open: (config) => {
      opened.push(config);
      return handle(config.id);
    },
    random: (count) => new Uint8Array(count).map((_, i) => i * 7),
  };
  return { deps, saved, opened, legacy: () => handle(LEGACY_STORE_ID) };
};

describe('openAppStorage (P-1044)', () => {
  it('makes a key on first use, keeps it in the secure store, and opens the store encrypted', () => {
    const { deps, saved, opened } = setUp(null);
    openAppStorage(deps);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(opened[0]).toEqual({
      id: APP_STORE_ID,
      encryptionKey: saved[0],
      encryptionType: 'AES-256',
    });
  });

  it('reuses the key it finds', () => {
    const { deps, saved, opened } = setUp('existing-key-from-the-keychain');
    openAppStorage(deps);
    expect(saved).toEqual([]);
    expect(opened[0]?.encryptionKey).toBe('existing-key-from-the-keychain');
  });

  it("moves an earlier build's plaintext values in once, then empties the plaintext store", () => {
    const { deps, legacy } = setUp('k');
    legacy().set('outbox.v1', '[{"note":"hello"}]');
    legacy().set('preferences.v1', '{"locale":"en"}');
    const store = openAppStorage(deps);
    expect(store.getString('outbox.v1')).toBe('[{"note":"hello"}]');
    expect(store.getString('preferences.v1')).toBe('{"locale":"en"}');
    expect(legacy().getAllKeys()).toEqual([]);
  });

  it('never overwrites a value the encrypted store already has', () => {
    const { deps, legacy } = setUp('k');
    const first = openAppStorage(deps);
    first.set('preferences.v1', 'new');
    legacy().set('preferences.v1', 'old');
    expect(openAppStorage(deps).getString('preferences.v1')).toBe('new');
  });

  it('with no secure store, keeps everything in memory and opens nothing on disk', () => {
    const { deps, opened } = setUp(null, { failKey: true });
    const store = openAppStorage(deps);
    store.set('outbox.v1', '[]');
    expect(store.getString('outbox.v1')).toBe('[]');
    expect(opened).toEqual([]);
  });
});

import { createMMKV } from 'react-native-mmkv';
import { createKv } from '@/lib/storage/kv';
import { PREFERENCES_KEY, createPreferencesStore } from './preferences';

const setUp = () => {
  const storage = createKv(createMMKV({ id: `prefs-${Math.random()}` }));
  return { storage, store: createPreferencesStore(storage) };
};

describe('preferences', () => {
  it('has haptics on until the member turns them off', () => {
    expect(setUp().store.getState().hapticsEnabled).toBe(true);
  });

  it('remembers the choice across a restart', () => {
    const { storage, store } = setUp();
    store.getState().setHapticsEnabled(false);

    expect(store.getState().hapticsEnabled).toBe(false);
    expect(storage.get(PREFERENCES_KEY)).toEqual({ hapticsEnabled: false });
    expect(createPreferencesStore(storage).getState().hapticsEnabled).toBe(false);
  });

  it('returns to the defaults on reset', () => {
    const { store } = setUp();
    store.getState().setHapticsEnabled(false);
    store.getState().reset();
    expect(store.getState().hapticsEnabled).toBe(true);
  });
});

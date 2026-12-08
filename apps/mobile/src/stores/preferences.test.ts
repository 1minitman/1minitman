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
    expect(storage.get(PREFERENCES_KEY)).toEqual({ hapticsEnabled: false, locale: 'en' });
    expect(createPreferencesStore(storage).getState().hapticsEnabled).toBe(false);
  });

  it('shows English until a language is set, and remembers the one that is', () => {
    const { storage, store } = setUp();
    expect(store.getState().locale).toBe('en');

    store.getState().setLocale('fr');
    expect(store.getState().locale).toBe('fr');
    expect(createPreferencesStore(storage).getState()).toMatchObject({
      locale: 'fr',
      hapticsEnabled: true,
    });
  });

  it('keeps the language when haptics change, and the haptics when the language changes', () => {
    const { storage, store } = setUp();
    store.getState().setLocale('pcm');
    store.getState().setHapticsEnabled(false);
    store.getState().setLocale('fr');
    expect(storage.get(PREFERENCES_KEY)).toEqual({ hapticsEnabled: false, locale: 'fr' });
  });

  it('reads settings saved before the language existed, keeping what was saved', () => {
    const { storage } = setUp();
    storage.set(PREFERENCES_KEY, { hapticsEnabled: false } as never);
    expect(createPreferencesStore(storage).getState()).toMatchObject({
      hapticsEnabled: false,
      locale: 'en',
    });
  });

  it('reads a language this build does not carry as English', () => {
    const { storage } = setUp();
    storage.set(PREFERENCES_KEY, { hapticsEnabled: false, locale: 'de' } as never);
    expect(createPreferencesStore(storage).getState()).toMatchObject({
      hapticsEnabled: false,
      locale: 'en',
    });
  });

  it('returns to the defaults on reset', () => {
    const { store } = setUp();
    store.getState().setHapticsEnabled(false);
    store.getState().setLocale('fr');
    store.getState().reset();
    expect(store.getState()).toMatchObject({ hapticsEnabled: true, locale: 'en' });
  });
});

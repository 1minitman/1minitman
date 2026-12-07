import { createMMKV } from 'react-native-mmkv';
import { z } from 'zod';
import { createKv, defineKey } from './kv';

const Shape = z.object({ count: z.number().int() });
const COUNTER = defineKey('test.counter', Shape, { count: 0 });
const CONFIG = defineKey('test.config', z.string(), 'none', { keepOnSignOut: true });

const setUp = () => {
  const storage = createMMKV({ id: `test-${Math.random()}` });
  return { storage, store: createKv(storage) };
};

describe('kv', () => {
  it('returns the default until a value is written, then the value', () => {
    const { store } = setUp();
    expect(store.get(COUNTER)).toEqual({ count: 0 });
    store.set(COUNTER, { count: 3 });
    expect(store.get(COUNTER)).toEqual({ count: 3 });
  });

  it('survives a restart: a second handle on the same storage reads what the first wrote', () => {
    const { storage, store } = setUp();
    store.set(COUNTER, { count: 7 });
    expect(createKv(storage).get(COUNTER)).toEqual({ count: 7 });
  });

  it('drops a value that is not JSON and returns the default', () => {
    const { storage, store } = setUp();
    storage.set(COUNTER.name, '{not json');
    expect(store.get(COUNTER)).toEqual({ count: 0 });
    expect(storage.contains(COUNTER.name)).toBe(false);
  });

  it('drops a value written in another shape (an older or newer build)', () => {
    const { storage, store } = setUp();
    storage.set(COUNTER.name, JSON.stringify({ count: 'three' }));
    expect(store.get(COUNTER)).toEqual({ count: 0 });
    expect(storage.contains(COUNTER.name)).toBe(false);
  });

  it('removes one key', () => {
    const { store } = setUp();
    store.set(COUNTER, { count: 1 });
    store.remove(COUNTER);
    expect(store.get(COUNTER)).toEqual({ count: 0 });
  });

  it('sign-out removes everything except config marked to be kept', () => {
    const { storage, store } = setUp();
    store.set(COUNTER, { count: 9 });
    store.set(CONFIG, 'kept');
    storage.set('unknown.key', 'left by an older build');

    store.clearForSignOut([CONFIG, COUNTER]);

    expect(store.get(COUNTER)).toEqual({ count: 0 });
    expect(store.get(CONFIG)).toBe('kept');
    expect(storage.getAllKeys()).toEqual([CONFIG.name]);
  });
});

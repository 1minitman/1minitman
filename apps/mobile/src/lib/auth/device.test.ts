import { deviceId } from './device';

describe('deviceId', () => {
  it('makes the identifier once and keeps it', async () => {
    const values = new Map<string, string>();
    const store = {
      get: jest.fn(async (key: string) => values.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        values.set(key, value);
      }),
    };
    const make = jest.fn(() => 'install-1');
    await expect(deviceId(store, make)).resolves.toBe('install-1');
    await expect(deviceId(store, make)).resolves.toBe('install-1');
    expect(make).toHaveBeenCalledTimes(1);
    expect(store.set).toHaveBeenCalledWith('device.id', 'install-1');
  });
});

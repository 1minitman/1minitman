import { deviceDetails, deviceId, signInDevice, type DeviceSource } from './device';

jest.mock('expo-device', () => ({ modelName: 'Pixel 9', osName: 'Android', osVersion: '15' }));

const mockValues = new Map<string, string>();
jest.mock('../storage/secure', () => ({
  SECURE_KEYS: { deviceId: 'device.id' },
  secureStore: {
    get: jest.fn(async (key: string) => mockValues.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      mockValues.set(key, value);
    }),
  },
}));

const source = (overrides: Partial<DeviceSource> = {}): DeviceSource => ({
  modelName: 'iPhone 15',
  osName: 'iOS',
  osVersion: '18.2',
  ...overrides,
});

beforeEach(() => mockValues.clear());

describe('deviceId', () => {
  it('makes the identifier once and keeps it', async () => {
    const store = {
      get: jest.fn(async (key: string) => mockValues.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        mockValues.set(key, value);
      }),
    };
    const make = jest.fn(() => 'install-1');
    await expect(deviceId(store, make)).resolves.toBe('install-1');
    await expect(deviceId(store, make)).resolves.toBe('install-1');
    expect(make).toHaveBeenCalledTimes(1);
    expect(store.set).toHaveBeenCalledWith('device.id', 'install-1');
  });
});

describe('deviceDetails', () => {
  it('gives the model and the system with its version, as the API takes them', () => {
    expect(deviceDetails(source())).toEqual({ model: 'iPhone 15', os_version: 'iOS 18.2' });
  });

  it('leaves out what the phone does not say', () => {
    expect(deviceDetails(source({ modelName: null }))).toEqual({ os_version: 'iOS 18.2' });
    expect(deviceDetails(source({ osName: null }))).toEqual({
      model: 'iPhone 15',
      os_version: '18.2',
    });
    expect(deviceDetails(source({ osName: '  ', osVersion: null }))).toEqual({
      model: 'iPhone 15',
    });
    expect(
      deviceDetails(source({ modelName: ' ', osName: null, osVersion: null })),
    ).toBeUndefined();
  });

  it('trims, and cuts each value to the length the API accepts', () => {
    const details = deviceDetails(
      source({ modelName: `  ${'m'.repeat(120)} `, osName: 'Android', osVersion: '9'.repeat(50) }),
    );
    expect(details?.model).toHaveLength(100);
    expect(details?.os_version).toHaveLength(40);
    expect(details?.os_version?.startsWith('Android 9')).toBe(true);
  });

  it("reads the phone's own details by default", () => {
    expect(deviceDetails()).toEqual({ model: 'Pixel 9', os_version: 'Android 15' });
  });
});

describe('signInDevice', () => {
  it('says the install identifier and the device, for the request body', async () => {
    mockValues.set('device.id', 'install-7');
    await expect(signInDevice(source())).resolves.toEqual({
      device_id: 'install-7',
      device: { model: 'iPhone 15', os_version: 'iOS 18.2' },
    });
  });

  it('sends no device field when the phone says nothing', async () => {
    mockValues.set('device.id', 'install-7');
    const body = await signInDevice({ modelName: null, osName: null, osVersion: null });
    expect(body).toEqual({ device_id: 'install-7' });
    expect('device' in body).toBe(false);
  });

  it("uses the phone's own details by default", async () => {
    mockValues.set('device.id', 'install-7');
    await expect(signInDevice()).resolves.toMatchObject({
      device: { model: 'Pixel 9', os_version: 'Android 15' },
    });
  });
});

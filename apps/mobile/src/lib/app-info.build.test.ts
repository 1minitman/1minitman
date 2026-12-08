// `appInfo` is read once, when the module loads, so each case loads a fresh copy with its own
// app config in place. Only the module's types are imported at the top: the config must be set
// before the module itself loads.
import type * as AppInfo from './app-info';

type AppInfoModule = typeof AppInfo;

let mockConstants: unknown;
jest.mock('expo-constants', () => ({
  __esModule: true,
  get default() {
    return mockConstants;
  },
}));

const loadWith = (constants: unknown): AppInfoModule['appInfo'] => {
  mockConstants = constants;
  let loaded: AppInfoModule | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual<AppInfoModule>('./app-info');
  });
  if (!loaded) throw new Error('The module did not load.');
  return loaded.appInfo;
};

describe('appInfo', () => {
  it('is this build: the environment and version from the app config, on a platform the API knows', () => {
    const appInfo = loadWith({ expoConfig: { version: '2.3.4', extra: { appEnv: 'staging' } } });
    expect(appInfo).toEqual({ env: 'staging', version: '2.3.4', platform: 'ios' });
  });

  it('says unknown and 0.0.0, never a guess, when the build carries no config at all', () => {
    const appInfo = loadWith({});
    expect(appInfo.env).toBe('unknown');
    expect(appInfo.version).toBe('0.0.0');
  });
});

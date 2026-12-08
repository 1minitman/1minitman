// Settings the app validates when it boots (src/lib/env.ts). The Sentry DSN is left empty, as
// it is on a developer's machine, so crash reporting is off unless a test turns it on.
process.env.EXPO_PUBLIC_API_URL = 'http://localhost:4000';
process.env.EXPO_PUBLIC_SENTRY_DSN = '';
// app.config.ts refuses to run without an environment; a test run is a developer's machine.
process.env.APP_ENV = 'local';

// What app.config.ts puts into the build, as the app reads it at run time.
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '0.1.0', extra: { appEnv: 'local' } } },
}));

jest.mock('@react-native-community/netinfo', () =>
  jest.requireActual('@react-native-community/netinfo/jest/netinfo-mock.js'),
);

// MMKV swaps in its own in-memory store under Jest, but still imports the native bridge it is
// built on, which has no JavaScript to load outside a device.
jest.mock('react-native-nitro-modules', () => ({ NitroModules: {} }));

// Without a device the safe-area provider never learns its insets and renders nothing.
jest.mock(
  'react-native-safe-area-context',
  () =>
    jest.requireActual<{ default: unknown }>('react-native-safe-area-context/jest/mock').default,
);

// The gesture library's own stand-ins for its native side, so a gesture can be played in a test.
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('react-native-gesture-handler/jestSetup');
// The library also hands its gestures to the worklet runtime, which exists only on a device;
// under Jest the runtime's stand-in refuses to be asked for, so it is given an empty one.
jest.mock('react-native-worklets', () => ({
  ...jest.requireActual<object>('react-native-worklets'),
  getUIRuntimeHolder: () => ({}),
}));

import type { ConfigContext, ExpoConfig } from 'expo/config';
import { type ConfigPlugin, withAndroidManifest } from 'expo/config-plugins';

// Brand colours (tokens.json): Ink and Paper.
const INK = '#0A0A0A';
const PAPER = '#FFFFFF';

/**
 * The environment the build is for. It is always set explicitly, never assumed: `local` unlocks
 * the simulator-only app id below and labels crash reports, so a missing value must stop the
 * build instead of quietly meaning "local". EAS sets it per build profile (eas.json); on a
 * developer's machine the package scripts load it from .env.development; a command run by hand
 * (`eas update`, `expo prebuild`) needs it in the shell. A build on EAS is never `local`.
 */
const APP_ENVS = ['local', 'dev', 'demo', 'staging', 'production'] as const;
type AppEnv = (typeof APP_ENVS)[number];

export const resolveAppEnv = (source: Record<string, string | undefined>): AppEnv => {
  const value = source.APP_ENV?.trim();
  if (!value) {
    throw new Error(
      `APP_ENV is not set. Set it to one of: ${APP_ENVS.join(', ')}. See .env.example.`,
    );
  }
  const appEnv = APP_ENVS.find((name) => name === value);
  if (!appEnv) throw new Error(`APP_ENV "${value}" is not one of: ${APP_ENVS.join(', ')}.`);
  if (appEnv === 'local' && source.EAS_BUILD === 'true') {
    throw new Error('APP_ENV is "local" on EAS Build. Set it in the build profile (eas.json).');
  }
  return appEnv;
};

const APP_ENV = resolveAppEnv(process.env);

/*
 * P-0974 (TRX-749): a build made on a developer's machine (APP_ENV=local) may speak plain HTTP to
 * the local API, as an Android emulator reaches it (`http://10.0.2.2:<port>`). A debug build
 * already may; a local release build, which the offline cold-start Maestro flows need (its JS
 * bundled in), may not without this. No hosted environment (dev, demo, staging, production) gets
 * it: their network rules stay as the platform sets them (`api-coordinator`, 25 Dec 2026), which
 * `src/config/app-config.test.ts` holds by loading this file for each environment.
 */
export const withLocalCleartext: ConfigPlugin = (config) =>
  withAndroidManifest(config, (mod) => {
    for (const application of mod.modResults.manifest.application ?? []) {
      application.$['android:usesCleartextTraffic'] = 'true';
    }
    return mod;
  });

/** What only a local build gets: the config as is for every hosted environment. */
export const localOnly = (appEnv: AppEnv, config: ExpoConfig): ExpoConfig =>
  appEnv === 'local' ? withLocalCleartext(config) : config;

/*
 * P-1358 (TRX-1133): Android's MainActivity launches `singleTop`, not the template's `singleTask`.
 * When a card payment sends the member to their bank's app to approve it (3-D Secure), coming back
 * through the launcher icon makes a `singleTask` activity clear everything above it, so Google
 * Play's purchase screen closes and the purchase is cancelled (RevenueCat's Android guidance).
 * `singleTop` keeps it. A link the app is already showing on top still arrives in the same screen
 * (onNewIntent). Expo adds the `oneminitman` scheme to the `singleTask` activity before this runs,
 * which `src/config/app-config.test.ts` holds. A template without exactly one MainActivity stops the
 * build rather than quietly keeping `singleTask`.
 */
export const withSingleTopMainActivity: ConfigPlugin = (config) =>
  withAndroidManifest(config, (mod) => {
    const mains = (mod.modResults.manifest.application ?? []).flatMap((application) =>
      (application.activity ?? []).filter(
        (activity) => activity.$['android:name'] === '.MainActivity',
      ),
    );
    if (mains.length !== 1) {
      throw new Error(`Expected one .MainActivity in the Android manifest, found ${mains.length}.`);
    }
    mains[0]!.$['android:launchMode'] = 'singleTop';
    return mod;
  });

/**
 * The store ids come from build settings and are never guessed here (GAP-MOD00-53). A native
 * build cannot be made without them, so a build on a developer's machine (APP_ENV=local) falls
 * back to an id that exists only on a simulator. Every other environment fails without the real
 * ids, so the fallback can never reach a tester or a store.
 */
const LOCAL_ONLY_APP_ID = 'dev.local.oneminitman';
const appId = (name: 'APP_IOS_BUNDLE_ID' | 'APP_ANDROID_PACKAGE'): string => {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (APP_ENV === 'local') return LOCAL_ONLY_APP_ID;
  throw new Error(`${name} is not set. A ${APP_ENV} build needs the store id. See .env.example.`);
};

// Source maps are uploaded only when a build is given a Sentry token (an owner item). Without
// one the native build must not call Sentry at all, or it fails.
const SENTRY_UPLOAD = Boolean(process.env.SENTRY_AUTH_TOKEN);

/**
 * The iOS URL scheme Google sign-in returns to: the iOS client id with its parts reversed
 * (`123-abc.apps.googleusercontent.com` → `com.googleusercontent.apps.123-abc`). Null when no
 * iOS client id is set: the scheme is then not registered and the Google buttons stay hidden
 * (GAP-MOD03-105, PLACEHOLDER). Client ids are not secret, but they are never committed: they come
 * from the build's environment.
 */
export const googleIosUrlScheme = (clientId: string | undefined): string | null => {
  const id = clientId?.trim();
  if (!id) return null;
  const suffix = '.apps.googleusercontent.com';
  return id.endsWith(suffix) ? `com.googleusercontent.apps.${id.slice(0, -suffix.length)}` : null;
};
const GOOGLE_IOS_URL_SCHEME = googleIosUrlScheme(
  process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID,
);

/**
 * The system prompt's reason for location, iOS NSLocationWhenInUseUsageDescription (C6, OB3).
 * Native config, not the catalogue, by necessity; provisional wording from board C6's primer
 * until the owner's copy review (GAP-MOD03-103, PLACEHOLDER).
 */
export const LOCATION_PURPOSE =
  '1minitman uses your location to show people nearby. Others only ever see a rounded distance, never your exact spot.';

/** The photo library purpose (PM1/PM2, P-0668): the picker opens the library only, no camera. */
export const PHOTOS_PURPOSE =
  '1minitman opens your photo library only when you add a photo or clip to your profile. Location and other details are removed from photos before they leave your phone.';

/**
 * The microphone purpose, iOS NSMicrophoneUsageDescription (PM8's voice answers, P-0800). Native
 * config by necessity; mobile-agent's wording until the owner's review (GAP-MOD04-51).
 */
export const MICROPHONE_PURPOSE =
  '1minitman uses your microphone only while you record a voice answer to a prompt. You can listen before you save it.';

/**
 * P-1265: the data types the app collects, as Apple's privacy manifest names them, from the P-1262
 * draft of the App Store privacy labels (section 1.2): 17 types, 15 linked to the member, the two
 * diagnostics types not linked, none used for tracking. Purposes: App Functionality, plus
 * Analytics where the draft says so. It must match the store form (one owner confirmation).
 */
const APP = 'NSPrivacyCollectedDataTypePurposeAppFunctionality';
const ANALYTICS = 'NSPrivacyCollectedDataTypePurposeAnalytics';
const collected = (type: string, linked: boolean, purposes: string[]) => ({
  NSPrivacyCollectedDataType: `NSPrivacyCollectedDataType${type}`,
  NSPrivacyCollectedDataTypeLinked: linked,
  NSPrivacyCollectedDataTypeTracking: false,
  NSPrivacyCollectedDataTypePurposes: purposes,
});
export const COLLECTED_DATA_TYPES = [
  collected('Name', true, [APP]),
  // App Functionality only: P-1262 adds Developer's Marketing only if marketing e-mail goes to
  // members (an owner decision, P-1262 section 1.2).
  collected('EmailAddress', true, [APP]),
  collected('PhoneNumber', true, [APP]),
  collected('CoarseLocation', true, [APP, ANALYTICS]),
  collected('SensitiveInfo', true, [APP]),
  collected('EmailsOrTextMessages', true, [APP]),
  collected('PhotosorVideos', true, [APP]),
  collected('AudioData', true, [APP]),
  collected('CustomerSupport', true, [APP]),
  collected('OtherUserContent', true, [APP]),
  collected('UserID', true, [APP]),
  collected('DeviceID', true, [APP]),
  collected('PurchaseHistory', true, [APP]),
  collected('ProductInteraction', true, [APP, ANALYTICS]),
  collected('CrashData', false, [APP]),
  collected('OtherDiagnosticData', false, [APP]),
  collected('OtherDataTypes', true, [APP]),
];

const appConfig = ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: '1minitman',
  slug: '1minitman',
  owner: 'minitnetwork',
  version: '0.1.0',
  // URL schemes must start with a letter, so the scheme spells the name out.
  // Google's iOS sign-in returns to the reversed iOS client id (GAP-MOD03-105: only when set).
  scheme: GOOGLE_IOS_URL_SCHEME ? ['oneminitman', GOOGLE_IOS_URL_SCHEME] : 'oneminitman',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/images/icon.png',
  // OTA updates only reach builds with the same runtime (Technical Reference 5.1).
  runtimeVersion: { policy: 'appVersion' },
  // Start with what is on the device; check and download in the background (1MM-STD-19 §8.1).
  // EAS Build sets the channel from eas.json. Update code signing is turned on before the first
  // public store build (DEC-007).
  updates: {
    url: 'https://u.expo.dev/3763209b-9d3a-4e26-88a4-a219feeaf1e3',
    enabled: true,
    checkAutomatically: 'ON_LOAD',
    fallbackToCacheTimeout: 0,
  },
  ios: {
    // P-1346 (GAP-STD04-05, [BG §04]): the system's dark and tinted icon appearances, cut from the
    // light icon itself so the symbol's size and place match. Dark: the white symbol on a clear
    // ground (iOS draws its own dark ground). Tinted: the white symbol on black, opaque and grey,
    // as iOS tints by lightness (black stays clear).
    icon: {
      light: './assets/images/icon.png',
      dark: './assets/images/icon-dark.png',
      tinted: './assets/images/icon-tinted.png',
    },
    supportsTablet: false,
    bundleIdentifier: appId('APP_IOS_BUNDLE_ID'),
    // PM8's voice answers (P-0800). Set here as well as through the expo-audio plugin: its 58.0.12
    // plugin drops the iOS key (`withAudio` discards the permissions plugin's result), so without
    // this the build would have no microphone purpose and recording would crash on iOS.
    infoPlist: {
      NSMicrophoneUsageDescription: MICROPHONE_PURPOSE,
      // P-1112 (TRX-886): the app's only encryption is HTTPS and the operating system's own
      // (Keychain, platform crypto), which is exempt; without this key App Store Connect asks
      // the export-compliance questions on every upload.
      ITSAppUsesNonExemptEncryption: false,
    },
    // P-1265 (TRX-1039): the app-level privacy manifest (PrivacyInfo.xcprivacy). Every native
    // library that uses a required-reason API ships its own manifest except expo-updates, which
    // keeps its configuration override in UserDefaults (UpdatesConfigOverride.swift): declared
    // here, CA92.1 (the app's own data). The collected data types must match the App Store privacy
    // labels exactly: both follow the P-1262 draft (agent-ops/surveys/P-1262-store-privacy-forms.md
    // section 1.2), which the owner confirms together with the store form. Change one, change both.
    privacyManifests: {
      NSPrivacyTracking: false,
      NSPrivacyTrackingDomains: [],
      NSPrivacyCollectedDataTypes: COLLECTED_DATA_TYPES,
      NSPrivacyAccessedAPITypes: [
        {
          NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryUserDefaults',
          NSPrivacyAccessedAPITypeReasons: ['CA92.1'],
        },
      ],
    },
  },
  android: {
    adaptiveIcon: {
      foregroundImage: './assets/images/android-icon-foreground.png',
      // P-1346 (GAP-STD04-05): the themed-icon layer. Android draws it from its alpha alone, in the
      // wallpaper's colours, so the white symbol on transparent foreground is that layer as it is.
      monochromeImage: './assets/images/android-icon-foreground.png',
      backgroundColor: INK,
    },
    package: appId('APP_ANDROID_PACKAGE'),
    // P-1044 (1MM-STD-12 section 3.4): nothing of the app's goes into Android's cloud or
    // device-to-device backups (the refresh token is device-only anyway).
    allowBackup: false,
    // P-1112 (TRX-886): permissions that libraries' manifests or the template add and nothing in
    // the app uses. The photo library goes through the system picker, which needs no storage
    // permission; screen-capture protection (`usePreventScreenCapture`) needs no media read; no
    // screen draws over other apps.
    blockedPermissions: [
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.READ_MEDIA_IMAGES',
      // P-1275 (TRX-1049): expo-notifications adds this to reschedule scheduled local
      // notifications after a restart; the app schedules none (push needs nothing of it).
      // Unblock it if local notifications are ever scheduled.
      'android.permission.RECEIVE_BOOT_COMPLETED',
      // P-1369 (TRX-1144): DETECT_SCREEN_CAPTURE is NOT blocked. expo-screen-capture registers
      // a screen-capture callback as soon as its module is created on Android 14+, whether or not
      // the app listens for screenshots, and without the permission that call throws: the app
      // stopped at start-up (P-1275 had blocked it). An install-time permission, no prompt.
    ],
  },
  web: { favicon: './assets/images/favicon.png' },
  plugins: [
    'expo-router',
    'expo-font',
    // P-1112: no Face ID purpose: nothing is stored behind biometric authentication.
    ['expo-secure-store', { faceIDPermission: false }],
    // Foreground location only (C6): no background or "always" permission, on either platform.
    [
      'expo-location',
      {
        locationWhenInUsePermission: LOCATION_PURPOSE,
        // P-1112: `false` removes the plugin's generic purposes for what the app never asks:
        // "Always" location and motion (which also leaves the motion-activity code out).
        locationAlwaysAndWhenInUsePermission: false,
        locationAlwaysPermission: false,
        motionUsagePermission: false,
        isIosBackgroundLocationEnabled: false,
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: false,
      },
    ],
    // C7's permission prompt and the Expo push token (MOD-03-MOB-05).
    'expo-notifications',
    // Sign in with Apple (AP1, MOD-03-MOB-04): adds the iOS capability.
    'expo-apple-authentication',
    // PM1/PM2's photos and clips (P-0668): the photo library only. No camera (GAP-MOD07-39 if a
    // screen ever needs one): its Android permission is blocked, as the library's own manifest asks
    // for it. The picker never records (library only, no camera), so its microphone option is left
    // unset (P-0800): `false` would delete the iOS microphone purpose and block RECORD_AUDIO for the
    // whole app, which PM8's voice answers (expo-audio, below) need.
    ['expo-image-picker', { photosPermission: PHOTOS_PURPOSE, cameraPermission: false }],
    // D5's match chime (P-0668) and PM8's voice answers (P-0800): the microphone for recording in
    // the foreground only (it stops when the app leaves the foreground), and no background
    // playback (no audio background mode, no foreground service). The image picker keeps its
    // microphone off.
    [
      'expo-audio',
      {
        microphonePermission: MICROPHONE_PURPOSE,
        recordAudioAndroid: true,
        enableBackgroundPlayback: false,
      },
    ],
    [
      '@sentry/react-native/expo',
      {
        organization: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        disableAutoUpload: !SENTRY_UPLOAD,
      },
    ],
    [
      'expo-splash-screen',
      {
        image: './assets/images/splash-mark-ink.png',
        imageWidth: 96,
        backgroundColor: PAPER,
        dark: { image: './assets/images/splash-mark-paper.png', backgroundColor: INK },
      },
    ],
  ],
  experiments: { typedRoutes: true },
  extra: {
    ...config.extra,
    router: {},
    // Labels Sentry events with the environment. Public, like everything in the bundle.
    appEnv: APP_ENV,
    // EAS project @minitnetwork/1minitman (expo.dev). Public identifier, not a secret.
    eas: { projectId: '3763209b-9d3a-4e26-88a4-a219feeaf1e3' },
  },
});

export default (context: ConfigContext): ExpoConfig =>
  localOnly(APP_ENV, withSingleTopMainActivity(appConfig(context)));

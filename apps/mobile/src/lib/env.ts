import { z } from 'zod';
import { appInfo, isDevelopmentEnv, type AppEnv } from './app-info';

/**
 * Build-time settings, validated when the app boots. Only EXPO_PUBLIC_ names reach the app,
 * and everything in the app bundle can be read by anyone: never add a secret here.
 * Tokens issued at sign-in belong in expo-secure-store (Keychain / Keystore), nowhere else.
 */
const EnvSchema = z.object({
  EXPO_PUBLIC_API_URL: z.url(),
  // Empty or missing turns crash reporting off; the app runs the same without it.
  EXPO_PUBLIC_SENTRY_DSN: z.url().optional(),
  // Google sign-in (G1). Empty or missing hides the Google buttons (GAP-MOD03-105). Client ids
  // are public by design; the web one is the audience of the id token on Android.
  EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID: z.string().optional(),
  EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID: z.string().optional(),
  // The store purchase through RevenueCat (P-1341). Each platform's public SDK key; empty or
  // missing leaves that platform's pay steps "unavailable". Public by design (not the secret key).
  EXPO_PUBLIC_REVENUECAT_IOS_KEY: z.string().optional(),
  EXPO_PUBLIC_REVENUECAT_ANDROID_KEY: z.string().optional(),
});

/** An unset setting arrives as an empty string from a copied .env.example. */
const blankToUndefined = (value: string | undefined) => (value?.trim() ? value.trim() : undefined);

export const readEnv = (source: Record<string, string | undefined>, appEnv: AppEnv) => {
  const parsed = EnvSchema.safeParse({
    EXPO_PUBLIC_API_URL: blankToUndefined(source.EXPO_PUBLIC_API_URL),
    EXPO_PUBLIC_SENTRY_DSN: blankToUndefined(source.EXPO_PUBLIC_SENTRY_DSN),
    EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID: blankToUndefined(
      source.EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID,
    ),
    EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID: blankToUndefined(
      source.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID,
    ),
    EXPO_PUBLIC_REVENUECAT_IOS_KEY: blankToUndefined(source.EXPO_PUBLIC_REVENUECAT_IOS_KEY),
    EXPO_PUBLIC_REVENUECAT_ANDROID_KEY: blankToUndefined(source.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY),
  });
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Missing or invalid settings: ${names}. See .env.example.`);
  }
  // Every call carries the member's token, so a hosted build talks to the API over https only.
  // The platforms block cleartext by default; the setting does not depend on that.
  if (!isDevelopmentEnv(appEnv) && !parsed.data.EXPO_PUBLIC_API_URL.startsWith('https://')) {
    throw new Error(`EXPO_PUBLIC_API_URL must use https in a ${appEnv} build. See .env.example.`);
  }
  return {
    apiUrl: parsed.data.EXPO_PUBLIC_API_URL,
    sentryDsn: parsed.data.EXPO_PUBLIC_SENTRY_DSN,
    googleWebClientId: parsed.data.EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID,
    googleIosClientId: parsed.data.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID,
    revenueCatIosKey: parsed.data.EXPO_PUBLIC_REVENUECAT_IOS_KEY,
    revenueCatAndroidKey: parsed.data.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY,
  } as const;
};

// Expo only inlines variables that are written out in full, so each one is listed by name.
export const env = readEnv(
  {
    EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL,
    EXPO_PUBLIC_SENTRY_DSN: process.env.EXPO_PUBLIC_SENTRY_DSN,
    EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID: process.env.EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID,
    EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID: process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID,
    EXPO_PUBLIC_REVENUECAT_IOS_KEY: process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY,
    EXPO_PUBLIC_REVENUECAT_ANDROID_KEY: process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY,
  },
  appInfo.env,
);

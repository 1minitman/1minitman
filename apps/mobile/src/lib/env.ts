import { z } from 'zod';

/**
 * Build-time settings, validated when the app boots. Only EXPO_PUBLIC_ names reach the app,
 * and everything in the app bundle can be read by anyone: never add a secret here.
 * Tokens issued at sign-in belong in expo-secure-store (Keychain / Keystore), nowhere else.
 */
const EnvSchema = z.object({
  EXPO_PUBLIC_API_URL: z.url(),
  // Empty or missing turns crash reporting off; the app runs the same without it.
  EXPO_PUBLIC_SENTRY_DSN: z.url().optional(),
});

/** An unset setting arrives as an empty string from a copied .env.example. */
const blankToUndefined = (value: string | undefined) => (value?.trim() ? value.trim() : undefined);

export const readEnv = (source: Record<string, string | undefined>) => {
  const parsed = EnvSchema.safeParse({
    EXPO_PUBLIC_API_URL: blankToUndefined(source.EXPO_PUBLIC_API_URL),
    EXPO_PUBLIC_SENTRY_DSN: blankToUndefined(source.EXPO_PUBLIC_SENTRY_DSN),
  });
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Missing or invalid settings: ${names}. See .env.example.`);
  }
  return {
    apiUrl: parsed.data.EXPO_PUBLIC_API_URL,
    sentryDsn: parsed.data.EXPO_PUBLIC_SENTRY_DSN,
  } as const;
};

// Expo only inlines variables that are written out in full, so each one is listed by name.
export const env = readEnv({
  EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL,
  EXPO_PUBLIC_SENTRY_DSN: process.env.EXPO_PUBLIC_SENTRY_DSN,
});

import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { z } from 'zod';

const APP_ENVS = ['local', 'dev', 'demo', 'staging', 'production'] as const;
/** `unknown`: the build carries no environment. It is never relabelled as a real one. */
export type AppEnv = (typeof APP_ENVS)[number] | 'unknown';

const ExtraSchema = z.object({ appEnv: z.enum(APP_ENVS) });

/**
 * The environment the build was made for (`extra.appEnv` in app.config.ts, which refuses to
 * build without one). A build that still arrives without it says `unknown`, so its crash
 * reports are never filed under another environment's name.
 */
export const readAppEnv = (extra: unknown): AppEnv => {
  const parsed = ExtraSchema.safeParse(extra);
  return parsed.success ? parsed.data.appEnv : 'unknown';
};

/** Environments on a developer's machine or a shared dev API, where plain http is allowed. */
export const isDevelopmentEnv = (appEnv: AppEnv): boolean => appEnv === 'local' || appEnv === 'dev';

/** `platform_t` values the API accepts in `X-Client-Platform`; anything else is not sent. */
export const readPlatform = (os: string): 'ios' | 'android' | undefined =>
  os === 'ios' || os === 'android' ? os : undefined;

/** What this build is: sent with every request and attached to every crash report. */
export const appInfo = {
  env: readAppEnv(Constants.expoConfig?.extra),
  /** The member-visible version, which is also the runtime version (1MM-STD-19 section 2). */
  version: Constants.expoConfig?.version ?? '0.0.0',
  platform: readPlatform(Platform.OS),
} as const;

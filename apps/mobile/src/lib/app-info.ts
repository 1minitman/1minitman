import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { z } from 'zod';

const APP_ENVS = ['local', 'dev', 'demo', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

const ExtraSchema = z.object({ appEnv: z.enum(APP_ENVS) });

/** The environment the build was made for (`extra.appEnv` in app.config.ts). */
export const readAppEnv = (extra: unknown): AppEnv => {
  const parsed = ExtraSchema.safeParse(extra);
  return parsed.success ? parsed.data.appEnv : 'local';
};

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

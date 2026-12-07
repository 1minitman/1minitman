import { parseEnv } from './env-schema';

export type { Env } from './env-schema';

/** This build's settings, read once when the app boots. */
export const env = parseEnv(import.meta.env);

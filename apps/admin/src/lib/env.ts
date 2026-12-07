import { z } from 'zod';

/**
 * Build-time settings, validated when the app boots. Only VITE_ names reach the browser,
 * and everything in the bundle is public: never add a secret here.
 */
const ENVIRONMENTS = ['local', 'dev', 'staging', 'demo', 'production'] as const;
export type AppEnvironment = (typeof ENVIRONMENTS)[number];

export const EnvSchema = z.object({
  VITE_API_URL: z.url(),
  // Empty means local (.env.example); hosted builds set it.
  VITE_APP_ENV: z.union([z.enum(ENVIRONMENTS), z.literal('')]).optional(),
});

/**
 * The design gallery is a staging and local tool (admin spec A01). A build shows it only
 * when it is told so in words: a build that forgets VITE_APP_ENV does not show it. The dev
 * server always does.
 */
export const showsDesignGallery = (
  environment: AppEnvironment | '' | undefined,
  devServer: boolean,
) => devServer || environment === 'local' || environment === 'dev' || environment === 'staging';

const parsed = EnvSchema.safeParse(import.meta.env);
if (!parsed.success) {
  const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
  throw new Error(`Missing or invalid settings: ${names}. See .env.example.`);
}

export const env = {
  apiUrl: parsed.data.VITE_API_URL,
  appEnv: (parsed.data.VITE_APP_ENV || 'local') satisfies AppEnvironment,
  designGallery: showsDesignGallery(parsed.data.VITE_APP_ENV, import.meta.env.DEV),
  /** This build's version, sent as `X-Client-Version`. */
  version: __APP_VERSION__,
} as const;
